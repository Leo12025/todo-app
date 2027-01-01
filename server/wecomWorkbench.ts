import { db } from './db.js';
import { getConfig, saveConfig } from './config.js';
import { PUBLIC_BASE_URL, businessToday } from './env.js';
import { visibleTaskProjectWhere, visibleTaskWhere } from './visibility.js';
import { computeUnread } from './messageCenter.js';
import type { AuthUser } from './auth.js';
import { getWorkbenchData, setWorkbenchData, setWorkbenchTemplate, type WorkbenchKeydata, type WeComResult } from './wecomApi.js';
import { chinaDayStartIso, chinaNextDayStartIso } from '../shared/timezone.js';
import type { AppConfig, WecomWorkbenchItem, WecomWorkbenchMetric } from '@shared/types';

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const lastSyncAt = new Map<string, number>();

const JUMP_BY_METRIC: Record<WecomWorkbenchMetric, string> = {
  mine: `${PUBLIC_BASE_URL}/`,
  overdue: `${PUBLIC_BASE_URL}/?filter=overdue`,
  dueSoon: `${PUBLIC_BASE_URL}/?filter=dueSoon`,
  doneToday: `${PUBLIC_BASE_URL}/stats`,
  unread: `${PUBLIC_BASE_URL}/inbox`,
};

const DEFAULT_ITEMS: WecomWorkbenchItem[] = [
  { key: '我的待办', metric: 'mine' },
  { key: '已逾期', metric: 'overdue' },
  { key: '3 天内到期', metric: 'dueSoon' },
  { key: '今日完成', metric: 'doneToday' },
];

function logSync(targetId: string, status: string, error?: string) {
  try {
    db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
      VALUES (?,?,?,?,?,?,0,?)`).run(uid(), 'WORKBENCH', targetId, 'OUTBOUND', status, error ?? null, now());
  } catch (e) { console.error('[wecom-workbench] log failed:', e); }
}

/** 按用户可见范围统计关键数据，口径与工作台首页一致 */
export function computeWorkbenchKeydata(user: AuthUser, config: AppConfig = getConfig()): WorkbenchKeydata {
  const today = businessToday();
  const soon = businessToday(new Date(Date.now() + 3 * 86400000));
  const dayStart = chinaDayStartIso(today);
  const dayEnd = chinaNextDayStartIso(today);
  const vis = visibleTaskProjectWhere(user, 't');
  const vt = visibleTaskWhere(user, 't');
  const counts = db.prepare(`SELECT
      SUM(CASE WHEN status_is_active(t.status)=1 THEN 1 ELSE 0 END) AS mine,
      SUM(CASE WHEN status_is_active(t.status)=1 AND t.due_date IS NOT NULL AND t.due_date < ? THEN 1 ELSE 0 END) AS overdue,
      SUM(CASE WHEN status_is_active(t.status)=1 AND t.due_date IS NOT NULL AND t.due_date >= ? AND t.due_date <= ? THEN 1 ELSE 0 END) AS dueSoon,
      SUM(CASE WHEN status_is_done(t.status)=1 AND t.completed_at>=? AND t.completed_at<? THEN 1 ELSE 0 END) AS doneToday
    FROM tasks t WHERE t.archived=0 AND t.deleted_at IS NULL AND t.assignee_id=?${vis.sql}${vt.sql}`)
    .get(today, today, soon, dayStart, dayEnd, user.id, ...vis.params, ...vt.params) as Record<string, number | null>;
  const unread = computeUnread(user.id).total;
  const values: Record<WecomWorkbenchMetric, number> = {
    mine: counts.mine ?? 0, overdue: counts.overdue ?? 0, dueSoon: counts.dueSoon ?? 0,
    doneToday: counts.doneToday ?? 0, unread,
  };
  const items = (config.notification.wecomWorkbenchItems?.length ? config.notification.wecomWorkbenchItems : DEFAULT_ITEMS).slice(0, 4);
  return {
    items: items.map((it) => ({ key: it.key.slice(0, 64), data: String(values[it.metric] ?? 0), jump_url: JUMP_BY_METRIC[it.metric] })),
  };
}

/** 设置企业默认模版（未同步个人数据时展示 --），并可覆盖已有用户数据 */
export async function applyWorkbenchTemplate(config: AppConfig = getConfig(), replaceUserData = false): Promise<WeComResult> {
  const items = (config.notification.wecomWorkbenchItems?.length ? config.notification.wecomWorkbenchItems : DEFAULT_ITEMS).slice(0, 4);
  const keydata: WorkbenchKeydata = {
    items: items.map((it) => ({ key: it.key.slice(0, 64), data: '--', jump_url: JUMP_BY_METRIC[it.metric] })),
  };
  const result = await setWorkbenchTemplate(config, { type: 'keydata', keydata, replace_user_data: replaceUserData });
  logSync('template', result.ok ? 'SUCCESS' : 'FAILED', result.ok ? undefined : result.errmsg);
  return result;
}

/** 同步单个已绑定成员的工作台关键数据；60 秒内重复触发跳过以遵守 10 次/分钟限额 */
export async function syncWorkbenchForUser(userId: string, config: AppConfig = getConfig(), force = false): Promise<WeComResult & { skipped?: boolean }> {
  const row = db.prepare('SELECT id, name, role, wecom_user_id FROM users WHERE id=?').get(userId) as {
    id: string; name: string; role: 'admin' | 'member'; wecom_user_id: string | null;
  } | undefined;
  if (!row?.wecom_user_id) return { ok: false, errmsg: '成员未绑定企业微信', skipped: true };
  if (!force && Date.now() - (lastSyncAt.get(userId) ?? 0) < 60000) return { ok: true, skipped: true };
  lastSyncAt.set(userId, Date.now());
  const keydata = computeWorkbenchKeydata({ id: row.id, name: row.name, role: row.role, wecomUserId: row.wecom_user_id }, config);
  const result = await setWorkbenchData(config, row.wecom_user_id, keydata);
  logSync(row.wecom_user_id, result.ok ? 'SUCCESS' : 'FAILED', result.ok ? undefined : result.errmsg);
  return result;
}

/** 同步全部已绑定成员 */
export async function syncWorkbenchAll(config: AppConfig = getConfig(), force = false) {
  const users = db.prepare(`SELECT id FROM users WHERE wecom_user_id IS NOT NULL AND wecom_user_id<>''`).all() as { id: string }[];
  let ok = 0, failed = 0, skipped = 0;
  for (const u of users) {
    const r = await syncWorkbenchForUser(u.id, config, force);
    if (r.skipped) skipped++;
    else if (r.ok) ok++;
    else failed++;
  }
  return { total: users.length, ok, failed, skipped };
}

/** 响应企微 switch_workbench_mode 事件：启停本系统的同步开关 */
export async function handleWorkbenchModeSwitch(mode: 1 | 0) {
  const config = getConfig();
  config.notification.wecomWorkbenchEnabled = mode === 1;
  config.updatedAt = now();
  config.updatedBy = 'wecom-event';
  saveConfig(config);
  logSync('switch_workbench_mode', 'SUCCESS');
  if (mode === 1) {
    // 覆盖旧的用户数据，确保模板键名与计数同步生效
    await applyWorkbenchTemplate(config, true);
    if (config.notification.wecomEnabled) await syncWorkbenchAll(config, true);
  }
}

export function getWorkbenchDataForUser(config: AppConfig, wecomUserId: string) {
  return getWorkbenchData(config, wecomUserId);
}
