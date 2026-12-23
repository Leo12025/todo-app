import { db } from './db.js';

/** 项目编号前缀：2–12 位、字母开头，仅含字母/数字/下划线/连字符 */
export const PROJECT_PREFIX_RE = /^[A-Za-z][A-Za-z0-9_-]{1,11}$/;

export function normalizeProjectPrefix(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

export function validateProjectPrefix(raw: unknown): string | null {
  const prefix = normalizeProjectPrefix(raw);
  if (!prefix) return '编号前缀不能为空';
  if (!PROJECT_PREFIX_RE.test(prefix)) return '编号前缀须为 2–12 位、字母开头，仅含字母、数字、下划线或连字符';
  return null;
}

export function isPrefixTaken(prefix: string, excludeId?: string): boolean {
  return !!db.prepare('SELECT 1 FROM projects WHERE UPPER(code_prefix)=? AND id<>?').get(prefix, excludeId ?? '');
}

function deriveBase(name: string): string {
  const ascii = name.match(/[A-Za-z0-9]+/g) ?? [];
  if (ascii.length) {
    const joined = ascii.join('').toUpperCase();
    const initials = ascii.map((s) => s[0]).join('').toUpperCase();
    const c = joined.length >= 2 && joined.length <= 12 ? joined : initials;
    return (c.match(/^[A-Z]/) ? c : `P${c}`).slice(0, 12);
  }
  // 纯中文名称：基于名称生成确定性 3 位字母短码，重复打开建议保持一致
  let h = 2166136261;
  for (const ch of name.trim()) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 16777619);
  }
  let n = Math.abs(h);
  let code = '';
  for (let i = 0; i < 3; i++) { code += String.fromCharCode(65 + (n % 26)); n = Math.floor(n / 26); }
  return code;
}

/** 根据项目名称推荐可用前缀：优先名称派生短码 + 数字后缀，再补通用候选，重名自动跳过 */
export function suggestProjectPrefixes(name: string, excludeId?: string, limit = 4): string[] {
  const base = deriveBase((name ?? '').trim());
  const candidates: string[] = [base];
  for (let i = 1; i <= 20 && candidates.length < limit; i++) {
    const suffix = String(i);
    candidates.push(`${base.slice(0, 11 - suffix.length)}${suffix}`);
  }
  for (const c of ['PRJ', 'PROJ', 'TASK', 'WORK']) {
    if (candidates.length >= limit + 4) break;
    candidates.push(c);
  }
  const out: string[] = [];
  for (const c of candidates) {
    if (!PROJECT_PREFIX_RE.test(c) || isPrefixTaken(c, excludeId) || out.includes(c)) continue;
    out.push(c);
    if (out.length >= limit) break;
  }
  return out;
}
