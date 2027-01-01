import { createHash } from 'node:crypto';
import { db } from './db.js';
import { businessDayStartIso, businessToday } from './env.js';
import { addCalendarDays } from '@shared/datePhrase';
import { visibleProjectIds, visibleTaskWhere } from './visibility.js';
import { foldActivities, userName, userNameMap } from './eventFold.js';
import { pushWecom, reportDeepLink } from './wecomPush.js';
import { safeJson } from './pagination.js';
import type { AuthUser } from './auth.js';
import type { ReportPayload, ReportPeriodType, ReportRecord } from '@shared/types';

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const LABEL: Record<ReportPeriodType, string> = { day: '日报', week: '周报', month: '月报' };
// 活动流上限，避免单次报告展开过多历史事件
const ACTIVITY_LIMIT = 600;
const IN_CHUNK = 400;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 100;

/** IN 查询分块，避免超出 SQLite 变量上限 */
function chunked<T>(list: T[], fn: (chunk: T[]) => void) {
  for (let i = 0; i < list.length; i += IN_CHUNK) fn(list.slice(i, i + IN_CHUNK));
}

/** 字段级过滤条件，或直接传 user 由内部调用 visibleTaskWhere */
export type TaskFilterInput = { sql: string; params: string[] } | AuthUser | undefined;
export function resolveTaskFilter(input?: TaskFilterInput, alias = 't'): { sql: string; params: string[] } {
  if (!input) return { sql: '', params: [] };
  if ('sql' in input) return input;
  return visibleTaskWhere(input, alias);
}

// ---------- 报表原始聚合缓存（仅缓存未裁剪结果，用户视图仍由 sanitizeReport 裁剪） ----------
const reportCache = new Map<string, { expires: number; payload: ReportPayload }>();

/** 任务/授权/活动/记录单/项目可见性变化时自动失效缓存 */
function cacheVersion(): string {
  const fp = db.prepare(`SELECT
    (SELECT COUNT(*) FROM tasks) AS tasks,
    (SELECT MAX(updated_at) FROM tasks) AS tasksUpdated,
    (SELECT GROUP_CONCAT(id || ':' || sensitivity || ':' || updated_at, ',')
      FROM (SELECT id, sensitivity, updated_at FROM tasks WHERE sensitivity <> 'normal' ORDER BY id)) AS sensitive,
    (SELECT GROUP_CONCAT(task_id || ':' || user_id, ',')
      FROM (SELECT task_id, user_id FROM task_viewers ORDER BY task_id, user_id)) AS viewers,
    (SELECT COUNT(*) FROM activities) AS activities,
    (SELECT MAX(created_at) FROM activities) AS activitiesCreated,
    (SELECT COUNT(*) FROM project_records) AS records,
    (SELECT MAX(generated_at) FROM project_records) AS recordsGenerated,
    (SELECT MAX(visibility_updated_at) FROM projects) AS projectsVisibility`).get() as Record<string, unknown>;
  return createHash('sha1').update(JSON.stringify(fp)).digest('hex');
}

export function invalidateReportCache(): void {
  reportCache.clear();
}

function cacheSet(key: string, payload: ReportPayload): void {
  if (reportCache.size >= CACHE_MAX) {
    const oldest = reportCache.keys().next().value;
    if (oldest !== undefined) reportCache.delete(oldest);
  }
  reportCache.set(key, { expires: Date.now() + CACHE_TTL_MS, payload: structuredClone(payload) });
}

export function periodWindow(type: ReportPeriodType, at: Date = new Date()) {
  const today = businessToday(at);
  if (type === 'day') {
    const prev = addCalendarDays(today, -1);
    return { key: today, from: today, toExclusive: addCalendarDays(today, 1), label: today, prevFrom: prev, prevToExclusive: today };
  }
  if (type === 'week') {
    const [y, m, d] = today.split('-').map(Number);
    const wd = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
    const from = addCalendarDays(today, -wd);
    return {
      key: from, from, toExclusive: addCalendarDays(from, 7), label: `${from} ~ ${addCalendarDays(from, 6)}`,
      prevFrom: addCalendarDays(from, -7), prevToExclusive: from,
    };
  }
  const [y, m] = today.split('-').map(Number);
  const from = `${y}-${String(m).padStart(2, '0')}-01`;
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  const toExclusive = `${nextY}-${String(nextM).padStart(2, '0')}-01`;
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  const prevFrom = `${prevY}-${String(prevM).padStart(2, '0')}-01`;
  return { key: `${y}-${String(m).padStart(2, '0')}`, from, toExclusive, label: from.slice(0, 7), prevFrom, prevToExclusive: from };
}

/** 业务时区自然日区间 → UTC ISO 半开区间 */
function rangeIso(from: string, toExclusive: string): [string, string] {
  return [
    businessDayStartIso(new Date(`${from}T12:00:00Z`)),
    businessDayStartIso(new Date(`${toExclusive}T12:00:00Z`)),
  ];
}

/** 遗留问题闭环率：历次记录单中带 taskId 的遗留项，在当前已完成的比例 */
export function leftoverClosure(visible: string[], taskFilter?: TaskFilterInput) {
  if (!visible.length) return { total: 0, closed: 0, rate: 0 };
  const vf = resolveTaskFilter(taskFilter);
  const inSql = visible.map(() => '?').join(',');
  const rows = db.prepare(`SELECT payload_json FROM project_records WHERE project_id IN (${inSql})`).all(...visible) as { payload_json: string }[];
  const ids = new Set<string>();
  for (const r of rows) {
    const p = safeJson<{ leftover?: { taskId?: string }[] }>(r.payload_json, {});
    for (const item of p.leftover ?? []) if (item.taskId) ids.add(item.taskId);
  }
  const list = [...ids];
  if (!list.length) return { total: 0, closed: 0, rate: 0 };
  let closed = 0;
  let existing = 0;
  // 单条 IN + 条件聚合取代按 50 个 ID 分块的双查询循环
  chunked(list, (chunk) => {
    const ph = chunk.map(() => '?').join(',');
    const agg = db.prepare(`SELECT COUNT(*) AS existing,
        SUM(CASE WHEN status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS done
      FROM tasks t WHERE t.deleted_at IS NULL AND t.id IN (${ph})${vf.sql}`).get(...chunk, ...vf.params) as { existing: number; done: number | null };
    existing += agg.existing;
    closed += agg.done ?? 0;
  });
  closed += list.length - existing; // 已删除（含软删）的遗留任务视为不再需要跟进
  return { total: list.length, closed, rate: list.length ? Math.round((closed / list.length) * 100) : 0 };
}

/** 统一报告聚合：日/周/月共用同一口径，与 /stats 一致 */
export function buildReport(
  type: ReportPeriodType, user: AuthUser, scope = 'all', at: Date = new Date(),
  taskFilter?: TaskFilterInput,
): ReportPayload {
  const win = periodWindow(type, at);
  const visible = visibleProjectIds(user);
  const vf = resolveTaskFilter(taskFilter);
  const cacheKey = [
    type, win.key, scope, user.role, user.id, [...visible].sort().join(','),
    vf.sql, JSON.stringify(vf.params), cacheVersion(),
  ].join('|');
  const cached = reportCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return structuredClone(cached.payload);
  if (cached) reportCache.delete(cacheKey);
  const scopeId = scope.startsWith('project:') ? scope.slice(8) : '';
  const projectIds = scopeId ? (visible.includes(scopeId) ? [scopeId] : []) : visible;
  const inSql = projectIds.length ? projectIds.map(() => '?').join(',') : 'NULL';
  const [fromIso, toIso] = rangeIso(win.from, win.toExclusive);
  const [prevFromIso, prevToIso] = rangeIso(win.prevFrom, win.prevToExclusive);
  const today = businessToday(at);
  const generatedAt = now();

  // 条件聚合计数，不再把周期内全部任务行读到内存；GROUP BY 同时产出项目/成员维度
  type AggRow = { project_id: string; assignee_id: string | null; n: number };
  const createdAgg = db.prepare(`SELECT t.project_id, t.assignee_id, COUNT(*) AS n FROM tasks t
    WHERE t.deleted_at IS NULL AND t.archived=0 AND t.project_id IN (${inSql}) AND t.created_at>=? AND t.created_at<?${vf.sql}
    GROUP BY t.project_id, t.assignee_id`).all(...projectIds, fromIso, toIso, ...vf.params) as AggRow[];
  const completedAgg = db.prepare(`SELECT t.project_id, t.assignee_id, COUNT(*) AS n FROM tasks t
    WHERE t.deleted_at IS NULL AND t.archived=0 AND t.project_id IN (${inSql}) AND status_is_done(t.status)=1 AND t.completed_at>=? AND t.completed_at<?${vf.sql}
    GROUP BY t.project_id, t.assignee_id`).all(...projectIds, fromIso, toIso, ...vf.params) as AggRow[];
  const prevCreated = (db.prepare(`SELECT COUNT(*) AS n FROM tasks t WHERE t.deleted_at IS NULL AND t.archived=0 AND t.project_id IN (${inSql}) AND t.created_at>=? AND t.created_at<?${vf.sql}`)
    .get(...projectIds, prevFromIso, prevToIso, ...vf.params) as { n: number }).n;
  const prevCompleted = (db.prepare(`SELECT COUNT(*) AS n FROM tasks t WHERE t.deleted_at IS NULL AND t.archived=0 AND t.project_id IN (${inSql}) AND status_is_done(t.status)=1 AND t.completed_at>=? AND t.completed_at<?${vf.sql}`)
    .get(...projectIds, prevFromIso, prevToIso, ...vf.params) as { n: number }).n;

  const createdByProject = new Map<string, number>();
  const completedByProject = new Map<string, number>();
  const createdByUser = new Map<string, number>();
  const completedByUser = new Map<string, number>();
  const bump = (m: Map<string, number>, key: string, n: number) => m.set(key, (m.get(key) ?? 0) + n);
  let created = 0;
  let completed = 0;
  for (const r of createdAgg) {
    created += r.n;
    bump(createdByProject, String(r.project_id), r.n);
    if (r.assignee_id) bump(createdByUser, String(r.assignee_id), r.n);
  }
  for (const r of completedAgg) {
    completed += r.n;
    bump(completedByProject, String(r.project_id), r.n);
    if (r.assignee_id) bump(completedByUser, String(r.assignee_id), r.n);
  }

  const totals = db.prepare(`SELECT SUM(CASE WHEN status_is_active(t.status)=1 OR status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS total,
      SUM(CASE WHEN status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN status_is_active(t.status)=1 AND t.due_date IS NOT NULL AND t.due_date<? THEN 1 ELSE 0 END) AS overdue
    FROM tasks t WHERE t.deleted_at IS NULL AND t.archived=0 AND t.project_id IN (${inSql})${vf.sql}`)
    .get(today, ...projectIds, ...vf.params) as { total: number; done: number | null; overdue: number | null };
  const total = totals.total ?? 0;
  const done = totals.done ?? 0;
  const overdue = totals.overdue ?? 0;

  const projectStats = db.prepare(`SELECT t.project_id,
      SUM(CASE WHEN status_is_active(t.status)=1 OR status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS total,
      SUM(CASE WHEN status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN status_is_active(t.status)=1 AND t.due_date IS NOT NULL AND t.due_date<? THEN 1 ELSE 0 END) AS overdue
    FROM tasks t WHERE t.deleted_at IS NULL AND t.archived=0 AND t.project_id IN (${inSql})${vf.sql} GROUP BY t.project_id`)
    .all(today, ...projectIds, ...vf.params) as { project_id: string; total: number; done: number; overdue: number }[];
  const pstat = new Map(projectStats.map((r) => [r.project_id, r]));
  const projects = projectIds.length
    ? db.prepare(`SELECT id, name, code_prefix, status, closed_at FROM projects WHERE id IN (${inSql})`).all(...projectIds) as { id: string; name: string; code_prefix: string; status: string; closed_at: string | null }[]
    : [];
  const byProject = projects.map((p) => ({
    id: p.id, name: p.name, codePrefix: p.code_prefix,
    total: pstat.get(p.id)?.total ?? 0, done: pstat.get(p.id)?.done ?? 0,
    created: createdByProject.get(p.id) ?? 0, completed: completedByProject.get(p.id) ?? 0,
    overdue: pstat.get(p.id)?.overdue ?? 0,
  })).sort((a, b) => b.created + b.completed - a.created - a.completed || a.name.localeCompare(b.name));
  const closedProjects = projects.filter((p) => p.status === 'CLOSED' && p.closed_at && p.closed_at >= fromIso && p.closed_at < toIso).length;

  const byMember = db.prepare(`SELECT u.id, u.name,
      SUM(CASE WHEN status_is_active(t.status)=1 OR status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS total,
      SUM(CASE WHEN status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN status_is_active(t.status)=1 AND t.due_date IS NOT NULL AND t.due_date<? THEN 1 ELSE 0 END) AS overdue
    FROM users u LEFT JOIN tasks t ON t.assignee_id=u.id AND t.deleted_at IS NULL AND t.archived=0 AND t.project_id IN (${inSql})${vf.sql}
    GROUP BY u.id ORDER BY total DESC`).all(today, ...projectIds, ...vf.params) as { id: string; name: string; total: number; done: number; overdue: number }[];
  const memberList = byMember.map((r) => ({
    id: r.id, name: r.name, total: r.total, done: r.done, overdue: r.overdue,
    created: createdByUser.get(r.id) ?? 0, completed: completedByUser.get(r.id) ?? 0,
  })).filter((r) => r.total || r.created || r.completed);

  // 风险：逾期 + 7 天无活动 + 前置未完成。最近活动时间一次 JOIN 预取，避免相关子查询
  const risks: ReportPayload['risks'] = [];
  const openTasks = db.prepare(`SELECT t.*, la.last_activity FROM tasks t
    LEFT JOIN (SELECT a.task_id, MAX(a.created_at) AS last_activity FROM activities a
      WHERE a.project_id IN (${inSql}) GROUP BY a.task_id) la ON la.task_id=t.id
    WHERE t.deleted_at IS NULL AND t.archived=0 AND status_is_active(t.status)=1 AND t.project_id IN (${inSql})${vf.sql}`)
    .all(...projectIds, ...projectIds, ...vf.params) as Record<string, unknown>[];
  const staleCutoff = new Date(at.getTime() - 7 * 86400000).toISOString();
  const candidates: { t: Record<string, unknown>; kind: 'OVERDUE' | 'STALLED' | 'BLOCKED'; deps: string[] }[] = [];
  for (const t of openTasks) {
    const kind: 'OVERDUE' | 'STALLED' | 'BLOCKED' =
      (t.due_date && String(t.due_date) < today) ? 'OVERDUE'
        : ((String(t.last_activity ?? t.created_at) < staleCutoff) ? 'STALLED' : 'BLOCKED');
    let deps: string[] = [];
    if (kind === 'BLOCKED') {
      deps = safeJson<string[]>(t.depends_on, []);
      if (!Array.isArray(deps)) deps = [];
      if (!deps.length) continue;
    }
    candidates.push({ t, kind, deps });
  }
  // 一次性批量预取所有候选依赖的未完成状态
  const depIds = [...new Set(candidates.flatMap((c) => c.deps.map(String)).filter(Boolean))];
  const openDeps = new Set<string>();
  chunked(depIds, (chunk) => {
    const ph = chunk.map(() => '?').join(',');
    const rows = db.prepare(`SELECT t.id FROM tasks t WHERE t.deleted_at IS NULL AND t.archived=0 AND status_is_active(t.status)=1 AND t.id IN (${ph})${vf.sql}`)
      .all(...chunk, ...vf.params) as { id: string }[];
    for (const r of rows) openDeps.add(r.id);
  });

  // 活动与风险条目共用一次用户名批量预取，避免 foldActivities 逐活动查库
  const activities = db.prepare(`SELECT * FROM activities WHERE created_at>=? AND created_at<?${projectIds.length ? ` AND project_id IN (${inSql})` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ${ACTIVITY_LIMIT}`)
    .all(...(projectIds.length ? [fromIso, toIso, ...projectIds] : [fromIso, toIso])) as Record<string, unknown>[];
  const nameIds: (string | null | undefined)[] = openTasks.map((t) => t.assignee_id as string | null);
  for (const a of activities) {
    nameIds.push(a.actor_id as string | null);
    if (a.type === 'ASSIGNEE_CHANGED') {
      const p = safeJson<Record<string, unknown>>(a.payload, {});
      nameIds.push(String(p.from ?? '') || null, String(p.to ?? '') || null);
    }
  }
  const names = userNameMap(nameIds);
  for (const c of candidates) {
    const t = c.t;
    if (c.kind === 'BLOCKED' && !c.deps.some((d) => openDeps.has(String(d)))) continue;
    risks.push({
      taskId: String(t.id), code: String(t.code), title: String(t.title), kind: c.kind,
      detail: c.kind === 'OVERDUE' ? `逾期（截止 ${String(t.due_date)}）` : c.kind === 'STALLED' ? '超过 7 天无进展' : '前置任务未完成',
      assigneeName: userName(t.assignee_id as string | null, names),
    });
    if (risks.length >= 12) break;
  }

  const events = foldActivities(activities, names).reverse();
  const highlights = events.filter((e) => e.to === '已完成' || e.action.includes('结项')).slice(0, 8);
  const recordRows = db.prepare(`SELECT pr.project_id, p.name, pr.version, pr.payload_json, pr.generated_at
    FROM project_records pr JOIN projects p ON p.id=pr.project_id
    WHERE pr.generated_at>=? AND pr.generated_at<?${projectIds.length ? ` AND pr.project_id IN (${inSql})` : ''}
    ORDER BY pr.generated_at DESC`).all(...(projectIds.length ? [fromIso, toIso, ...projectIds] : [fromIso, toIso])) as {
      project_id: string; name: string; version: number; payload_json: string; generated_at: string;
    }[];
  const recordVersions = recordRows.map((r) => {
    const eventNo = String(safeJson<{ index?: { eventNo?: string } }>(r.payload_json, {}).index?.eventNo ?? '');
    return { projectId: r.project_id, projectName: r.name, version: r.version, eventNo, generatedAt: r.generated_at };
  });
  const left = leftoverClosure(visible, vf);

  const payload: ReportPayload = {
    periodType: type, periodKey: win.key, from: win.from, to: addCalendarDays(win.toExclusive, -1),
    scope, generatedAt,
    overview: {
      total, done, open: total - done, overdue,
      created, completed,
      completionRate: total ? Math.round((done / total) * 100) : 0,
      prevCreated, prevCompleted,
      createdDelta: created - prevCreated,
      completedDelta: completed - prevCompleted,
      closedProjects, leftoverTotal: left.total, leftoverClosed: left.closed, leftoverClosureRate: left.rate,
    },
    byProject, byMember: memberList, risks, highlights, events: events.slice(0, 60), recordVersions,
  };
  cacheSet(cacheKey, payload);
  return payload;
}

export function saveReport(payload: ReportPayload, generatedBy: string): ReportRecord {
  const id = uid();
  const ts = payload.generatedAt;
  db.prepare(`INSERT INTO reports (id,period_type,period_key,scope,payload_json,generated_by,generated_at)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(period_type,period_key,scope) DO UPDATE SET
      payload_json=excluded.payload_json, generated_by=excluded.generated_by, generated_at=excluded.generated_at`)
    .run(id, payload.periodType, payload.periodKey, payload.scope, JSON.stringify(payload), generatedBy, ts);
  // 归档覆盖了同周期报告，使该周期所有用户/范围的缓存失效
  for (const key of reportCache.keys()) {
    if (key.startsWith(`${payload.periodType}|${payload.periodKey}|`)) reportCache.delete(key);
  }
  const row = db.prepare('SELECT * FROM reports WHERE period_type=? AND period_key=? AND scope=?')
    .get(payload.periodType, payload.periodKey, payload.scope) as Record<string, unknown>;
  return mapReport(row);
}

export function mapReport(r: Record<string, unknown>): ReportRecord {
  return {
    id: r.id as string, periodType: r.period_type as ReportPeriodType, periodKey: r.period_key as string,
    scope: r.scope as string, payload: safeJson<ReportPayload>(r.payload_json, {} as ReportPayload),
    generatedBy: r.generated_by as string, generatedAt: r.generated_at as string,
  };
}

/** 一次性预取 task_id → project_id，供报表列表批量裁剪（避免每行全表扫描） */
export function taskProjectMap(taskIds: string[], taskFilter?: TaskFilterInput): Map<string, string> {
  const vf = resolveTaskFilter(taskFilter);
  const map = new Map<string, string>();
  chunked([...new Set(taskIds.filter(Boolean))], (chunk) => {
    const ph = chunk.map(() => '?').join(',');
    const rows = db.prepare(`SELECT t.id, t.project_id FROM tasks t WHERE t.deleted_at IS NULL AND t.id IN (${ph})${vf.sql}`)
      .all(...chunk, ...vf.params) as { id: string; project_id: string | null }[];
    for (const r of rows) if (r.project_id) map.set(r.id, r.project_id);
  });
  return map;
}

/** 按项目可见性裁剪报告明细（概览总数与企微推送一致，项目/任务明细不越权） */
export function sanitizeReport(payload: ReportPayload, user: AuthUser, taskProject?: Map<string, string>): ReportPayload {
  if (user.role === 'admin') return payload;
  const visible = new Set(visibleProjectIds(user));
  const map = taskProject ?? taskProjectMap([
    ...(payload.risks ?? []).map((r) => r.taskId),
    ...(payload.highlights ?? []).map((e) => e.taskId),
    ...(payload.events ?? []).map((e) => e.taskId),
  ], visibleTaskWhere(user));
  const allowed = (id: string) => visible.has(map.get(id) ?? '');
  return {
    ...payload,
    byProject: (payload.byProject ?? []).filter((p) => visible.has(p.id)),
    recordVersions: (payload.recordVersions ?? []).filter((r) => visible.has(r.projectId)),
    risks: (payload.risks ?? []).filter((r) => allowed(r.taskId)),
    highlights: (payload.highlights ?? []).filter((e) => allowed(e.taskId)),
    events: (payload.events ?? []).filter((e) => allowed(e.taskId)),
    byMember: [], // 成员工作量涉及全系统人员，仅管理员可见
  };
}

export function countReports(periodType?: string): number {
  const q = periodType && ['day', 'week', 'month'].includes(periodType)
    ? db.prepare('SELECT COUNT(*) AS n FROM reports WHERE period_type=?').get(periodType)
    : db.prepare('SELECT COUNT(*) AS n FROM reports').get();
  return (q as { n: number }).n;
}

export function listReports(limit = 60, periodType?: string, offset = 0): ReportRecord[] {
  const q = periodType && ['day', 'week', 'month'].includes(periodType)
    ? db.prepare('SELECT * FROM reports WHERE period_type=? ORDER BY generated_at DESC LIMIT ? OFFSET ?').all(periodType, limit, offset)
    : db.prepare('SELECT * FROM reports ORDER BY generated_at DESC LIMIT ? OFFSET ?').all(limit, offset);
  return (q as Record<string, unknown>[]).map(mapReport);
}

/** 生成、归档并推送企微摘要（cron 与「立即生成」共用） */
export async function generateAndPushReport(type: ReportPeriodType, user: AuthUser, push = true, taskFilter?: TaskFilterInput) {
  const payload = buildReport(type, user, 'all', new Date(), taskFilter ?? visibleTaskWhere(user));
  const record = saveReport(payload, user.id);
  if (push) {
    const o = payload.overview;
    const delta = (n: number) => n > 0 ? `+${n}` : String(n);
    const text = `【任务${LABEL[type]}】${payload.from}${payload.from === payload.to ? '' : `~${payload.to}`}\n`
      + `新增 ${o.created}（环比 ${delta(o.createdDelta)}）· 完成 ${o.completed}（环比 ${delta(o.completedDelta)}）\n`
      + `当前未完成 ${o.open} / 逾期 ${o.overdue} / 完成率 ${o.completionRate}%`
      + (o.closedProjects ? `\n结项 ${o.closedProjects} 个项目，遗留闭环率 ${o.leftoverClosureRate}%` : '');
    await pushWecom(text, { title: `任务${LABEL[type]}`, url: reportDeepLink(type), msgType: 'markdown' });
  }
  return record;
}
