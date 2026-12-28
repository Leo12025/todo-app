import cron from 'node-cron';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { db, DATA_DIR, UPLOAD_DIR } from './db.js';
import { getConfig } from './config.js';
import { BUSINESS_TZ, PUBLIC_BASE_URL, businessClock, businessDayStartIso, businessToday } from './env.js';
import { sendWeComAppMessage } from './wecomApi.js';
import { sendAutoTaskCard } from './wecomCard.js';
import { pushWecom } from './wecomPush.js';
import { generateAndPushReport } from './reports.js';
import { syncWorkbenchAll } from './wecomWorkbench.js';
import { runRecurrences } from './recurrence.js';
import { purgeExpiredTrash } from './routes/system.js';
import { replicateBackup } from './distributed.js';
import { writeInboxReminder, shouldNotify } from './messageCenter.js';
import { pruneDanglingEventLinks } from './eventLinks.js';
import { cleanupOrphanUploads } from './attachments.js';
import type { BackupInfo } from '@shared/types';

export const BACKUP_DIR = path.join(DATA_DIR, 'backup');
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const OPTIONS = { noOverlap: true, timezone: BUSINESS_TZ };

function log(target: string, targetId: string, status: string, error?: string, retryCount = 0) {
  try {
    db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(uid(), target, targetId, 'OUTBOUND', status, error ?? null, retryCount, now());
  } catch (e) { console.error('[jobs] log failed:', e); }
}

function onCronError(name: string) {
  return (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[cron] ${name} failed:`, msg);
    log('CRON', name, 'FAILED', msg);
  };
}

/** 带重叠保护与失败告警的定时任务包装 */
function schedule(name: string, expression: string, fn: () => void | Promise<void>) {
  let inFlight = false;
  cron.schedule(expression, async () => {
    if (inFlight) return;
    inFlight = true;
    try { await fn(); }
    catch (e) { onCronError(name)(e); }
    finally { inFlight = false; }
  }, { ...OPTIONS, name });
}

// 每 10 分钟扫描到期 / 逾期任务，生成站内收件箱消息（按业务自然日去重）
// 今日到期任务需到达设置页「今日到期提醒时点」后才提醒：
// 开启「今日到期自动推送确认卡片」时按任务推「标记完成」卡片（每人每天最多 5 张，超出合并文本），否则推一次汇总提醒
const MAX_AUTO_CARDS_PER_USER_PER_DAY = 5;
schedule('remind', '*/10 * * * *', async () => {
  const config = getConfig();
  const days = config.notification.remindBeforeDays as number;
  const today = businessToday();
  const todayStart = new Date(`${today}T00:00:00`).getTime();
  const since = businessDayStartIso();
  const atTime = config.notification.dueTodayRemindTime ?? '09:00';
  const todayDueReady = businessClock() >= atTime;
  const tasks = db.prepare(`SELECT t.id, t.title, t.due_date, t.assignee_id, t.status, u.id AS user_id, u.wecom_user_id
    FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id
    WHERE t.archived=0 AND t.deleted_at IS NULL AND t.status<>'DONE' AND t.due_date IS NOT NULL AND t.assignee_id IS NOT NULL`).all() as {
    id: string; title: string; due_date: string; assignee_id: string; status: string; user_id: string | null; wecom_user_id: string | null;
  }[];
  const existsStmt = db.prepare('SELECT id FROM inbox WHERE user_id=? AND type=? AND task_id=? AND created_at>=?');
  // 任务关联的未来日程：收件箱提醒附日程信息，企微汇总提醒附日历深链（卡片由 wecomCard 单独处理）
  const calendarByTask = new Map<string, { date: string; label: string }>();
  const calendarRows = db.prepare(`SELECT l.ref_id AS task_id, e.title, e.date, e.start_minute
    FROM calendar_event_links l JOIN calendar_events e ON e.id=l.event_id
    WHERE l.kind='task' AND e.date>=? ORDER BY e.date, e.start_minute`).all(today) as
    { task_id: string; title: string; date: string; start_minute: number }[];
  for (const r of calendarRows) {
    if (calendarByTask.has(r.task_id)) continue;
    const clock = `${String(Math.floor(r.start_minute / 60)).padStart(2, '0')}:${String(r.start_minute % 60).padStart(2, '0')}`;
    calendarByTask.set(r.task_id, { date: r.date, label: `${r.date} ${clock} ${r.title}` });
  }
  const todayDueItems: typeof tasks = [];
  db.transaction(() => {
    for (const task of tasks) {
      const diff = Math.round((new Date(`${task.due_date}T00:00:00`).getTime() - todayStart) / 86400000);
      if (diff === 0) {
        if (!todayDueReady) continue;
        todayDueItems.push(task);
      }
      const type = diff < 0 ? 'OVERDUE' : diff <= days ? 'DUE_SOON' : null;
      if (!type || !config.notification.events[type]) continue;
      if (existsStmt.get(task.assignee_id, type, task.id, since)) continue;
      // 统一收件箱入口：按个人偏好（渠道/免打扰类型/时段）跳过不该收的提醒
      const hint = calendarByTask.get(task.id);
      writeInboxReminder(task.assignee_id, type, task.id,
        { title: task.title, dueDate: task.due_date, diff, ...(hint ? { calendarDate: hint.date, calendarLabel: hint.label } : {}) });
    }
  })();
  if (!todayDueReady || !todayDueItems.length || !config.notification.events.DUE_SOON) return;

  const wecomNotify = (userId: string | null | undefined) => !!userId && shouldNotify(userId, 'DUE_SOON', 'wecom');
  const autoCard = config.notification.wecomCardEnabled !== false && config.notification.wecomCardAutoPush === true;
  if (!autoCard) {
    const key = `due-today:${today}`;
    const already = db.prepare('SELECT id FROM wecom_sync_logs WHERE target=? AND target_id=? AND created_at>=?')
      .get('REMINDER', key, since);
    if (!already) {
      const titles = todayDueItems.filter((t) => wecomNotify(t.user_id)).map((t) => t.title);
      if (titles.length) {
        const preview = titles.slice(0, 5).join('、');
        const more = titles.length > 5 ? ` 等 ${titles.length} 项` : '';
        const hintTask = todayDueItems.find((t) => wecomNotify(t.user_id) && calendarByTask.has(t.id));
        const hint = hintTask ? calendarByTask.get(hintTask.id) : undefined;
        const extra = hint ? `\n关联日程：${hint.label}` : '';
        await pushWecom(`【今日到期提醒】今天到期 ${titles.length} 项：${preview}${more}${extra}`, {
          title: '今日到期提醒', url: hint ? `${PUBLIC_BASE_URL}/calendar?view=calendar&date=${hint.date}` : `${PUBLIC_BASE_URL}/?filter=dueSoon`,
        }, 'DUE_SOON');
        db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
          VALUES (?,?,?,?,?,?,0,?)`).run(uid(), 'REMINDER', key, 'OUTBOUND', 'SUCCESS', null, now());
      }
    }
    return;
  }

  // 自动卡片模式：逐任务推送，按任务去重 + 每人每天上限，超出合并为一条文本提醒
  const sentCardStmt = db.prepare(`SELECT id FROM wecom_sync_logs WHERE target='CARD' AND target_id=? AND status='SUCCESS' AND created_at>=?`);
  const countUserStmt = db.prepare(`SELECT COUNT(*) AS n FROM wecom_sync_logs WHERE target='CARD_USER' AND target_id=? AND created_at>=?`);
  const sentCount = new Map<string, number>();
  const overflow = new Map<string, string[]>();
  for (const item of todayDueItems) {
    const wecomUserId = item.wecom_user_id;
    if (!wecomUserId || !wecomNotify(item.user_id)) continue;
    const count = sentCount.get(wecomUserId) ?? (countUserStmt.get(wecomUserId, since) as { n: number }).n;
    if (count >= MAX_AUTO_CARDS_PER_USER_PER_DAY) {
      const list = overflow.get(wecomUserId) ?? [];
      list.push(item.title); overflow.set(wecomUserId, list);
      continue;
    }
    if (sentCardStmt.get(`auto:${item.id}`, since)) continue;
    const full = db.prepare('SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL').get(item.id) as Record<string, unknown>;
    const result = await sendAutoTaskCard(full, wecomUserId, config);
    if (result.ok) sentCount.set(wecomUserId, count + 1);
  }
  const wecomToUser = new Map(todayDueItems.filter((t) => t.wecom_user_id && t.user_id)
    .map((t) => [t.wecom_user_id as string, t.user_id as string]));
  for (const [wecomUserId, titles] of overflow) {
    if (!wecomNotify(wecomToUser.get(wecomUserId))) continue;
    const key = `due-today-overflow:${wecomUserId}:${today}`;
    const already = db.prepare('SELECT id FROM wecom_sync_logs WHERE target=? AND target_id=? AND created_at>=?')
      .get('REMINDER', key, since);
    if (already) continue;
    const preview = titles.slice(0, 5).join('、');
    const more = titles.length > 5 ? ` 等 ${titles.length} 项` : '';
    await sendWeComAppMessage(config, wecomUserId,
      `【今日到期提醒】今天到期 ${titles.length} 项：${preview}${more}（已达每日确认卡片上限，请在系统中查看）`, {
        title: '今日到期提醒', url: `${PUBLIC_BASE_URL}/?filter=dueSoon`,
      });
    db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
      VALUES (?,?,?,?,?,?,0,?)`).run(uid(), 'REMINDER', key, 'OUTBOUND', 'SUCCESS', null, now());
  }
});

// 每 10 分钟同步企微工作台自定义展示的关键数据（每用户每应用限 10 次/分钟，此处远低于限额）
schedule('workbench', '*/10 * * * *', async () => {
  const config = getConfig();
  if (!config.notification.wecomWorkbenchEnabled || !config.notification.wecomEnabled) return;
  await syncWorkbenchAll(config);
});

// 日 / 周 / 月报：统一聚合落库并推企微摘要（按设置页订阅开关）
function cronReporter() {
  return db.prepare(`SELECT id, name, role, username, wecom_user_id FROM users WHERE role='admin' ORDER BY created_at LIMIT 1`)
    .get() as { id: string; name: string; role: 'admin'; username?: string; wecom_user_id?: string | null } | undefined;
}
schedule('daily', '0 9 * * *', async () => {
  if (getConfig().notification.reportDailyEnabled === false) return;
  const actor = cronReporter();
  if (actor) await generateAndPushReport('day', actor);
});
schedule('weekly', '0 9 * * 1', async () => {
  if (!getConfig().notification.reportWeeklyEnabled) return;
  const actor = cronReporter();
  if (actor) await generateAndPushReport('week', actor);
});
schedule('monthly', '0 9 1 * *', async () => {
  if (!getConfig().notification.reportMonthlyEnabled) return;
  const actor = cronReporter();
  if (actor) await generateAndPushReport('month', actor);
});

// 每小时 :05 生成到期周期任务：规则开关与幂等判定都在 runRecurrences 内
schedule('recurrences', '5 * * * *', () => {
  const created = runRecurrences();
  if (created) log('RECURRENCE', businessToday(), 'SUCCESS');
});

// 每天 02:00 SQLite 在线备份（db.backup 避免 SQL 拼接与长阻塞）+ 附件目录副本 + 保留轮转 + WAL checkpoint
schedule('backup', '0 2 * * *', async () => {
  await createBackup({ stem: businessToday() });
  log('BACKUP', businessToday(), 'SUCCESS', undefined, 0);
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) { console.warn('[jobs] wal_checkpoint:', e); }
});

const BACKUP_KEEP_DAYS = 7;
const BACKUP_KEEP_WEEKS = 4;
const BACKUP_KEEP_MONTHS = 3;
/** 备份文件名：YYYY-MM-DD.db（定时）或 YYYY-MM-DD-HHmmss.db（立即备份），stem 为去掉 .db 的部分 */
const BACKUP_FILE_RE = /^(\d{4}-\d{2}-\d{2}(?:-\d{6})?)\.db$/;

/** 立即备份不覆盖已有文件：同日多次备份追加时分秒，仍冲突时用随机后缀 */
function backupStem(date: string): string {
  if (!fs.existsSync(path.join(BACKUP_DIR, `${date}.db`))) return date;
  let stem = `${date}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`;
  while (fs.existsSync(path.join(BACKUP_DIR, `${stem}.db`))) stem = `${date}-${uid().replace(/\D/g, '').slice(0, 6).padEnd(6, '0')}`;
  return stem;
}

/** 附件目录副本 + manifest.json；返回是否真的打包成功（不引入新依赖、不跟随符号链接） */
function bundleAttachments(stem: string): boolean {
  const target = path.join(BACKUP_DIR, `${stem}.attachments`);
  const staging = `${target}.tmp`;
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    fs.mkdirSync(staging, { recursive: true });
    const files: { name: string; size: number }[] = [];
    for (const entry of fs.readdirSync(UPLOAD_DIR, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const src = path.join(UPLOAD_DIR, entry.name);
      fs.copyFileSync(src, path.join(staging, path.basename(entry.name)));
      files.push({ name: entry.name, size: fs.statSync(src).size });
    }
    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify({
      name: `${stem}.db`, db: `${stem}.db`, createdAt: now(), files,
    }, null, 2));
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(staging, target);
    return true;
  } catch (e) {
    console.error('[jobs] 备份附件失败:', e);
    fs.rmSync(staging, { recursive: true, force: true });
    return false;
  }
}

/** 列出备份：includesAttachments 仅在附件清单与文件都齐备时才为 true */
export function listBackups(): BackupInfo[] {
  const out: BackupInfo[] = [];
  for (const name of fs.readdirSync(BACKUP_DIR)) {
    const m = BACKUP_FILE_RE.exec(name);
    if (!m) continue;
    const file = path.join(BACKUP_DIR, name);
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { continue; }
    if (!stat.isFile()) continue;
    const attachDir = path.join(BACKUP_DIR, `${m[1]}.attachments`);
    let includesAttachments = false;
    let size = stat.size;
    let createdAt = stat.mtime.toISOString();
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(attachDir, 'manifest.json'), 'utf8')) as {
        createdAt?: string; files?: { name: string; size: number }[];
      };
      const files = Array.isArray(manifest.files) ? manifest.files : [];
      includesAttachments = files.every((f) => fs.existsSync(path.join(attachDir, path.basename(String(f.name)))));
      size += files.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
      if (typeof manifest.createdAt === 'string') createdAt = manifest.createdAt;
    } catch { includesAttachments = false; }
    out.push({ name, size, createdAt, includesAttachments });
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
}

/** 在线备份 + 完整性校验 + 附件打包 + 轮转；供定时备份与 /api/system/backups 复用 */
export async function createBackup(opts: { stem?: string } = {}): Promise<BackupInfo> {
  const date = businessToday();
  const stem = opts.stem ?? backupStem(date);
  const file = path.join(BACKUP_DIR, `${stem}.db`);
  const tmp = `${file}.tmp`;
  if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  await db.backup(tmp);
  // 校验备份可读且完整，再原子替换当日文件
  const check = new Database(tmp, { readonly: true });
  try {
    const result = check.pragma('integrity_check', { simple: true });
    if (result !== 'ok') throw new Error(`备份完整性校验失败: ${String(result)}`);
  } finally { check.close(); }
  fs.renameSync(tmp, file);
  const size = fs.statSync(file).size;
  if (size <= 0) throw new Error('备份文件为空');
  const includesAttachments = bundleAttachments(stem);
  // 异地备份：失败只告警不影响本地备份，复制目标由部署环境变量决定
  void replicateBackup(file, path.join(BACKUP_DIR, `${stem}.attachments`));
  rotateBackups(date);
  return listBackups().find((b) => b.name === `${stem}.db`)
    ?? { name: `${stem}.db`, size, createdAt: now(), includesAttachments };
}

function rotateBackups(todayStr: string) {
  const files = fs.readdirSync(BACKUP_DIR)
    .filter((f) => BACKUP_FILE_RE.test(f))
    .map((f) => ({ name: f, stem: BACKUP_FILE_RE.exec(f)![1], date: f.slice(0, 10) }))
    .sort((a, b) => b.date.localeCompare(a.date));
  const todayMs = new Date(`${todayStr}T00:00:00Z`).getTime();
  const seenWeek = new Set<string>();
  const seenMonth = new Set<string>();
  for (const { name, stem, date } of files) {
    const ageDays = Math.round((todayMs - new Date(`${date}T00:00:00Z`).getTime()) / 86400000);
    const weekKey = String(Math.floor(ageDays / 7));
    const monthKey = date.slice(0, 7);
    let keep = ageDays <= BACKUP_KEEP_DAYS;
    if (!keep && ageDays <= BACKUP_KEEP_WEEKS * 7 && !seenWeek.has(weekKey)) { seenWeek.add(weekKey); keep = true; }
    if (!keep && ageDays <= BACKUP_KEEP_MONTHS * 31 && !seenMonth.has(monthKey)) { seenMonth.add(monthKey); keep = true; }
    if (keep) continue;
    try { fs.unlinkSync(path.join(BACKUP_DIR, name)); } catch { /* ignore */ }
    try { fs.rmSync(path.join(BACKUP_DIR, `${stem}.attachments`), { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// 每天 03:00 数据保留清理与 WAL 收敛，避免日志表单调膨胀
const RETENTION_DAYS: Record<string, number> = {
  telemetry: 90,
  wecom_sync_logs: 180,
  ai_jobs: 180,
  inbox: 180,
  activities: 365,
};
schedule('prune', '0 3 * * *', () => {
  const cutoff = new Date(Date.now() - 90 * 86400000).toISOString();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(cutoff);
  db.prepare('DELETE FROM oauth_states WHERE expires_at < ?').run(cutoff);
  db.prepare('DELETE FROM wecom_bind_tickets WHERE expires_at < ?').run(cutoff);
  db.prepare('DELETE FROM password_reset_codes WHERE expires_at < ?').run(cutoff);
  for (const [table, days] of Object.entries(RETENTION_DAYS)) {
    if (table === 'wecom_sync_logs') continue;
    db.prepare(`DELETE FROM ${table} WHERE created_at < ?`).run(new Date(Date.now() - days * 86400000).toISOString());
  }
  // 失败告警保留更久（365 天）便于排障，其余同步日志仍按 180 天清理
  db.prepare("DELETE FROM wecom_sync_logs WHERE created_at < ? AND (status <> 'FAILED' OR created_at < ?)")
    .run(new Date(Date.now() - RETENTION_DAYS.wecom_sync_logs * 86400000).toISOString(),
      new Date(Date.now() - 365 * 86400000).toISOString());
  // 访问日志保留 30 天；回收站按 features.trashRetentionDays 彻底清理（0 表示不自动清理）
  db.prepare('DELETE FROM access_logs WHERE created_at < ?').run(new Date(Date.now() - 30 * 86400000).toISOString());
  const purged = purgeExpiredTrash();
  if (purged) log('TRASH', businessToday(), 'SUCCESS');
  // 异构关联没有 FK 级联：清掉目标已软删/归档/删除的失效链接
  const dangling = pruneDanglingEventLinks();
  if (dangling) console.log(`[jobs] pruned ${dangling} dangling calendar event links`);
  // 回收写文件后异常中断残留的孤立附件，避免磁盘缓慢膨胀
  const orphans = cleanupOrphanUploads();
  if (orphans) console.log(`[jobs] cleaned ${orphans} orphan upload files`);
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) { console.warn('[jobs] wal_checkpoint:', e); }
});

console.log(`[jobs] cron tasks registered (tz=${BUSINESS_TZ})`);

// 启动自检：确认备份目录可写，避免定时任务静默失败
try { fs.accessSync(BACKUP_DIR, fs.constants.W_OK); } catch { console.warn('[jobs] 备份目录不可写：', BACKUP_DIR); }
