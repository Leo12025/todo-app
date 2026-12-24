/**
 * 统一环境变量加载：服务端与 vite.config.ts 共用，保证前后端端口口径一致。
 *
 * 优先级（高 → 低）：
 *   1. 启动命令里的 shell 环境变量（PORT=4100 npm run dev）
 *   2. .env.local
 *   3. .env
 *   4. 本文件的内置默认值
 *
 * 零依赖，Vite 打包配置时也会被一起内联，因此不依赖 import.meta.url，
 * 统一以 process.cwd()（项目根，即 package.json 所在目录）定位 .env。
 */
import fs from 'node:fs';
import path from 'node:path';

const ENV_FILES = ['.env', '.env.local'];
const LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;

/** 展开 ${VAR}，引用已解析值与当前 process.env，带循环引用保护 */
function expand(value: string, ctx: Record<string, string>, stack: string[] = []): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, key: string) => {
    if (stack.includes(key)) return '';
    const found = ctx[key] ?? process.env[key];
    if (found === undefined) return '';
    return expand(found, ctx, [...stack, key]);
  });
}

/** 解析 dotenv 语法：注释、export 前缀、单双引号、行尾注释、${VAR} 展开 */
export function parseEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#')) continue;
    const m = LINE_RE.exec(text);
    if (!m) continue;
    const [, key, raw] = m;
    let value = raw;
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) {
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    } else {
      const comment = value.indexOf(' #');
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    out[key] = expand(value, { ...process.env, ...out } as Record<string, string>);
  }
  return out;
}

/** 读取 .env / .env.local 并注入 process.env（不覆盖已有的 shell 变量） */
function loadEnvFiles(): void {
  for (const name of ENV_FILES) {
    const file = path.join(process.cwd(), name);
    if (!fs.existsSync(file)) continue;
    const parsed = parseEnv(fs.readFileSync(file, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
}

loadEnvFiles();

/** 端口校验：非法值快速失败，避免 Vite 代理指向错误端口后难以排查 */
export function portOf(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value.trim())) throw new Error(`[env] ${name} 必须是 1–65535 的整数，当前为 "${value}"`);
  const n = Number(value.trim());
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`[env] ${name} 必须是 1–65535 的整数，当前为 "${value}"`);
  }
  return n;
}

/** 服务绑定地址；0.0.0.0 表示允许局域网访问 */
export const HOST = process.env.HOST || '127.0.0.1';

/**
 * 允许访问 Vite 开发服务器的自定义 Host（Vite 6 的 DNS rebinding 白名单）。
 * 逗号分隔多个；`.example.com` 可匹配子域；`true` / `*` 表示放行全部（不推荐）。
 * 留空时保持 Vite 默认：仅 IP、localhost、*.localhost。
 */
export const ALLOWED_HOSTS: string[] | true = (() => {
  const raw = (process.env.ALLOWED_HOSTS || '').trim();
  if (!raw) return [];
  if (raw === 'true' || raw === '*') return true;
  return raw.split(',').map((h) => h.trim().replace(/:\d+$/, '')).filter(Boolean);
})();

/** 后端 API 端口，同时也是「单程序模式」下前端页面的端口；PORT 为兼容别名 */
export const SERVER_PORT = portOf(process.env.SERVER_PORT ?? process.env.PORT, 3001, 'SERVER_PORT / PORT');

/** 分离模式下独立 Vite 开发服务器的端口 */
export const WEB_PORT = portOf(process.env.WEB_PORT, 5173, 'WEB_PORT');

/** Vite HMR WebSocket 端口（middlewareMode 下独立监听） */
export const HMR_PORT = portOf(process.env.HMR_PORT, 24678, 'HMR_PORT');

/** 代理目标：不填时按 HOST + SERVER_PORT 自动推导，不再硬编码 3001 */
const proxyHost = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
export const API_PROXY_TARGET = process.env.API_PROXY_TARGET || `http://${proxyHost}:${SERVER_PORT}`;

/** 企微 OAuth 回调 / 对外链接基址：不填时按 SERVER_PORT 自动推导 */
export const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || `http://localhost:${SERVER_PORT}`).replace(/\/+$/, '');

/** 分离开发模式：后端只提供 API，前端由 npm run dev:web 独立启动 */
export const SEPARATE_DEV = process.env.SEPARATE_DEV === '1';

// 把推导结果写回 process.env，让既有代码（auth.ts 的 PUBLIC_BASE_URL 等）自动跟随
if (process.env.PORT === undefined) process.env.PORT = String(SERVER_PORT);
if (process.env.PUBLIC_BASE_URL === undefined) process.env.PUBLIC_BASE_URL = PUBLIC_BASE_URL;

/** 业务时区：统一提醒、日报与统计的自然日口径，避免 UTC 与本地日混用 */
export const BUSINESS_TZ = process.env.TZ || 'Asia/Shanghai';
/** 可信反向代理跳数；0 表示不信任 X-Forwarded-* 头 */
export const TRUST_PROXY = Math.max(0, Math.min(10, Number(process.env.TRUST_PROXY) || 0));

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
});
const partsFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

/** 业务时区下的今天（YYYY-MM-DD） */
export function businessToday(at: Date = new Date()): string {
  return dayFormat.format(at);
}

/** 业务时区下的当前时刻 HH:mm（00:00–23:59） */
export function businessClock(at: Date = new Date()): string {
  const parts = partsFormat.formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return `${get('hour')}:${get('minute')}`;
}

/** 业务时区下今天 00:00 对应的 UTC ISO 时间戳，用于按自然日去重 */
export function businessDayStartIso(at: Date = new Date()): string {
  const parts = partsFormat.formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const wallAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  const offsetMs = wallAsUtc - Math.floor(at.getTime() / 1000) * 1000;
  const [y, m, d] = businessToday(at).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) - offsetMs).toISOString();
}
