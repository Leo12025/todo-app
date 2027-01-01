import { Router } from 'express';
import { db } from '../db.js';
import { actor as currentActor, requireAdmin } from '../auth.js';
import { getConfig, saveConfig, mergeConfig, validateConfig, maskSecrets } from '../config.js';
import { visibleProjectIds, visibleTaskWhere } from '../visibility.js';
import { clampLimit, listResult, safeJson, selectRows } from '../pagination.js';
import { businessToday } from '../env.js';
import { chinaDayStartIso } from '../../shared/timezone.js';
import type { AppConfig, ApiResponse } from '@shared/types';

export const analytics = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T): ApiResponse<T> => ({ code: 0, data, message: 'ok' });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });

// ---------- 统计看板（支持 mine / all / project 三种口径） ----------
analytics.get('/stats', (req, res) => {
  const q = req.query as { projectId?: string; scope?: string };
  const scopeMode = ['mine', 'all', 'project'].includes(q.scope ?? '')
    ? q.scope! : (q.projectId ? 'project' : 'all');
  const me = currentActor(req);
  const visible = visibleProjectIds(req.authUser!);
  const scope = scopeMode === 'project'
    ? (q.projectId && visible.includes(q.projectId) ? [q.projectId] : [])
    : visible;
  const inSql = scope.length ? scope.map(() => '?').join(',') : 'NULL';
  const mineOnly = scopeMode === 'mine';
  const assigneeSql = mineOnly ? ' AND t.assignee_id=?' : '';
  const mineParams = mineOnly ? [me] : [];
  const today = businessToday();
  const vt = visibleTaskWhere(req.authUser!, 't');

  const totals = db.prepare(`SELECT
      SUM(CASE WHEN status_is_active(t.status)=1 OR status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS total,
      SUM(CASE WHEN t.status='TODO' THEN 1 ELSE 0 END) AS todo,
      SUM(CASE WHEN t.status='IN_PROGRESS' THEN 1 ELSE 0 END) AS in_progress,
      SUM(CASE WHEN status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN status_is_active(t.status)=1 AND t.due_date IS NOT NULL AND t.due_date < ? THEN 1 ELSE 0 END) AS overdue
    FROM tasks t WHERE t.archived=0 AND t.deleted_at IS NULL AND t.project_id IN (${inSql})${assigneeSql}${vt.sql}`)
    .get(today, ...scope, ...mineParams, ...vt.params) as Record<string, number>;

  // 非管理员不得借统计接口拿到全系统成员名册：只下发当前用户自己的分项
  const restrictAssignee = mineOnly || req.authUser!.role !== 'admin';
  const assigneeParams = restrictAssignee ? [me] : [];
  const byAssignee = db.prepare(`SELECT u.id, u.name,
      SUM(CASE WHEN status_is_active(t.status)=1 OR status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS total,
      SUM(CASE WHEN status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN t.status='IN_PROGRESS' THEN 1 ELSE 0 END) AS in_progress,
      SUM(CASE WHEN status_is_active(t.status)=1 AND t.due_date IS NOT NULL AND t.due_date < ? THEN 1 ELSE 0 END) AS overdue
    FROM users u LEFT JOIN tasks t ON t.assignee_id=u.id AND t.archived=0 AND t.deleted_at IS NULL AND t.project_id IN (${inSql})${vt.sql}
    ${restrictAssignee ? 'WHERE u.id=?' : ''}
    GROUP BY u.id ORDER BY total DESC`).all(today, ...scope, ...vt.params, ...assigneeParams) as Record<string, unknown>[];

  // 近 7 天创建 / 完成趋势（按业务时区补零，前端直接画）
  const dayList: string[] = [];
  for (let i = 6; i >= 0; i--) {
    dayList.push(businessToday(new Date(Date.now() - i * 86400000)));
  }
  const trendWhere = `WHERE t.archived=0 AND t.deleted_at IS NULL AND t.project_id IN (${inSql})${assigneeSql}${vt.sql} AND `;
  const trendParams = [...scope, ...mineParams, ...vt.params];
  const trendStart = chinaDayStartIso(dayList[0]);
  const createdRows = db.prepare(`SELECT substr(datetime(t.created_at, '+8 hours'),1,10) AS day, COUNT(*) AS n
    FROM tasks t ${trendWhere}t.created_at >= ? GROUP BY day`).all(...trendParams, trendStart) as { day: string; n: number }[];
  const doneRows = db.prepare(`SELECT substr(datetime(t.completed_at, '+8 hours'),1,10) AS day, COUNT(*) AS n
    FROM tasks t ${trendWhere}status_is_done(t.status)=1 AND t.completed_at IS NOT NULL AND t.completed_at >= ? GROUP BY day`).all(...trendParams, trendStart) as { day: string; n: number }[];
  const createdMap = Object.fromEntries(createdRows.map((r) => [r.day, r.n]));
  const doneMap = Object.fromEntries(doneRows.map((r) => [r.day, r.n]));
  const trend = dayList.map((day) => ({ day: `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`, created: createdMap[day] ?? 0, completed: doneMap[day] ?? 0 }));

  const total = totals.total ?? 0;
  const done = totals.done ?? 0;
  const overdue = totals.overdue ?? 0;
  res.json(ok({
    total,
    byStatus: { TODO: totals.todo ?? 0, IN_PROGRESS: totals.in_progress ?? 0, DONE: done },
    completionRate: total ? Math.round((done / total) * 100) : 0,
    overdueCount: overdue,
    overdueRate: total ? Math.round((overdue / total) * 100) : 0,
    byAssignee: byAssignee.map((r) => ({
      id: r.id, name: r.name, total: r.total, done: r.done, inProgress: r.in_progress, overdue: r.overdue,
    })),
    trend,
  }));
});

/** 埋点 payload 结构/体积/深度校验：stringify ≤4KB、嵌套深度 ≤3、键数 ≤30 */
function validTelemetryPayload(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v !== 'object' || Array.isArray(v)) return false;
  let text: string;
  try { text = JSON.stringify(v); } catch { return false; }
  if (!text || text.length > 4096) return false;
  let keys = 0;
  const walk = (x: unknown, depth: number): boolean => {
    if (x === null || typeof x !== 'object') return true;
    if (depth > 3) return false;
    const entries = Array.isArray(x)
      ? x.map((item, i) => [String(i), item] as const)
      : Object.entries(x as Record<string, unknown>);
    keys += entries.length;
    if (keys > 30) return false;
    return entries.every(([, item]) => walk(item, depth + 1));
  };
  return walk(v, 1);
}

// ---------- 埋点 ----------
analytics.post('/telemetry', (req, res) => {
  const { event, payload } = req.body as { event: string; payload?: Record<string, unknown> };
  if (!event?.trim()) return res.status(400).json(fail('事件名必填'));
  if (!validTelemetryPayload(payload)) return res.status(400).json(fail('埋点数据过大或结构无效', 400));
  db.prepare('INSERT INTO telemetry (id,event,user_id,payload,created_at) VALUES (?,?,?,?,?)')
    .run(uid(), event.trim().slice(0, 60), currentActor(req), JSON.stringify(payload ?? {}), now());
  res.json(ok({ ok: true }));
});

analytics.get('/telemetry', requireAdmin, (req, res) => {
  const { rows, total, paging } = selectRows<Record<string, unknown>>(
    req, 'SELECT * FROM telemetry ORDER BY created_at DESC', [], clampLimit(req.query.limit, 200, 50));
  const list = rows.map((r) => ({
    id: r.id, event: r.event, userId: r.user_id,
    payload: safeJson<Record<string, unknown>>(r.payload, {}), createdAt: r.created_at,
  }));
  res.json(ok(listResult(list, total, paging)));
});

analytics.get('/telemetry/summary', requireAdmin, (_req, res) => {
  const rows = db.prepare(`SELECT event, COUNT(*) AS count, MAX(created_at) AS lastAt
    FROM telemetry GROUP BY event ORDER BY count DESC`).all() as Record<string, unknown>[];
  res.json(ok(rows.map((r) => ({ event: r.event, count: r.count, lastAt: r.lastAt }))));
});

// ---------- 配置导入 / 导出 ----------
analytics.get('/config/export', requireAdmin, (_req, res) => {
  const config = getConfig();
  // 导出时对 Secret 脱敏，避免明文外泄
  const safe = maskSecrets(config);
  res.json(ok({ config: safe, exportedAt: now(), note: '凭据已脱敏，导入后需重新填写' }));
});

analytics.post('/config/import', requireAdmin, (req, res) => {
  const incoming = (req.body as { config?: Partial<AppConfig> }).config;
  if (!incoming || typeof incoming !== 'object') return res.status(400).json(fail('配置内容无效'));
  const current = getConfig();
  // 深合并已知字段，保留当前 Secret（导入文件里的脱敏值不覆盖），并做关键字段校验
  const next = mergeConfig(current, incoming);
  next.notification.wecomSecret = current.notification.wecomSecret;
  for (const key of ['wecomCallbackToken', 'wecomCallbackAesKey', 'groupRobotWebhook'] as const) {
    const incomingVal = incoming.notification?.[key];
    if (incomingVal === '******' || !incomingVal) {
      (next.notification as unknown as Record<string, unknown>)[key] = current.notification[key];
    }
  }
  const invalid = validateConfig(next);
  if (invalid) return res.status(400).json(fail(invalid));
  next.id = 'default'; next.updatedAt = now(); next.updatedBy = currentActor(req);
  saveConfig(next);
  db.prepare('INSERT INTO activities (id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?)')
    .run(uid(), '', currentActor(req), 'CONFIG_CHANGED', JSON.stringify({ imported: true }), now());
  res.json(ok(maskSecrets(next)));
});
