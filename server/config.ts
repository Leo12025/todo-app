import { db, DEFAULT_AI_CONFIG } from './db.js';
import type { AppConfig } from '@shared/types';

let cache: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (!cache) {
    const row = db.prepare('SELECT data FROM app_config WHERE id=?').get('default') as { data: string };
    const parsed = JSON.parse(row.data) as AppConfig;
    // 兼容升级前已存在的配置：补齐 AI 默认配置，不改动用户原有字段
    cache = { ...parsed, ai: { ...DEFAULT_AI_CONFIG, ...(parsed.ai ?? {}) } };
  }
  return structuredClone(cache);
}

export function saveConfig(next: AppConfig) {
  db.prepare('UPDATE app_config SET data=?, updated_at=?, updated_by=? WHERE id=?')
    .run(JSON.stringify(next), next.updatedAt, next.updatedBy, 'default');
  cache = structuredClone(next);
}

const TOP_KEYS = new Set(['brand', 'task', 'notification', 'ai']);
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

// 深合并：只接受已知顶层字段，嵌套对象逐层合并，数组整体替换
export function mergeConfig(current: AppConfig, patch: unknown): AppConfig {
  const next = structuredClone(current);
  if (!isPlainObject(patch)) return next;
  const target = next as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (!TOP_KEYS.has(key) || value === undefined || !isPlainObject(value)) continue;
    target[key] = isPlainObject(target[key])
      ? mergeDeep(target[key] as Record<string, unknown>, value)
      : structuredClone(value);
  }
  return next;
}

function mergeDeep(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = mergeDeep(out[k] as Record<string, unknown>, v);
    else out[k] = v;
  }
  return out;
}

// 关键字段校验，返回错误文案；Secret 为 '******' 时由调用方保留原值
export function validateConfig(c: AppConfig): string | null {
  if (!c.brand?.name?.trim()) return '品牌名称不能为空';
  if (!/^#[0-9A-Fa-f]{6}$/.test(c.brand.primaryColor ?? '')) return '主题色格式应为 #RRGGBB';
  if (c.brand.fontFamily && c.brand.fontFamily !== 'MiSans') return '字体固定为 MiSans';
  if (!Array.isArray(c.task?.statuses) || !c.task.statuses.length) return '状态定义不能为空';
  for (const s of c.task.statuses) {
    if (!s.key || !s.label || !/^#[0-9A-Fa-f]{6}$/.test(s.color ?? '')) return '状态定义不完整';
  }
  const days = c.notification?.remindBeforeDays;
  if (typeof days !== 'number' || days < 0 || days > 30) return '提前提醒天数应为 0–30';
  const ai = c.ai;
  if (ai) {
    if (ai.provider !== 'none' && ai.provider !== 'openai-compatible') return 'AI 提供方不受支持';
    if (ai.endpoint && !/^https?:\/\//i.test(ai.endpoint)) return 'AI 接口地址需以 http(s):// 开头';
    if (typeof ai.timeoutMs !== 'number' || ai.timeoutMs < 1000 || ai.timeoutMs > 120000) return 'AI 超时时间应为 1000–120000 毫秒';
    if (typeof ai.maxTokens !== 'number' || ai.maxTokens < 100 || ai.maxTokens > 8000) return 'AI 最大 token 应为 100–8000';
    if (typeof ai.temperature !== 'number' || ai.temperature < 0 || ai.temperature > 2) return 'AI 温度应为 0–2';
  }
  if (c.notification?.wecomSecret === '******') return null; // 掩码：调用方保留原值
  return null;
}
