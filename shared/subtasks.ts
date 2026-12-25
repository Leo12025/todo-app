import type { AutoRule, Subtask } from './types';

/** 子任务数量与标题上限（前后端共用） */
export const MAX_SUBTASKS = 50;
export const MAX_SUBTASK_TITLE = 200;
export const SUBTASK_ID_MAX = 64;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** 生成前端/服务端一致的子任务 ID */
export function makeSubtaskId(): string {
  return `sub-${globalThis.crypto.randomUUID().slice(0, 8)}`;
}

/** 校验子任务数组格式，返回错误文案或 null（供字段统一校验使用） */
export function validateSubtasksFormat(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return '子任务格式无效';
  if (raw.length > MAX_SUBTASKS) return `子任务最多 ${MAX_SUBTASKS} 条`;
  for (const item of raw) {
    if (!isObject(item)) return '子任务格式无效';
    if (typeof item.title !== 'string' || !item.title.trim()) return '子任务标题不能为空';
    if (item.title.trim().length > MAX_SUBTASK_TITLE) return `子任务标题不能超过 ${MAX_SUBTASK_TITLE} 字`;
    if (item.id !== undefined && (typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(item.id))) {
      return '子任务标识无效';
    }
    if (item.done !== undefined && typeof item.done !== 'boolean') return '子任务完成状态无效';
  }
  return null;
}

/** 归一化子任务：补齐 ID、裁剪空白、去重 ID，非法输入直接抛错 */
export function normalizeSubtasks(raw: unknown): Subtask[] {
  const err = validateSubtasksFormat(raw);
  if (err) throw new Error(err);
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.map((item) => {
    const r = item as Record<string, unknown>;
    let id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : makeSubtaskId();
    while (seen.has(id)) id = makeSubtaskId();
    seen.add(id);
    return { id, title: (r.title as string).trim(), done: r.done === true };
  });
}

export function subtaskStats(list: Subtask[] = []): { total: number; done: number; percent: number } {
  const total = list.length;
  const done = list.filter((s) => s.done).length;
  return { total, done, percent: total ? Math.round((done / total) * 100) : 0 };
}

/** 比较两个子任务列表的内容是否一致（忽略数组顺序之外的差异） */
export function sameSubtasks(a: Subtask[] = [], b: Subtask[] = []): boolean {
  if (a.length !== b.length) return false;
  const byId = new Map(a.map((s) => [s.id, s]));
  return b.every((s) => {
    const prev = byId.get(s.id);
    return prev && prev.title === s.title && prev.done === s.done;
  });
}

/** 解析规则 value 中的候选子任务标题（支持逗号、顿号、换行分隔） */
export function parseRuleTitles(value: string): string[] {
  return [...new Set(value.split(/[、,，\n]+/).map((s) => s.trim()).filter(Boolean))].slice(0, MAX_SUBTASKS);
}

/** 按「子任务自动建议规则」从标题与描述生成草稿，跳过已存在的同标题项 */
export function suggestSubtasksFromRules(
  input: { title: string; description?: string },
  rules: AutoRule[] = [],
  existing: Subtask[] = [],
): Subtask[] {
  const text = `${input.title ?? ''} ${input.description ?? ''}`;
  const existingTitles = new Set(existing.map((s) => s.title.trim().toLowerCase()));
  const out: Subtask[] = [];
  for (const rule of rules) {
    if (rule.field !== 'subtasks' || rule.enabled === false || !rule.keyword?.length) continue;
    if (!rule.keyword.some((k) => k && text.includes(k))) continue;
    for (const title of parseRuleTitles(String(rule.value ?? ''))) {
      if (existingTitles.has(title.toLowerCase())) continue;
      existingTitles.add(title.toLowerCase());
      out.push({ id: makeSubtaskId(), title, done: false });
      if (out.length >= MAX_SUBTASKS - existing.length) return out;
    }
  }
  return out;
}
