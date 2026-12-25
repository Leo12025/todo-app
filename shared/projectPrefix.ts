/** 项目编号前缀规则（前后端共用）：2–12 位、字母开头，仅含字母/数字/下划线/连字符 */
export const PROJECT_PREFIX_RE = /^[A-Za-z][A-Za-z0-9_-]{1,11}$/;
export const PROJECT_PREFIX_ERROR = '编号前缀须为 2–12 位、字母开头，仅含字母、数字、下划线或连字符';

export function normalizeProjectPrefix(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

export function validateProjectPrefixFormat(raw: unknown): string | null {
  const prefix = normalizeProjectPrefix(raw);
  if (!prefix) return '编号前缀不能为空';
  return PROJECT_PREFIX_RE.test(prefix) ? null : PROJECT_PREFIX_ERROR;
}
