import cron from 'node-cron';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { db, DATA_DIR } from './db.js';
import { getConfig } from './config.js';
import { BUSINESS_TZ, PUBLIC_BASE_URL, businessClock, businessDayStartIso, businessToday } from './env.js';
import { sendWeComAppMessage } from './wecomApi.js';
import { sendAutoTaskCard } from './wecomCard.js';
import { buildWeComWebhookMessage } from './wecomMessages.js';
import { syncWorkbenchAll } from './wecomWorkbench.js';

const BACKUP_DIR = path.join(DATA_DIR, 'backup');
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

async function pushWecom(text: string, ctx: { title?: string; url?: string } = {}) {
  const config = getConfig();
  if (!config.notification.wecomEnabled) return false;
  let sent = false;

  // 渠道一：企微应用消息（推送给所有已绑定企微的成员）
  const n = config.notification;
  if (n.wecomCorpId && n.wecomAgentId && n.wecomSecret && n.wecomSecret !== '******') {
    const users = (db.prepare(`SELECT wecom_user_id FROM users WHERE wecom_user_id IS NOT NULL AND wecom_user_id<>''`).all() as { wecom_user_id: string }[]).map((r) => r.wecom_user_id);
    if (users.length) {
      const result = await sendWeComAppMessage(config, users.join('|'), text, ctx);
      log('REMINDER', 'app', result.ok ? 'SUCCESS' : 'FAILED', result.ok ? undefined : result.errmsg ?? `errcode ${result.errcode ?? 'unknown'}`);
      sent = sent || result.ok;
    }
  }

  // 渠道二：企微群机器人 Webhook
  const webhook = n.groupRobotWebhook;
  if (webhook && webhook !== '******') {
    try {
      // 只向企微官方 Webhook 域名发起请求，并禁用重定向，防止出站 SSRF
      const u = new URL(webhook);
      if (u.protocol !== 'https:' || u.hostname !== 'qyapi.weixin.qq.com' || u.pathname !== '/cgi-bin/webhook/send') {
        log('REMINDER', 'webhook', 'FAILED', 'Webhook 地址不受信任');
      } else {
        const res = await fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildWeComWebhookMessage(config, text, ctx)),
          redirect: 'manual',
          signal: AbortSignal.timeout(5000),
        });
        const ok = res.ok;
        log('REMINDER', 'webhook', ok ? 'SUCCESS' : 'FAILED', ok ? undefined : `HTTP ${res.status}`);
        sent = sent || ok;
      }
    } catch (e) {
      log('REMINDER', 'webhook', 'FAILED', e instanceof Error ? e.message : 'unknown');
    }
  }
  return sent;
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
  const tasks = db.prepare(`SELECT t.id, t.title, t.due_date, t.assignee_id, t.status, u.wecom_user_id
    FROM tasks t LEFT JOIN users u ON u.id = t.assignee_id
    WHERE t.archived=0 AND t.status<>'DONE' AND t.due_date IS NOT NULL AND t.assignee_id IS NOT NULL`).all() as {
    id: string; title: string; due_date: string; assignee_id: string; status: string; wecom_user_id: string | null;
  }[];
  const existsStmt = db.prepare('SELECT id FROM inbox WHERE user_id=? AND type=? AND task_id=? AND created_at>=?');
  const insertStmt = db.prepare('INSERT INTO inbox (id,user_id,type,task_id,payload,created_at) VALUES (?,?,?,?,?,?)');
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
      insertStmt.run(uid(), task.assignee_id, type, task.id, JSON.stringify({ title: task.title, dueDate: task.due_date, diff }), now());
    }
  })();
  if (!todayDueReady || !todayDueItems.length || !config.notification.events.DUE_SOON) return;

  const autoCard = config.notification.wecomCardEnabled !== false && config.notification.wecomCardAutoPush === true;
  if (!autoCard) {
    const key = `due-today:${today}`;
    const already = db.prepare('SELECT id FROM wecom_sync_logs WHERE target=? AND target_id=? AND created_at>=?')
      .get('REMINDER', key, since);
    if (!already) {
      const titles = todayDueItems.map((t) => t.title);
      const preview = titles.slice(0, 5).join('、');
      const more = titles.length > 5 ? ` 等 ${titles.length} 项` : '';
      await pushWecom(`【今日到期提醒】今天到期 ${titles.length} 项：${preview}${more}`, {
        title: '今日到期提醒', url: `${PUBLIC_BASE_URL}/?filter=dueSoon`,
      });
      db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
        VALUES (?,?,?,?,?,?,0,?)`).run(uid(), 'REMINDER', key, 'OUTBOUND', 'SUCCESS', null, now());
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
    if (!wecomUserId) continue;
    const count = sentCount.get(wecomUserId) ?? (countUserStmt.get(wecomUserId, since) as { n: number }).n;
    if (count >= MAX_AUTO_CARDS_PER_USER_PER_DAY) {
      const list = overflow.get(wecomUserId) ?? [];
      list.push(item.title); overflow.set(wecomUserId, list);
      continue;
    }
    if (sentCardStmt.get(`auto:${item.id}`, since)) continue;
    const full = db.prepare('SELECT * FROM tasks WHERE id=?').get(item.id) as Record<string, unknown>;
    const result = await sendAutoTaskCard(full, wecomUserId, config);
    if (result.ok) sentCount.set(wecomUserId, count + 1);
  }
  for (const [wecomUserId, titles] of overflow) {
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

// 每天 09:00 企微群机器人进度摘要（日期口径与业务时区一致）
schedule('daily', '0 9 * * *', async () => {
  const today = businessToday();
  const row = db.prepare(`SELECT
      SUM(CASE WHEN status<>'DONE' THEN 1 ELSE 0 END) AS undone,
      SUM(CASE WHEN status<>'DONE' AND due_date < ? THEN 1 ELSE 0 END) AS overdue,
      SUM(CASE WHEN status<>'DONE' AND due_date = ? THEN 1 ELSE 0 END) AS today
    FROM tasks WHERE archived=0`).get(today, today) as { undone: number; overdue: number; today: number };
  await pushWecom(`【任务进度日报】未完成 ${row.undone ?? 0} / 逾期 ${row.overdue ?? 0} / 今日到期 ${row.today ?? 0}`, {
    title: '任务进度日报', url: `${PUBLIC_BASE_URL}/stats`,
  });
});

// 每天 02:00 SQLite 在线备份（db.backup 避免 SQL 拼接与长阻塞）+ 保留轮转 + WAL checkpoint
schedule('backup', '0 2 * * *', async () => {
  const date = businessToday();
  const file = path.join(BACKUP_DIR, `${date}.db`);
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
  rotateBackups(date);
  log('BACKUP', date, 'SUCCESS', undefined, 0);
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) { console.warn('[jobs] wal_checkpoint:', e); }
});

const BACKUP_KEEP_DAYS = 7;
const BACKUP_KEEP_WEEKS = 4;
const BACKUP_KEEP_MONTHS = 3;
function rotateBackups(todayStr: string) {
  const files = fs.readdirSync(BACKUP_DIR)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.db$/.test(f))
    .map((f) => ({ name: f, date: f.slice(0, 10) }))
    .sort((a, b) => b.date.localeCompare(a.date));
  const todayMs = new Date(`${todayStr}T00:00:00Z`).getTime();
  const seenWeek = new Set<string>();
  const seenMonth = new Set<string>();
  for (const { name, date } of files) {
    const ageDays = Math.round((todayMs - new Date(`${date}T00:00:00Z`).getTime()) / 86400000);
    const weekKey = String(Math.floor(ageDays / 7));
    const monthKey = date.slice(0, 7);
    let keep = ageDays <= BACKUP_KEEP_DAYS;
    if (!keep && ageDays <= BACKUP_KEEP_WEEKS * 7 && !seenWeek.has(weekKey)) { seenWeek.add(weekKey); keep = true; }
    if (!keep && ageDays <= BACKUP_KEEP_MONTHS * 31 && !seenMonth.has(monthKey)) { seenMonth.add(monthKey); keep = true; }
    if (!keep) { try { fs.unlinkSync(path.join(BACKUP_DIR, name)); } catch { /* ignore */ } }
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
    db.prepare(`DELETE FROM ${table} WHERE created_at < ?`).run(new Date(Date.now() - days * 86400000).toISOString());
  }
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) { console.warn('[jobs] wal_checkpoint:', e); }
});

console.log(`[jobs] cron tasks registered (tz=${BUSINESS_TZ})`);

// 启动自检：确认备份目录可写，避免定时任务静默失败
try { fs.accessSync(BACKUP_DIR, fs.constants.W_OK); } catch { console.warn('[jobs] 备份目录不可写：', BACKUP_DIR); }
