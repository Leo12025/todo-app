import { db, DEFAULT_AI_CONFIG } from './db.js';
import { WECOM_MESSAGE_TYPES, type AppConfig, type HomeLayout, type HomeMetric, type HomeModule, type SystemFeatures } from '@shared/types';
import { activeStatusKeys, doneStatusKeys, normalizeStatusConfigs, STATUS_KINDS } from '@shared/status';

let cache: AppConfig | null = null;
let activeStatusSet = new Set(activeStatusKeys());
let doneStatusSet = new Set(doneStatusKeys());

/** 供 SQL 使用的状态语义判定，随配置实时刷新，避免把「非活跃状态」硬编码成 DONE */
function refreshStatusSets(statuses: ReturnType<typeof normalizeStatusConfigs>) {
  activeStatusSet = new Set(activeStatusKeys(statuses));
  doneStatusSet = new Set(doneStatusKeys(statuses));
}
db.function('status_is_active', { deterministic: false }, (status: unknown) => activeStatusSet.has(String(status)) ? 1 : 0);
db.function('status_is_done', { deterministic: false }, (status: unknown) => doneStatusSet.has(String(status)) ? 1 : 0);

export function getConfig(): AppConfig {
  if (!cache) {
    const row = db.prepare('SELECT data FROM app_config WHERE id=?').get('default') as { data: string };
    const parsed = JSON.parse(row.data) as AppConfig;
    // 兼容升级前已存在的配置：补齐 AI 默认配置，不改动用户原有字段
    cache = {
      ...parsed,
      task: {
        ...parsed.task,
        statuses: normalizeStatusConfigs(parsed.task?.statuses),
        subtasks: {
          enabled: parsed.task?.subtasks?.enabled ?? true,
          autoSuggest: parsed.task?.subtasks?.autoSuggest ?? false,
          rules: parsed.task?.subtasks?.rules ?? [],
        },
      },
      ai: { ...DEFAULT_AI_CONFIG, ...(parsed.ai ?? {}) },
      home: normalizeHomeLayout(parsed.home),
      features: normalizeFeatures(parsed.features),
      notification: {
        ...parsed.notification,
        wecomWorkbenchEnabled: parsed.notification?.wecomWorkbenchEnabled ?? false,
        wecomWorkbenchItems: parsed.notification?.wecomWorkbenchItems ?? DEFAULT_WORKBENCH_ITEMS.map((x) => ({ ...x })),
        wecomMessageType: WECOM_MESSAGE_TYPES.includes(parsed.notification?.wecomMessageType as never)
          ? parsed.notification!.wecomMessageType : 'text',
        wecomAutoLogin: parsed.notification?.wecomAutoLogin ?? true,
        wecomCardEnabled: parsed.notification?.wecomCardEnabled ?? true,
        wecomCardAutoPush: parsed.notification?.wecomCardAutoPush ?? false,
        dueTodayRemindTime: isValidClock(parsed.notification?.dueTodayRemindTime)
          ? parsed.notification!.dueTodayRemindTime : '09:00',
        reportDailyEnabled: parsed.notification?.reportDailyEnabled ?? true,
        reportWeeklyEnabled: parsed.notification?.reportWeeklyEnabled ?? false,
        reportMonthlyEnabled: parsed.notification?.reportMonthlyEnabled ?? false,
      },
    };
    refreshStatusSets(cache.task.statuses);
  }
  return structuredClone(cache);
}

export function saveConfig(next: AppConfig) {
  db.prepare('UPDATE app_config SET data=?, updated_at=?, updated_by=? WHERE id=?')
    .run(JSON.stringify(next), next.updatedAt, next.updatedBy, 'default');
  cache = structuredClone(next);
  refreshStatusSets(cache.task.statuses);
}

const TOP_KEYS = new Set(['brand', 'task', 'notification', 'ai', 'home', 'features']);

/** 系统能力默认值：读取历史配置时容错补齐，避免升级后开关丢失 */
export const DEFAULT_SYSTEM_FEATURES: SystemFeatures = {
  realtime: true,
  trashRetentionDays: 30,
  pageSize: 100,
  recurrence: true,
  dataTransfer: true,
  writeRateLimit: 120,
};
export function normalizeFeatures(raw: unknown): SystemFeatures {
  const out = { ...DEFAULT_SYSTEM_FEATURES };
  if (!isPlainObject(raw)) return out;
  const int = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : fallback;
  if (typeof raw.realtime === 'boolean') out.realtime = raw.realtime;
  if (typeof raw.recurrence === 'boolean') out.recurrence = raw.recurrence;
  if (typeof raw.dataTransfer === 'boolean') out.dataTransfer = raw.dataTransfer;
  out.trashRetentionDays = int(raw.trashRetentionDays, 0, 3650, out.trashRetentionDays);
  out.pageSize = int(raw.pageSize, 20, 500, out.pageSize);
  out.writeRateLimit = int(raw.writeRateLimit, 10, 2000, out.writeRateLimit);
  return out;
}

export const WORKBENCH_METRICS = ['mine', 'overdue', 'dueSoon', 'doneToday', 'unread'] as const;
export const DEFAULT_WORKBENCH_ITEMS = [
  { key: '我的待办', metric: 'mine' },
  { key: '已逾期', metric: 'overdue' },
  { key: '3 天内到期', metric: 'dueSoon' },
  { key: '今日完成', metric: 'doneToday' },
] as const;

export const HOME_MODULES: readonly HomeModule[] = ['metrics', 'attention', 'schedule', 'notes', 'notices', 'projectLoad', 'recent'];
export const HOME_METRICS: readonly HomeMetric[] = ['mine', 'overdue', 'dueSoon', 'doneToday', 'unread', 'completionRate'];
export const DEFAULT_HOME_LAYOUT: HomeLayout = {
  modules: ['metrics', 'attention', 'notices', 'projectLoad', 'recent'], // schedule 由用户按需启用
  metrics: ['mine', 'overdue', 'dueSoon', 'doneToday'],
  attentionLimit: 8,
  noticeLimit: 5,
  recentLimit: 6,
  dueSoonDays: 3,
  showActions: true,
};

const HOME_RANGES = {
  attentionLimit: [3, 20], noticeLimit: [3, 10], recentLimit: [3, 10], dueSoonDays: [1, 7],
} as const;

/** 容错归一化：剔除非法键、去重、数值越界回退默认，用于读取与兼容历史配置 */
export function normalizeHomeLayout(raw: unknown): HomeLayout {
  const out: HomeLayout = { ...DEFAULT_HOME_LAYOUT, modules: [...DEFAULT_HOME_LAYOUT.modules], metrics: [...DEFAULT_HOME_LAYOUT.metrics] };
  if (!isPlainObject(raw)) return out;
  if (Array.isArray(raw.modules)) {
    const valid = [...new Set(raw.modules.filter((m): m is HomeModule => HOME_MODULES.includes(m as HomeModule)))];
    if (valid.length) out.modules = valid;
  }
  if (Array.isArray(raw.metrics)) {
    const valid = [...new Set(raw.metrics.filter((m): m is HomeMetric => HOME_METRICS.includes(m as HomeMetric)))];
    if (valid.length) out.metrics = valid;
  }
  for (const key of Object.keys(HOME_RANGES) as (keyof typeof HOME_RANGES)[]) {
    const v = raw[key];
    const [min, max] = HOME_RANGES[key];
    if (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max) out[key] = v;
  }
  if (typeof raw.showActions === 'boolean') out.showActions = raw.showActions;
  return out;
}

/** 严格校验：用于 PATCH 保存时给出明确错误提示 */
export function validateHomeLayout(raw: unknown): string | null {
  if (!isPlainObject(raw)) return '工作台布局格式无效';
  for (const [key, allow] of [['modules', HOME_MODULES], ['metrics', HOME_METRICS]] as const) {
    if (key in raw) {
      if (!Array.isArray(raw[key]) || !(raw[key] as unknown[]).length) return `${key} 不能为空`;
      if ((raw[key] as unknown[]).some((v) => !allow.includes(v as never))) return `${key} 包含不支持的标识`;
    }
  }
  for (const key of Object.keys(HOME_RANGES) as (keyof typeof HOME_RANGES)[]) {
    if (key in raw) {
      const v = raw[key];
      const [min, max] = HOME_RANGES[key];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return `${key} 应为 ${min}–${max} 的整数`;
    }
  }
  if ('showActions' in raw && typeof raw.showActions !== 'boolean') return 'showActions 应为布尔值';
  return null;
}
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

const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function mergeDeep(base: Record<string, unknown>, patch: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > 5) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || BLOCKED_KEYS.has(k)) continue;
    if (Array.isArray(v)) out[k] = v.slice(0, 200);
    else if (isPlainObject(v) && isPlainObject(out[k])) out[k] = mergeDeep(out[k] as Record<string, unknown>, v, depth + 1);
    else out[k] = v;
  }
  return out;
}

/** 脱敏所有凭据字段，用于配置读取/保存/导入导出响应 */
export function maskSecrets(c: AppConfig): AppConfig {
  const safe = structuredClone(c);
  if (safe.notification.wecomSecret) safe.notification.wecomSecret = '******';
  if (safe.notification.wecomCallbackToken) safe.notification.wecomCallbackToken = '******';
  if (safe.notification.wecomCallbackAesKey) safe.notification.wecomCallbackAesKey = '******';
  if (safe.notification.groupRobotWebhook) safe.notification.groupRobotWebhook = '******';
  return safe;
}

/** 按角色投影配置：普通成员不接触企微凭据与群机器人地址 */
export function publicConfigFor(c: AppConfig, isAdmin: boolean): AppConfig {
  const safe = structuredClone(c);
  if (isAdmin) return maskSecrets(safe);
  safe.notification = {
    ...safe.notification,
    wecomCorpId: '', wecomAgentId: '', wecomSecret: '',
    wecomCallbackToken: '', wecomCallbackAesKey: '', groupRobotWebhook: '',
  };
  return safe;
}

// 关键字段校验，返回错误文案；Secret / Webhook 为 '******' 时由调用方保留原值
export function validateConfig(c: AppConfig): string | null {
  if (!c.brand?.name?.trim()) return '品牌名称不能为空';
  if (!/^#[0-9A-Fa-f]{6}$/.test(c.brand.primaryColor ?? '')) return '主题色格式应为 #RRGGBB';
  if (c.brand.fontFamily && c.brand.fontFamily !== 'MiSans') return '字体固定为 MiSans';
  if (!Array.isArray(c.task?.statuses) || !c.task.statuses.length || c.task.statuses.length > 20) return '状态定义不能为空（最多 20 个）';
  const keys = new Set<string>();
  for (const s of c.task.statuses) {
    if (!s.key || !s.label || !/^#[0-9A-Fa-f]{6}$/.test(s.color ?? '')) return '状态定义不完整';
    if (s.kind !== undefined && !STATUS_KINDS.includes(s.kind)) return '状态语义分类无效';
    if (keys.has(s.key)) return '状态标识不能重复';
    keys.add(s.key);
  }
  const kinds = normalizeStatusConfigs(c.task.statuses);
  if (!activeStatusKeys(kinds).length || !doneStatusKeys(kinds).length) return '状态定义需包含活跃状态与已完成状态';
  for (const group of [c.task.priority, c.task.tags, c.task.subtasks]) {
    if (!group || !Array.isArray(group.rules)) return '自动规则配置无效';
    for (const r of group.rules) {
      if (!Array.isArray(r.keyword) || r.keyword.length > 20 || r.keyword.some((k) => typeof k !== 'string')) {
        return '自动规则关键词应为字符串数组（最多 20 项）';
      }
    }
  }
  if (typeof c.task.subtasks?.enabled !== 'boolean' || typeof c.task.subtasks?.autoSuggest !== 'boolean') {
    return '子任务配置无效';
  }
  for (const r of c.task.subtasks.rules) {
    if (r.field !== 'subtasks') return '子任务规则字段无效';
    if (typeof r.value !== 'string' || r.value.length > 2000) return '子任务建议内容应为不超过 2000 字的文本';
  }
  const days = c.notification?.remindBeforeDays;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > 30) return '提前提醒天数应为 0–30 的整数';
  if (c.notification?.dueTodayRemindTime !== undefined && !isValidClock(c.notification.dueTodayRemindTime)) {
    return '今日到期提醒时点应为 HH:mm 格式（00:00–23:59）';
  }
  if (c.notification?.events && typeof c.notification.events !== 'object') return '通知事件配置无效';
  const token = c.notification?.wecomCallbackToken;
  if (token && token !== '******' && (token.length < 3 || token.length > 32 || !/^[\x21-\x7e]+$/.test(token))) {
    return '企微回调 Token 应为 3–32 位可见 ASCII 字符';
  }
  const aesKey = c.notification?.wecomCallbackAesKey;
  if (aesKey && aesKey !== '******' && !isValidAesKey(aesKey)) {
    return '企微回调 EncodingAESKey 应为 43 位 Base64 字符（解码后 32 字节）';
  }
  const wbItems = c.notification?.wecomWorkbenchItems;
  if (wbItems !== undefined) {
    if (!Array.isArray(wbItems) || wbItems.length > 4) return '企微工作台关键数据最多配置 4 项';
    const metrics = new Set<string>();
    for (const item of wbItems) {
      if (!item || typeof item.key !== 'string' || !item.key.trim() || item.key.length > 64) return '企微工作台指标名称须为 1–64 个字符';
      if (!WORKBENCH_METRICS.includes(item.metric as never)) return '企微工作台指标类型无效';
      if (metrics.has(item.metric)) return '企微工作台指标类型不能重复';
      metrics.add(item.metric);
    }
  }
  const msgType = c.notification?.wecomMessageType;
  if (msgType !== undefined && !WECOM_MESSAGE_TYPES.includes(msgType as never)) {
    return '企微消息推送类型无效';
  }
  if (c.notification?.wecomAutoLogin !== undefined && typeof c.notification.wecomAutoLogin !== 'boolean') {
    return '企微内自动登录开关应为布尔值';
  }
  if (c.notification?.wecomCardEnabled !== undefined && typeof c.notification.wecomCardEnabled !== 'boolean') {
    return '企微卡片回调开关应为布尔值';
  }
  if (c.notification?.wecomCardAutoPush !== undefined && typeof c.notification.wecomCardAutoPush !== 'boolean') {
    return '企微卡片自动推送开关应为布尔值';
  }
  for (const key of ['reportDailyEnabled', 'reportWeeklyEnabled', 'reportMonthlyEnabled'] as const) {
    if (c.notification?.[key] !== undefined && typeof c.notification[key] !== 'boolean') return '报告订阅开关应为布尔值';
  }
  const webhook = c.notification?.groupRobotWebhook;
  if (webhook && webhook !== '******' && !isWeComWebhook(webhook)) {
    return '企微群机器人地址须为 https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...';
  }
  if (c.home) {
    const homeErr = validateHomeLayout(c.home);
    if (homeErr) return `工作台布局：${homeErr}`;
  }
  if (c.features) {
    const f = c.features;
    for (const key of ['realtime', 'recurrence', 'dataTransfer'] as const) {
      if (f[key] !== undefined && typeof f[key] !== 'boolean') return `系统能力 ${key} 应为布尔值`;
    }
    for (const [key, min, max] of [['trashRetentionDays', 0, 3650], ['pageSize', 20, 500], ['writeRateLimit', 10, 2000]] as const) {
      const v = f[key];
      if (v !== undefined && (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)) {
        return `系统能力 ${key} 应为 ${min}–${max} 的整数`;
      }
    }
  }
  const ai = c.ai;
  if (ai) {
    if (ai.provider !== 'none' && ai.provider !== 'openai-compatible') return 'AI 提供方不受支持';
    if (ai.endpoint && !isAllowedAiEndpoint(ai.endpoint)) return 'AI 接口地址须为 HTTPS，或本机/内网 HTTP（自定义域名可在 AI_ALLOWED_HTTP_HOSTS 中放行）';
    if (typeof ai.timeoutMs !== 'number' || ai.timeoutMs < 1000 || ai.timeoutMs > 120000) return 'AI 超时时间应为 1000–120000 毫秒';
    if (typeof ai.maxTokens !== 'number' || ai.maxTokens < 100 || ai.maxTokens > 8000) return 'AI 最大 token 应为 100–8000';
    if (typeof ai.temperature !== 'number' || ai.temperature < 0 || ai.temperature > 2) return 'AI 温度应为 0–2';
    if (ai.apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ai.apiKeyEnv)) return 'AI 密钥环境变量名无效：需以字母或下划线开头，仅含字母、数字、下划线（如 AI_API_KEY，不是密钥明文）';
  }
  return null;
}

export function isValidClock(raw: unknown): raw is string {
  return typeof raw === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(raw);
}

export function isValidAesKey(raw: string): boolean {
  if (!/^[A-Za-z0-9+/]{43}$/.test(raw)) return false;
  return Buffer.from(raw + '=', 'base64').length === 32;
}

function isWeComWebhook(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname === 'qyapi.weixin.qq.com'
      && u.pathname === '/cgi-bin/webhook/send' && !!u.searchParams.get('key');
  } catch { return false; }
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  // 100.64/10 为运营商级共享地址，Tailscale / ZeroTier 等内网组网常用
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127);
}

/** 允许 HTTPS 与本机/内网 HTTP；公网 HTTP 拒绝以防明文外泄与 SSRF，自定义域名可走 AI_ALLOWED_HTTP_HOSTS */
export function isAllowedAiEndpoint(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol === 'https:') return true;
  if (u.protocol !== 'http:') return false;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1') return true;
  if (isPrivateIpv4(host) || /^f[cd][0-9a-f]{2}:/.test(host)) return true;
  return (process.env.AI_ALLOWED_HTTP_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/:\d+$/, ''))
    .filter(Boolean)
    .some((allow) => allow === '*' || allow === 'true' || host === allow || (allow.startsWith('.') && host.endsWith(allow)));
}
