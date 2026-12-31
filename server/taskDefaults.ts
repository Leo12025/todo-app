import { db } from './db.js';
import {
  DEFAULT_TASK_CREATE_DEFAULTS, TASK_DEFAULT_ASSIGNEES, TASK_DEFAULT_DUE_DATES,
} from '@shared/taskDefaults';
import type { TaskCreateDefaults } from '@shared/types';

const DUE_SET = new Set<string>(TASK_DEFAULT_DUE_DATES);
const ASSIGNEE_SET = new Set<string>(TASK_DEFAULT_ASSIGNEES);

/** 容错归一化：非法枚举回退内置默认，兼容历史或手工写入的数据 */
export function normalizeTaskCreateDefaults(raw: unknown): TaskCreateDefaults {
  const out = { ...DEFAULT_TASK_CREATE_DEFAULTS };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.dueDate === 'string' && DUE_SET.has(obj.dueDate)) {
    out.dueDate = obj.dueDate as TaskCreateDefaults['dueDate'];
  }
  if (typeof obj.assignee === 'string' && ASSIGNEE_SET.has(obj.assignee)) {
    out.assignee = obj.assignee as TaskCreateDefaults['assignee'];
  }
  return out;
}

/** 严格校验 PATCH 请求，返回明确错误文案 */
export function validateTaskCreateDefaultsPatch(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '默认值格式无效';
  const obj = raw as Record<string, unknown>;
  if ('dueDate' in obj && (typeof obj.dueDate !== 'string' || !DUE_SET.has(obj.dueDate))) {
    return '默认截止日期仅支持 today / tomorrow / none';
  }
  if ('assignee' in obj && (typeof obj.assignee !== 'string' || !ASSIGNEE_SET.has(obj.assignee))) {
    return '默认负责人仅支持 me / projectOwner / none';
  }
  return null;
}

export function resolveTaskCreateDefaults(userId: string): TaskCreateDefaults {
  const row = db.prepare('SELECT due_date, assignee FROM user_task_create_defaults WHERE user_id=?').get(userId) as
    | { due_date: string; assignee: string } | undefined;
  return row ? normalizeTaskCreateDefaults({ dueDate: row.due_date, assignee: row.assignee }) : { ...DEFAULT_TASK_CREATE_DEFAULTS };
}

export function saveTaskCreateDefaults(userId: string, patch: Record<string, unknown>): TaskCreateDefaults {
  const next = normalizeTaskCreateDefaults({ ...resolveTaskCreateDefaults(userId), ...patch });
  db.prepare(`INSERT INTO user_task_create_defaults (user_id,due_date,assignee,updated_at) VALUES (?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET due_date=excluded.due_date, assignee=excluded.assignee, updated_at=excluded.updated_at`)
    .run(userId, next.dueDate, next.assignee, new Date().toISOString());
  return next;
}
