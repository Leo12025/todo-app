import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { db } from './db.js';
import { hashPassword, verifyPassword, hashPasswordSync } from './password.js';
export { hashPassword, verifyPassword, hashPasswordSync } from './password.js';
import type { ApiResponse } from '@shared/types';

export interface AuthUser {
  id: string;
  name: string;
  role: 'admin' | 'member';
  username?: string;
  wecomUserId?: string | null;
}
declare global {
  namespace Express {
    interface Request { authUser?: AuthUser }
  }
}

const COOKIE_NAME = 'todo_session';
const SESSION_DAYS = 7;
const STATE_MINUTES = 5;

const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });
const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
const isProd = process.env.NODE_ENV === 'production';

// 演示扫码：开发环境默认开启，生产环境默认关闭（可用 DEMO_MODE=1 显式开启）
export const DEMO_MODE = isProd ? process.env.DEMO_MODE === '1' : process.env.DEMO_MODE !== '0';
// 演示身份白名单：不得与真实企微绑定身份重合
export const DEMO_IDENTITIES = new Set(['demo-zhouning', 'demo-linxiao', 'demo-unbound']);

// ---------- Cookie / 会话 ----------
function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()); }
      catch { return undefined; } // 畸形 Cookie 视为未登录，不触发 500
    }
  }
  return undefined;
}

export function getAuthUser(req: Request): AuthUser | null {
  const token = readCookie(req, COOKIE_NAME);
  if (!token) return null;
  const row = db.prepare(`SELECT u.id, u.name, u.role, u.username, u.wecom_user_id
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires_at > ?`).get(hashToken(token), now()) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: row.id as string, name: row.name as string, role: row.role as AuthUser['role'],
    username: row.username as string | undefined, wecomUserId: (row.wecom_user_id as string) ?? null,
  };
}

export function actor(req: Request): string {
  if (!req.authUser) throw new Error('未鉴权的请求');
  return req.authUser.id;
}

export function createSession(req: Request, res: Response, userId: string) {
  const token = crypto.randomBytes(32).toString('hex');
  const created = now();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  // 库中只存哈希，数据库泄露也无法直接冒充
  db.prepare('INSERT INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(hashToken(token), userId, created, expires);
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(created);
  db.prepare('DELETE FROM wecom_bind_tickets WHERE expires_at < ?').run(created);
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true, sameSite: 'lax', path: '/', maxAge: SESSION_DAYS * 86400000,
    // 依据实际请求协议决定是否 secure，内网 HTTP 部署也能正常登录
    secure: req.secure || String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https',
  });
  return token;
}

export function destroySession(req: Request, res: Response) {
  const token = readCookie(req, COOKIE_NAME);
  if (token) db.prepare('DELETE FROM sessions WHERE token=?').run(hashToken(token));
  res.clearCookie(COOKIE_NAME, { path: '/', sameSite: 'lax' });
}
export function currentSessionTokenHash(req: Request): string | null {
  const token = readCookie(req, COOKIE_NAME);
  return token ? hashToken(token) : null;
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json(fail('请先登录', 401));
  req.authUser = user;
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.authUser?.role !== 'admin') return res.status(403).json(fail('需要管理员权限', 403));
  next();
}

export function currentUserPayload(req: Request) {
  return req.authUser ?? getAuthUser(req);
}

// async 路由统一包装，异常交给全局错误处理
export function asyncRoute(fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => { Promise.resolve(fn(req, res, next)).catch(next); };
}

// ---------- 登录失败限流 ----------
const attempts = new Map<string, { fails: number; until: number }>();
const MAX_FAILS = 5;
const LOCK_MS = 5 * 60 * 1000;
const MAX_ATTEMPT_KEYS = 10000;

function sweepAttempts() {
  const now = Date.now();
  for (const [k, v] of attempts) {
    if (v.until > 0 ? v.until < now : v.fails > 0 && attempts.size > MAX_ATTEMPT_KEYS) attempts.delete(k);
  }
  while (attempts.size > MAX_ATTEMPT_KEYS) {
    const oldest = attempts.keys().next().value;
    if (oldest === undefined) break;
    attempts.delete(oldest);
  }
}

export function loginBlocked(key: string): number {
  const a = attempts.get(key);
  if (!a) return 0;
  if (a.until > Date.now()) return Math.ceil((a.until - Date.now()) / 1000);
  if (a.until) attempts.delete(key);
  return 0;
}
export function loginFailed(key: string) {
  sweepAttempts();
  const a = attempts.get(key) ?? { fails: 0, until: 0 };
  a.fails += 1;
  if (a.fails >= MAX_FAILS) a.until = Date.now() + LOCK_MS;
  attempts.set(key, a);
}
export function loginSucceeded(key: string) { attempts.delete(key); }

// ---------- OAuth state ----------
export function createOAuthState(bindUserId?: string): string {
  const state = crypto.randomBytes(16).toString('hex');
  const created = now();
  const expires = new Date(Date.now() + STATE_MINUTES * 60000).toISOString();
  db.prepare('DELETE FROM oauth_states WHERE expires_at < ?').run(created);
  db.prepare('INSERT INTO oauth_states (state,created_at,expires_at,bind_user_id) VALUES (?,?,?,?)')
    .run(state, created, expires, bindUserId ?? null);
  return state;
}
export function consumeOAuthState(state: string): { bindUserId: string | null } | null {
  const row = db.prepare('SELECT bind_user_id FROM oauth_states WHERE state=? AND expires_at > ?').get(state, now()) as { bind_user_id: string | null } | undefined;
  if (!row) return null;
  db.prepare('DELETE FROM oauth_states WHERE state=?').run(state);
  return { bindUserId: row.bind_user_id ?? null };
}

// ---------- 企微绑定票据 ----------
export function createBindTicket(wecomUserId: string, wecomName: string) {
  const ticket = crypto.randomBytes(24).toString('hex');
  const created = now();
  const expires = new Date(Date.now() + 10 * 60000).toISOString();
  db.prepare('DELETE FROM wecom_bind_tickets WHERE expires_at < ?').run(created);
  db.prepare(`INSERT INTO wecom_bind_tickets (ticket,wecom_user_id,wecom_name,created_at,expires_at)
    VALUES (?,?,?,?,?)`).run(ticket, wecomUserId, wecomName || wecomUserId, created, expires);
  return ticket;
}
export function readBindTicket(ticket: string) {
  return db.prepare('SELECT * FROM wecom_bind_tickets WHERE ticket=? AND expires_at > ? AND bound_user_id IS NULL')
    .get(ticket, now()) as {
      ticket: string; wecom_user_id: string; wecom_name: string; created_at: string; expires_at: string;
    } | undefined;
}
