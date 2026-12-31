/** 新建任务默认值：前后端共用的类型边界与解析逻辑 */
import { addCalendarDays } from './datePhrase';
import type { TaskCreateDefaults, TaskDefaultAssignee, TaskDefaultDueDate } from './types';

export const DEFAULT_TASK_CREATE_DEFAULTS: TaskCreateDefaults = { dueDate: 'today', assignee: 'me' };
export const TASK_DEFAULT_DUE_DATES: readonly TaskDefaultDueDate[] = ['today', 'tomorrow', 'none'];
export const TASK_DEFAULT_ASSIGNEES: readonly TaskDefaultAssignee[] = ['me', 'projectOwner', 'none'];

/** 按业务时区「今天」解析默认截止日期；'none' 或无效日期返回空串（未排期） */
export function resolveDefaultDueDate(mode: TaskDefaultDueDate, today: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) return '';
  if (mode === 'today') return today;
  if (mode === 'tomorrow') return addCalendarDays(today, 1);
  return '';
}

/** 解析项目任务默认负责人；'projectOwner' 取当前所选项目的 ownerId，无项目时回落空串 */
export function resolveDefaultAssignee(
  mode: TaskDefaultAssignee,
  opts: { meId?: string; projectOwnerId?: string | null },
): string {
  if (mode === 'me') return opts.meId ?? '';
  if (mode === 'projectOwner') return opts.projectOwnerId ?? '';
  return '';
}
