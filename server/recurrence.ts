import { Router, type Request, type Response } from 'express';
import { db } from './db.js';
import { actor as currentActor, type AuthUser } from './auth.js';
import { getConfig } from './config.js';
import { businessToday } from './env.js';
import { canViewTask, guardProjectTaskWrite, projectRow, visibleProjectWhere, visibleTaskWhere } from './visibility.js';
import { safeJson, listResult, selectRows } from './pagination.js';
import { validDate } from './validation.js';
import { normalizeSubtasks } from '@shared/subtasks';
import type { ApiResponse, RecurrenceRule, TaskRecurrence } from '@shared/types';

export const recurrenceRoutes = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T): ApiResponse<T> => ({ code: 0, data, message: 'ok' });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });

const RULES = new Set<RecurrenceRule>(['daily', 'weekly', 'monthly', 'weekdays', 'custom']);
const DAY_MS = 86400000;

interface RecurrenceRow {
  id: string;
  project_id: string;
  task_id: string | null;
  title: string;
  description: string | null;
  assignee_id: string | null;
  priority: string | null;
  tags: string;
  subtasks: string;
  task_set_id: string | null;
  rule: RecurrenceRule;
  interval: number;
  weekdays: string;
  month_day: number | null;
  start_date: string;
  end_date: string | null;
  next_run: string;
  last_run: string | null;
  enabled: number;
  created_by: string;
  created_at: string;
}

function activity(taskId: string, projectId: string, actorId: string, type: string, payload: object) {
  db.prepare('INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(uid(), taskId, projectId, actorId, type, JSON.stringify(payload), now());
}

function recurrenceDto(r: RecurrenceRow): TaskRecurrence {
  return {
    id: r.id, projectId: r.project_id, taskId: r.task_id, title: r.title,
    description: r.description, assigneeId: r.assignee_id, priority: r.priority,
    tags: safeJson<string[]>(r.tags, []), subtasks: safeJson<unknown[]>(r.subtasks, []),
    taskSetId: r.task_set_id, rule: r.rule, interval: r.interval,
    weekdays: safeJson<number[]>(r.weekdays, []), monthDay: r.month_day,
    startDate: r.start_date, endDate: r.end_date, nextRun: r.next_run, lastRun: r.last_run,
    enabled: !!r.enabled, createdBy: r.created_by, createdAt: r.created_at,
  };
}

function featureOn(req: Request, res: Response): boolean {
  if (!(getConfig().features?.recurrence ?? true)) {
    res.status(403).json(fail('周期任务功能已关闭', 403));
    return false;
  }
  return true;
}

// ---------- 纯字符串日期运算（业务时区只决定「今天」，日期本身按自然日推进） ----------
function toDate(value: string): Date {
  const [y, m, d] = value.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
function toISODate(d: Date): string { return d.toISOString().slice(0, 10); }
export function addDays(value: string, days: number): string {
  return toISODate(new Date(toDate(value).getTime() + days * DAY_MS));
}
function weekdayOf(value: string): number { return toDate(value).getUTCDay(); }
function weekIndexOf(value: string): number { return Math.floor(toDate(value).getTime() / (7 * DAY_MS)); }
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}
const pad = (n: number) => String(n).padStart(2, '0');

/** 由一次执行日推算下一次执行日；所有分支都有前进保证，绝不返回同一天 */
export function nextRecurrenceDate(row: RecurrenceRow, from: string): string {
  const interval = Math.max(1, Math.floor(Number(row.interval) || 1));
  const weekdays = [...new Set(safeJson<number[]>(row.weekdays, [])
    .filter((w) => Number.isInteger(w) && w >= 0 && w <= 6))].sort();
  let next: string;
  switch (row.rule) {
    case 'weekly': {
      if (!weekdays.length) { next = addDays(from, 7 * interval); break; }
      const base = weekIndexOf(row.start_date || from);
      next = addDays(from, 7);
      // interval 表示「每隔几周的指定星期几」；限步避免配置异常造成死循环
      const steps = Math.min(4000, 7 * interval + 7);
      for (let i = 0; i < steps; i++) {
        const candidate = addDays(from, i + 1);
        if (weekdays.includes(weekdayOf(candidate)) && (weekIndexOf(candidate) - base) % interval === 0) {
          next = candidate; break;
        }
      }
      break;
    }
    case 'weekdays': {
      // 工作日规则：跳过周六周日，interval 表示相隔几个工作日
      next = from;
      for (let left = interval; left > 0;) {
        next = addDays(next, 1);
        const wd = weekdayOf(next);
        if (wd >= 1 && wd <= 5) left--;
      }
      break;
    }
    case 'monthly': {
      const [y, m] = from.split('-').map(Number);
      const total = y * 12 + (m - 1) + interval;
      const year = Math.floor(total / 12);
      const month = total % 12 + 1;
      const day = Math.min(row.month_day ?? Number(row.start_date.slice(8, 10)), daysInMonth(year, month));
      next = `${year}-${pad(month)}-${pad(day)}`;
      break;
    }
    case 'custom': {
      next = addDays(from, interval);
      for (let i = 0; weekdays.length && i < 7 && !weekdays.includes(weekdayOf(next)); i++) {
        next = addDays(next, 1);
      }
      break;
    }
    default: next = addDays(from, interval);
  }
  return next > from ? next : addDays(from, 1);
}

/** 规则字段归一化与校验；返回错误文案或规范化后的字段集合 */
function normalizeRuleFields(raw: Record<string, unknown>, partial = false):
  { err: string } | { fields: Record<string, unknown> } {
  const fields: Record<string, unknown> = {};
  if ('rule' in raw || !partial) {
    const rule = raw.rule ?? 'daily';
    if (typeof rule !== 'string' || !RULES.has(rule as RecurrenceRule)) return { err: '周期规则无效' };
    fields.rule = rule;
  }
  if ('interval' in raw || !partial) {
    const interval = Number(raw.interval ?? 1);
    if (!Number.isInteger(interval) || interval < 1 || interval > 365) return { err: '周期间隔应为 1–365 的整数' };
    fields.interval = interval;
  }
  if ('weekdays' in raw || !partial) {
    const weekdays = raw.weekdays ?? [];
    if (!Array.isArray(weekdays) || weekdays.some((w) => !Number.isInteger(Number(w)) || Number(w) < 0 || Number(w) > 6)) {
      return { err: '星期取值应为 0–6 的数组' };
    }
    fields.weekdays = JSON.stringify([...new Set(weekdays.map(Number))]);
  }
  if ('monthDay' in raw) {
    const day = raw.monthDay;
    if (day !== null && day !== undefined && day !== '') {
      if (!Number.isInteger(Number(day)) || Number(day) < 1 || Number(day) > 31) return { err: '每月日期应为 1–31' };
      fields.month_day = Number(day);
    } else fields.month_day = null;
  }
  for (const [key, column] of [['startDate', 'start_date'], ['endDate', 'end_date'], ['nextRun', 'next_run']] as const) {
    if (!(key in raw)) continue;
    const value = raw[key];
    if (value === null || value === undefined || value === '') { fields[column] = null; continue; }
    if (typeof value !== 'string' || !validDate(value)) return { err: `${key} 日期格式应为 YYYY-MM-DD` };
    fields[column] = value;
  }
  if ('enabled' in raw) {
    if (typeof raw.enabled !== 'boolean') return { err: 'enabled 必须为布尔值' };
    fields.enabled = raw.enabled ? 1 : 0;
  }
  for (const [key, column] of [['title', 'title'], ['description', 'description'], ['assigneeId', 'assignee_id'],
    ['priority', 'priority'], ['taskSetId', 'task_set_id'], ['taskId', 'task_id']] as const) {
    if (!(key in raw)) continue;
    const value = raw[key];
    fields[column] = value === '' || value === undefined ? null : value;
  }
  if ('tags' in raw) {
    if (!Array.isArray(raw.tags)) return { err: '标签格式无效' };
    fields.tags = JSON.stringify(raw.tags.map(String));
  }
  if ('subtasks' in raw) fields.subtasks = JSON.stringify(normalizeSubtasks(raw.subtasks));
  return { fields };
}

function validateTextField(raw: Record<string, unknown>, partial: boolean): string | null {
  if ('title' in raw || !partial) {
    const title = raw.title;
    if (typeof title !== 'string' || !title.trim()) return '任务标题必填';
    if (title.trim().length > 200) return '任务标题不能超过 200 字';
  }
  if ('description' in raw && raw.description !== null && raw.description !== undefined) {
    if (typeof raw.description !== 'string' || raw.description.length > 10000) return '任务描述格式无效';
  }
  if ('priority' in raw && raw.priority !== null && raw.priority !== undefined
    && !['LOW', 'MEDIUM', 'HIGH', 'URGENT'].includes(String(raw.priority))) return '任务优先级无效';
  return null;
}

function rowOf(id: string): RecurrenceRow | undefined {
  return db.prepare('SELECT * FROM task_recurrences WHERE id=?').get(id) as RecurrenceRow | undefined;
}

/** 规则关联的任务必须存在、同项目且对操作者可见，避免借 task_id 探测敏感任务 */
function canUseRuleTask(user: AuthUser, taskId: string | null | undefined, projectId: string): boolean {
  if (!taskId) return true;
  const vt = visibleTaskWhere(user, 't');
  const task = db.prepare(`SELECT t.* FROM tasks t WHERE t.id=? AND t.deleted_at IS NULL${vt.sql}`)
    .get(taskId, ...vt.params) as Record<string, unknown> | undefined;
  const p = projectRow(projectId);
  return !!task && task.project_id === projectId && !!p && canViewTask(user, task, p);
}

// ---------- 规则 CRUD ----------
recurrenceRoutes.get('/recurrences', (req, res) => {
  if (!featureOn(req, res)) return;
  const { projectId } = req.query as { projectId?: string };
  const vis = visibleProjectWhere(req.authUser!, 'p');
  const vt = visibleTaskWhere(req.authUser!, 't');
  let sql = `SELECT r.* FROM task_recurrences r JOIN projects p ON p.id=r.project_id
    WHERE 1=1${vis.sql} AND (r.task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id=r.task_id${vt.sql}))`;
  const params: unknown[] = [...vis.params, ...vt.params];
  if (projectId) { sql += ' AND r.project_id=?'; params.push(projectId); }
  sql += ' ORDER BY r.created_at DESC, r.id';
  const { rows, total, paging } = selectRows<RecurrenceRow>(req, sql, params);
  res.json(ok(listResult(rows.map(recurrenceDto), total, paging)));
});

recurrenceRoutes.post('/recurrences', (req, res) => {
  if (!featureOn(req, res)) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const projectId = String(body.projectId ?? '');
  if (!guardProjectTaskWrite(req, res, projectId)) return;
  const textErr = validateTextField(body, false);
  if (textErr) return res.status(400).json(fail(textErr));
  const normalized = normalizeRuleFields(body);
  if ('err' in normalized) return res.status(400).json(fail(normalized.err));
  const f = normalized.fields;
  const startDate = (f.start_date as string | undefined) ?? businessToday();
  const endDate = (f.end_date as string | null | undefined) ?? null;
  if (endDate && endDate < startDate) return res.status(400).json(fail('结束日期不能早于开始日期'));
  const nextRun = (f.next_run as string | null | undefined) ?? startDate;
  if (endDate && nextRun > endDate) return res.status(400).json(fail('首次执行日期不能晚于结束日期'));
  const assigneeId = (f.assignee_id as string | null | undefined) ?? null;
  if (assigneeId && !db.prepare('SELECT 1 FROM users WHERE id=?').get(assigneeId)) {
    return res.status(400).json(fail('负责人不存在'));
  }
  const taskSetId = (f.task_set_id as string | null | undefined) ?? null;
  if (taskSetId && !db.prepare('SELECT 1 FROM task_sets WHERE id=? AND project_id=?').get(taskSetId, projectId)) {
    return res.status(400).json(fail('任务分组不存在或不属于该项目'));
  }
  if (!canUseRuleTask(req.authUser!, f.task_id as string | null | undefined, projectId)) {
    return res.status(400).json(fail('关联任务不存在或无权访问'));
  }
  const id = uid();
  db.prepare(`INSERT INTO task_recurrences
    (id,project_id,task_id,title,description,assignee_id,priority,tags,subtasks,task_set_id,
     rule,interval,weekdays,month_day,start_date,end_date,next_run,last_run,enabled,created_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, projectId, (f.task_id as string | null | undefined) ?? null, String(body.title).trim(),
    (body.description as string | null | undefined) ?? null, assigneeId, (f.priority as string | null | undefined) ?? null,
    (f.tags as string | undefined) ?? '[]', (f.subtasks as string | undefined) ?? '[]', taskSetId,
    (f.rule as string | undefined) ?? 'daily', (f.interval as number | undefined) ?? 1,
    (f.weekdays as string | undefined) ?? '[]', (f.month_day as number | null | undefined) ?? null,
    startDate, endDate, nextRun, null, (f.enabled as number | undefined) ?? 1, currentActor(req), now(),
  );
  activity('', projectId, currentActor(req), 'RECURRENCE_CREATED', { recurrenceId: id, title: String(body.title).trim(), rule: f.rule });
  res.json(ok(recurrenceDto(rowOf(id)!)));
});

recurrenceRoutes.patch('/recurrences/:id', (req, res) => {
  if (!featureOn(req, res)) return;
  const row = rowOf(req.params.id);
  if (!row || !canUseRuleTask(req.authUser!, row.task_id, row.project_id)) return res.status(404).json(fail('周期规则不存在', 404));
  if (!guardProjectTaskWrite(req, res, row.project_id)) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const textErr = validateTextField(body, true);
  if (textErr) return res.status(400).json(fail(textErr));
  const normalized = normalizeRuleFields(body, true);
  if ('err' in normalized) return res.status(400).json(fail(normalized.err));
  const f = { ...normalized.fields };
  if ('title' in f) f.title = String(f.title).trim();
  // 改开始日期时同步首次执行日，避免规则改到未来后仍按旧日期生成
  if ('start_date' in f && !('next_run' in f)) f.next_run = f.start_date;
  if ('assignee_id' in f && f.assignee_id && !db.prepare('SELECT 1 FROM users WHERE id=?').get(f.assignee_id)) {
    return res.status(400).json(fail('负责人不存在'));
  }
  if ('task_set_id' in f && f.task_set_id && !db.prepare('SELECT 1 FROM task_sets WHERE id=? AND project_id=?')
    .get(f.task_set_id, row.project_id)) {
    return res.status(400).json(fail('任务分组不存在或不属于该项目'));
  }
  if ('task_id' in f && !canUseRuleTask(req.authUser!, f.task_id as string | null | undefined, row.project_id)) {
    return res.status(400).json(fail('关联任务不存在或无权访问'));
  }
  const startDate = (f.start_date as string | undefined) ?? row.start_date;
  const endDate = 'end_date' in f ? (f.end_date as string | null) : row.end_date;
  const nextRun = (f.next_run as string | null | undefined) ?? row.next_run;
  if (endDate && endDate < startDate) return res.status(400).json(fail('结束日期不能早于开始日期'));
  if (endDate && nextRun && nextRun > endDate) return res.status(400).json(fail('首次执行日期不能晚于结束日期'));
  const columns = Object.keys(f).filter((c) => RECURRENCE_COLUMNS.has(c));
  if (!columns.length) return res.status(400).json(fail('无更新内容'));
  db.prepare(`UPDATE task_recurrences SET ${columns.map((c) => `${c}=?`).join(',')} WHERE id=?`)
    .run(...columns.map((c) => f[c]), row.id);
  activity('', row.project_id, currentActor(req), 'RECURRENCE_UPDATED', { recurrenceId: row.id, fields: columns });
  res.json(ok(recurrenceDto(rowOf(row.id)!)));
});

recurrenceRoutes.delete('/recurrences/:id', (req, res) => {
  if (!featureOn(req, res)) return;
  const row = rowOf(req.params.id);
  if (!row || !canUseRuleTask(req.authUser!, row.task_id, row.project_id)) return res.status(404).json(fail('周期规则不存在', 404));
  if (!guardProjectTaskWrite(req, res, row.project_id)) return;
  db.transaction(() => {
    db.prepare('DELETE FROM task_recurrences WHERE id=?').run(row.id);
    activity('', row.project_id, currentActor(req), 'RECURRENCE_DELETED', { recurrenceId: row.id, title: row.title });
  })();
  res.json(ok({ id: row.id }));
});

const RECURRENCE_COLUMNS = new Set([
  'task_id', 'title', 'description', 'assignee_id', 'priority', 'tags', 'subtasks', 'task_set_id',
  'rule', 'interval', 'weekdays', 'month_day', 'start_date', 'end_date', 'next_run', 'enabled',
]);

// ---------- 生成器（供 jobs.ts 的定时任务调用） ----------
/**
 * 扫描 enabled 且 next_run<=今天 的规则，按规则生成任务并推进游标。
 * 同规则同 next_run 只生成一次（含已进回收站的任务），全部落在一个事务内。
 * 返回本次实际生成的任务数。
 */
export function runRecurrences(): number {
  if (!(getConfig().features?.recurrence ?? true)) return 0;
  const today = businessToday();
  const due = db.prepare('SELECT * FROM task_recurrences WHERE enabled=1 AND next_run<=? ORDER BY next_run, created_at')
    .all(today) as RecurrenceRow[];
  let created = 0;
  for (const dueRow of due) {
    created += db.transaction(() => {
      const row = rowOf(dueRow.id);
      if (!row || !row.enabled || row.next_run > today) return 0;
      const runDate = row.next_run;
      const advance = db.prepare('UPDATE task_recurrences SET last_run=?, next_run=?, enabled=? WHERE id=?');
      if (row.end_date && runDate > row.end_date) {
        advance.run(row.last_run, row.next_run, 0, row.id);
        return 0;
      }
      const next = nextRecurrenceDate(row, runDate);
      const enabled = (!row.end_date || next <= row.end_date) ? 1 : 0;
      // 幂等：已生成过（含软删除）只推进游标，不重复建任务
      if (db.prepare('SELECT 1 FROM tasks WHERE recurrence_id=? AND due_date=? LIMIT 1').get(row.id, runDate)) {
        advance.run(runDate, next, enabled, row.id);
        return 0;
      }
      const project = projectRow(row.project_id);
      if (!project || project.status === 'CLOSED') {
        advance.run(row.last_run, row.next_run, 0, row.id);
        return 0;
      }
      const { next_seq } = db.prepare('UPDATE projects SET next_seq=next_seq+1 WHERE id=? RETURNING next_seq')
        .get(row.project_id) as { next_seq: number };
      const code = `${project.code_prefix}-${next_seq}`;
      const id = `t-${uid()}`;
      const ts = now();
      const maxOrder = (db.prepare('SELECT MAX(sort_order) AS m FROM tasks WHERE project_id=? AND deleted_at IS NULL')
        .get(row.project_id) as { m: number | null }).m ?? 0;
      db.prepare(`INSERT INTO tasks (id,code,project_id,task_set_id,title,description,status,assignee_id,due_date,
        sort_order,priority,priority_source,tags,subtasks,depends_on,created_by,created_at,updated_at,recurrence_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, code, row.project_id, row.task_set_id, row.title, row.description, 'TODO', row.assignee_id,
        runDate, maxOrder + 1, row.priority, 'manual',
        JSON.stringify(safeJson<string[]>(row.tags, [])), JSON.stringify(safeJson<unknown[]>(row.subtasks, [])),
        '[]', row.created_by, ts, ts, row.id,
      );
      activity(id, row.project_id, row.created_by, 'TASK_CREATED', {
        code, title: row.title, recurrenceId: row.id, runDate,
      });
      advance.run(runDate, next, enabled, row.id);
      return 1;
    })();
  }
  return created;
}
