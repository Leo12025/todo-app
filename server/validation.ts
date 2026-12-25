import { db } from './db.js';
import { validateSubtasksFormat } from '@shared/subtasks';
import type { AppConfig, Priority, TaskStatus } from '@shared/types';

const PRIORITIES = new Set<string>(['LOW', 'MEDIUM', 'HIGH', 'URGENT']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_STATUSES = new Set<string>(['TODO', 'IN_PROGRESS', 'DONE']);

export function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function userExists(id: unknown): id is string {
  return typeof id === 'string' && !!id && !!db.prepare('SELECT 1 FROM users WHERE id=?').get(id);
}

export type TaskPatch = Record<string, unknown>;

/** 统一任务字段校验，供单条创建/编辑、批量操作、模板建任务复用；返回错误文案或 null */
export function validateTaskFields(
  patch: TaskPatch,
  config: AppConfig,
  opts: { partial?: boolean } = {},
): string | null {
  const statusKeys = new Set<string>(config.task?.statuses?.length
    ? config.task.statuses.map((s) => s.key)
    : [...DEFAULT_STATUSES]);

  if ('title' in patch) {
    if (typeof patch.title !== 'string' || !patch.title.trim()) return '任务标题不能为空';
    if (patch.title.trim().length > 200) return '任务标题不能超过 200 字';
  } else if (!opts.partial) return '任务标题必填';

  if ('description' in patch && patch.description !== null && patch.description !== undefined) {
    if (typeof patch.description !== 'string') return '任务描述格式无效';
    if (patch.description.length > 10000) return '任务描述不能超过 10000 字';
  }
  if ('status' in patch) {
    if (typeof patch.status !== 'string' || !statusKeys.has(patch.status)) return '任务状态无效';
  }
  if ('priority' in patch && patch.priority !== null && patch.priority !== undefined) {
    if (typeof patch.priority !== 'string' || !PRIORITIES.has(patch.priority)) return '任务优先级无效';
  }
  if ('dueDate' in patch && patch.dueDate !== null && patch.dueDate !== undefined && patch.dueDate !== '') {
    if (!validDate(patch.dueDate)) return '截止日期格式应为 YYYY-MM-DD';
  }
  if ('assigneeId' in patch && patch.assigneeId !== null && patch.assigneeId !== undefined && patch.assigneeId !== '') {
    if (!userExists(patch.assigneeId)) return '负责人不存在';
  }
  if ('tags' in patch && patch.tags !== undefined && !Array.isArray(patch.tags)) return '标签格式无效';
  if ('subtasks' in patch && patch.subtasks !== undefined) {
    const subtaskErr = validateSubtasksFormat(patch.subtasks);
    if (subtaskErr) return subtaskErr;
  }
  if ('dependsOn' in patch && patch.dependsOn !== undefined && !Array.isArray(patch.dependsOn)) return '前置任务格式无效';
  return null;
}

export function normalizeTaskStatus(value: unknown): TaskStatus {
  return String(value ?? 'TODO') as TaskStatus;
}

export function normalizePriority(value: unknown): Priority | null {
  return typeof value === 'string' && PRIORITIES.has(value) ? value as Priority : null;
}
