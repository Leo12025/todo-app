import type { NextFunction, Request, Response } from 'express';
import crypto from 'node:crypto';
import { db } from './db.js';
import { getConfig } from './config.js';
import { broadcastChange } from './events.js';
import { distributedLimited } from './distributed.js';
import { PUBLIC_BASE_URL } from './env.js';
import type { AccessLogEntry } from '@shared/types';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request { requestId?: string }
  }
}

const isProd = process.env.NODE_ENV === 'production';
let publicOrigin = '';
try { publicOrigin = new URL(PUBLIC_BASE_URL).origin; } catch { /* 配置异常时只认同源 */ }

/** 安全响应头：生产启用 CSP，开发模式放行 Vite 的 eval / HMR / ws */
export function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isProd) {
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'self'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '));
  }
  if (isProd || _req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
}

/** Origin 兜底：SameSite=Lax 之外的第二道防线，拦跨站状态变更；无 Origin 的服务端调用放行 */
export function originGuard(req: Request, res: Response, next: NextFunction) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next();
  const site = req.headers['sec-fetch-site'];
  if (site === 'same-origin' || site === 'none') return next();
  const allowed = new Set<string>();
  const host = req.headers.host;
  if (host) {
    allowed.add(`${req.protocol}://${host}`);
    // 反向代理下 protocol 可能仍为 http，补一份 https 同源
    if (req.protocol === 'http') allowed.add(`https://${host}`);
  }
  if (publicOrigin) allowed.add(publicOrigin);
  let parsed: string;
  try { parsed = new URL(origin).origin; } catch {
    return res.status(403).json({ code: 403, data: null, message: '请求来源无效' });
  }
  if (!allowed.has(parsed)) {
    return res.status(403).json({ code: 403, data: null, message: '跨站请求已被拒绝' });
  }
  next();
}

// 限流：进程内滑动窗口，按用户或 IP 分桶；每分钟清理过期桶，避免无界增长
interface Bucket { hits: number[] }
const buckets = new Map<string, Bucket>();
let lastSweep = Date.now();
function sweep(now: number) {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const [key, b] of buckets) {
    b.hits = b.hits.filter((t) => now - t < 60_000);
    if (!b.hits.length) buckets.delete(key);
  }
}
export function limited(key: string, max: number, windowMs = 60_000): boolean {
  const now = Date.now();
  sweep(now);
  let b = buckets.get(key);
  if (!b) { b = { hits: [] }; buckets.set(key, b); }
  b.hits = b.hits.filter((t) => now - t < windowMs);
  if (b.hits.length >= max) return true;
  b.hits.push(now);
  return false;
}

/** 更严格的分类限额，避免昂贵接口被反复触发 */
const STRICT_LIMITS: { test: RegExp; max: number }[] = [
  { test: /^\/api\/telemetry$/, max: 30 },
  { test: /^\/api\/upload/, max: 30 },
  { test: /^\/api\/tasks\/[^/]+\/attachments$/, max: 60 },
  { test: /^\/api\/(reports\/generate|system\/backups|system\/import|system\/export)/, max: 10 },
  { test: /^\/api\/(ai|wecom\/)/, max: 30 },
];

export async function writeRateLimit(req: Request, res: Response, next: NextFunction) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const actor = req.authUser?.id || req.ip || 'anonymous';
  // 中间件挂在 /api 下时 req.path 会剥掉前缀，这里统一用 originalUrl 匹配分类限额
  const fullPath = req.originalUrl.split('?')[0];
  const strict = STRICT_LIMITS.find((x) => x.test.test(fullPath));
  const max = strict?.max ?? getConfig().features?.writeRateLimit ?? 120;
  const key = `w:${actor}:${strict?.test.source ?? 'general'}`;
  // 配置了 Redis 时跨实例共享配额；Redis 不可用自动回退进程内限流
  const remote = await distributedLimited(key, max);
  const hit = remote === null ? limited(key, max) : remote;
  if (hit) {
    res.setHeader('Retry-After', '60');
    return res.status(429).json({ code: 429, data: null, message: '操作过于频繁，请稍后再试' });
  }
  next();
}

// 访问日志：请求 ID + 耗时 + 状态码，批量落库避免每请求一次写
const pending: AccessLogEntry[] = [];
let flushTimer: NodeJS.Timeout | null = null;
function flushLogs() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (!pending.length) return;
  const rows = pending.splice(0, pending.length);
  try {
    const insert = db.prepare(`INSERT INTO access_logs (request_id,user_id,method,path,status,duration_ms,created_at)
      VALUES (?,?,?,?,?,?,?)`);
    db.transaction(() => {
      for (const r of rows) insert.run(r.requestId, r.userId, r.method, r.path.slice(0, 200), r.status, r.durationMs, r.createdAt);
    })();
  } catch (e) { console.error('[access-log] flush failed', e); }
}

export function requestContext(req: Request, res: Response, next: NextFunction) {
  const id = crypto.randomUUID().slice(0, 8);
  req.requestId = id;
  res.setHeader('X-Request-Id', id);
  const start = performance.now();
  res.on('finish', () => {
    const duration = Math.round(performance.now() - start);
    const logPath = req.originalUrl.split('?')[0];
    broadcastChange(req, res.statusCode);
    if (!logPath.startsWith('/api/') || logPath === '/api/health') return;
    if (duration >= 1000) console.warn(`[slow] ${req.method} ${logPath} ${duration}ms id=${id}`);
    pending.push({
      requestId: id, userId: req.authUser?.id ?? null, method: req.method,
      path: logPath, status: res.statusCode, durationMs: duration,
      createdAt: new Date().toISOString(),
    });
    if (pending.length >= 50) flushLogs();
    else if (!flushTimer) { flushTimer = setTimeout(flushLogs, 5000); flushTimer.unref(); }
  });
  next();
}

export function flushAccessLogs() { flushLogs(); }

export function recentAccessLogs(limit = 100, slowOnly = false): AccessLogEntry[] {
  flushLogs();
  const rows = db.prepare(`SELECT request_id,user_id,method,path,status,duration_ms,created_at FROM access_logs
    ${slowOnly ? 'WHERE duration_ms>=500' : ''} ORDER BY id DESC LIMIT ?`).all(Math.min(Math.max(limit, 1), 500)) as {
    request_id: string; user_id: string | null; method: string; path: string;
    status: number; duration_ms: number; created_at: string;
  }[];
  return rows.map((r) => ({
    requestId: r.request_id, userId: r.user_id, method: r.method, path: r.path,
    status: r.status, durationMs: r.duration_ms, createdAt: r.created_at,
  }));
}
