import cron from 'node-cron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, DATA_DIR } from './db.js';
import { getConfig } from './config.js';

const BACKUP_DIR = path.join(DATA_DIR, 'backup');
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();

function log(target: string, targetId: string, status: string, error?: string) {
  db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
    VALUES (?,?,?,?,?,?,0,?)`).run(uid(), target, targetId, 'OUTBOUND', status, error ?? null, now());
}

async function pushWecom(text: string) {
  const config = getConfig();
  const webhook = config.notification.groupRobotWebhook as string | undefined;
  if (!config.notification.wecomEnabled || !webhook) return false;
  try {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
      signal: AbortSignal.timeout(5000),
    });
    const ok = res.ok;
    log('REMINDER', 'daily', ok ? 'SUCCESS' : 'FAILED', ok ? undefined : `HTTP ${res.status}`);
    return ok;
  } catch (e) {
    log('REMINDER', 'daily', 'FAILED', e instanceof Error ? e.message : 'unknown');
    return false;
  }
}

// 每 10 分钟扫描到期 / 逾期任务，生成站内收件箱消息
cron.schedule('*/10 * * * *', () => {
  const config = getConfig();
  const days = config.notification.remindBeforeDays as number;
  const tasks = db.prepare(`SELECT t.id, t.title, t.due_date, t.assignee_id, t.status
    FROM tasks t WHERE t.archived=0 AND t.status<>'DONE' AND t.due_date IS NOT NULL AND t.assignee_id IS NOT NULL`).all() as {
    id: string; title: string; due_date: string; assignee_id: string; status: string;
  }[];
  const today = new Date(); today.setHours(0, 0, 0, 0);
  for (const task of tasks) {
    const due = new Date(`${task.due_date}T00:00:00`);
    const diff = Math.round((due.getTime() - today.getTime()) / 86400000);
    const type = diff < 0 ? 'OVERDUE' : diff <= days ? 'DUE_SOON' : null;
    if (!type || !config.notification.events[type]) continue;
    // created_at 为 ISO 字符串，用同格式的时间戳比较，避免与 date('now') 混用导致去重失效
    const since = new Date(Date.now() - 86400000).toISOString();
    const exists = db.prepare(`SELECT id FROM inbox WHERE user_id=? AND type=? AND task_id=? AND created_at>?`)
      .get(task.assignee_id, type, task.id, since);
    if (exists) continue;
    db.prepare('INSERT INTO inbox (id,user_id,type,task_id,payload,created_at) VALUES (?,?,?,?,?,?)')
      .run(uid(), task.assignee_id, type, task.id, JSON.stringify({ title: task.title, dueDate: task.due_date, diff }), now());
  }
});

// 每天 09:00 企微群机器人进度摘要
cron.schedule('0 9 * * *', async () => {
  const row = db.prepare(`SELECT
      SUM(CASE WHEN status<>'DONE' THEN 1 ELSE 0 END) AS undone,
      SUM(CASE WHEN status<>'DONE' AND due_date < date('now') THEN 1 ELSE 0 END) AS overdue,
      SUM(CASE WHEN status<>'DONE' AND due_date = date('now') THEN 1 ELSE 0 END) AS today
    FROM tasks WHERE archived=0`).get() as { undone: number; overdue: number; today: number };
  await pushWecom(`【任务进度日报】未完成 ${row.undone ?? 0} / 逾期 ${row.overdue ?? 0} / 今日到期 ${row.today ?? 0}`);
});

// 每天 02:00 SQLite 在线备份
cron.schedule('0 2 * * *', () => {
  try {
    const date = new Date().toISOString().slice(0, 10);
    const file = path.join(BACKUP_DIR, `${date}.db`);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    db.exec(`VACUUM INTO '${file}'`);
  } catch (e) {
    console.error('[backup]', e);
  }
});

console.log('[jobs] cron tasks registered');

// 启动自检：确认备份目录可写，避免定时任务静默失败
try { fs.accessSync(BACKUP_DIR, fs.constants.W_OK); } catch { console.warn('[jobs] 备份目录不可写：', BACKUP_DIR); }
