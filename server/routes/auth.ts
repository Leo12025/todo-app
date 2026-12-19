import { Router } from 'express';
import type { Request, Response } from 'express';
import { db } from '../db.js';
import { getConfig } from '../config.js';
import { PUBLIC_BASE_URL } from '../env.js';
import {
  verifyPassword, createSession, destroySession,
  createBindTicket, readBindTicket, currentUserPayload,
  createOAuthState, consumeOAuthState,
  loginBlocked, loginFailed, loginSucceeded,
  DEMO_MODE, DEMO_IDENTITIES, asyncRoute, requireAuth,
} from '../auth.js';
import type { AppConfig, ApiResponse } from '@shared/types';

export const authRoutes = Router();

const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });
const now = () => new Date().toISOString();

function weComRealReady(c: AppConfig) {
  const n = c.notification;
  return !!(n.wecomEnabled && n.wecomCorpId && n.wecomAgentId && n.wecomSecret && n.wecomSecret !== '******');
}
function publicUser(row: Record<string, unknown>) {
  return {
    id: row.id as string, name: row.name as string, username: (row.username as string) ?? '',
    role: row.role as 'admin' | 'member', wecomUserId: (row.wecom_user_id as string) ?? null,
  };
}
function userByUsername(username: string) {
  return db.prepare('SELECT * FROM users WHERE username=?').get(username) as Record<string, unknown> | undefined;
}
function userByWeCom(wecomUserId: string) {
  return db.prepare('SELECT * FROM users WHERE wecom_user_id=?').get(wecomUserId) as Record<string, unknown> | undefined;
}
const loginKey = (req: { ip?: string }, username: string) => `${req.ip ?? 'local'}:${username.toLowerCase()}`;

// ---------- 当前用户 / 品牌（无需登录） ----------
authRoutes.get('/me', (req, res) => {
  const user = currentUserPayload(req);
  res.json(ok(user ? {
    id: user.id, name: user.name, role: user.role,
    username: user.username ?? '', wecomUserId: user.wecomUserId ?? null,
  } : null));
});

authRoutes.get('/brand', (_req, res) => {
  const brand = getConfig().brand;
  res.json(ok({ name: brand.name, primaryColor: brand.primaryColor, fontFamily: brand.fontFamily }));
});

// ---------- 用户名密码 ----------
authRoutes.post('/login', asyncRoute(async (req, res) => {
  const { username, password } = req.body as { username: string; password: string };
  if (!username?.trim() || !password) return res.status(400).json(fail('用户名与密码必填'));
  const key = loginKey(req, username.trim());
  const blocked = loginBlocked(key);
  if (blocked) return res.status(429).json(fail(`尝试次数过多，请 ${blocked} 秒后再试`, 429));
  const row = userByUsername(username.trim());
  if (!row || !(await verifyPassword(password, row.password_hash as string | null))) {
    loginFailed(key);
    return res.status(401).json(fail('用户名或密码错误', 401));
  }
  loginSucceeded(key);
  createSession(req, res, row.id as string);
  res.json(ok(publicUser(row), '登录成功'));
}));

authRoutes.post('/logout', (req, res) => {
  destroySession(req, res);
  res.json(ok({ ok: true }, '已退出'));
});

// ---------- 企业微信扫码登录 ----------
let tokenCache: { token: string; expiresAt: number } | null = null;

async function getWeComToken(corpId: string, secret: string): Promise<string | null> {
  if (tokenCache && tokenCache.expiresAt > Date.now() + 60000) return tokenCache.token;
  const url = `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(secret)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  const data = await res.json() as { errcode: number; access_token?: string; expires_in?: number };
  if (data.errcode !== 0 || !data.access_token) return null;
  tokenCache = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 7200) * 1000 };
  return tokenCache.token;
}

async function resolveWeComUser(code: string, config: AppConfig): Promise<{ wecomUserId: string; wecomName: string } | null> {
  const token = await getWeComToken(config.notification.wecomCorpId, config.notification.wecomSecret);
  if (!token) return null;
  const res = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/user/getuserinfo?access_token=${token}&code=${encodeURIComponent(code)}`, {
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json() as { errcode: number; UserId?: string; userid?: string };
  const wecomUserId = data.UserId ?? data.userid;
  if (data.errcode !== 0 || !wecomUserId) return null;
  let wecomName = wecomUserId;
  try {
    const detail = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/user/get?access_token=${token}&userid=${encodeURIComponent(wecomUserId)}`, {
      signal: AbortSignal.timeout(8000),
    }).then((r) => r.json()) as { errcode: number; name?: string };
    if (detail.errcode === 0 && detail.name) wecomName = detail.name;
  } catch { /* 名称获取失败不影响登录 */ }
  return { wecomUserId, wecomName };
}

// 统一的「已绑定 → 首页 / 未绑定 → 绑定页」分流
function dispatchWeCom(req: Request, res: Response, wecomUserId: string, wecomName: string, mode: 'redirect' | 'json') {
  const bound = userByWeCom(wecomUserId);
  if (bound) {
    createSession(req, res, bound.id as string);
    if (mode === 'redirect') return res.redirect('/');
    return res.json(ok({ bound: true, redirect: '/' }));
  }
  const ticket = createBindTicket(wecomUserId, wecomName);
  const query = `ticket=${encodeURIComponent(ticket)}&wecomUserId=${encodeURIComponent(wecomUserId)}&wecomName=${encodeURIComponent(wecomName)}`;
  if (mode === 'redirect') return res.redirect(`/bind?${query}`);
  return res.json(ok({ bound: false, ticket, wecomUserId, wecomName, redirect: `/bind?${query}` }));
}

authRoutes.get('/wecom/config', (_req, res) => {
  const c = getConfig();
  const real = weComRealReady(c);
  res.json(ok({
    enabled: c.notification.wecomEnabled,
    real,
    demoMode: DEMO_MODE,
    corpId: c.notification.wecomCorpId || '',
    agentId: c.notification.wecomAgentId || '',
    note: real ? '已配置企业微信凭据，使用真实扫码登录'
      : DEMO_MODE ? '未配置完整凭据，使用演示扫码（模拟企业微信身份）' : '未配置完整凭据且演示模式已关闭',
  }));
});

authRoutes.get('/wecom/url', (_req, res) => {
  const c = getConfig();
  if (!weComRealReady(c)) return res.json(ok({ url: '', real: false }));
  const base = PUBLIC_BASE_URL;
  const redirect = encodeURIComponent(`${base}/api/auth/wecom/callback`);
  const state = createOAuthState();
  const url = `https://open.work.weixin.qq.com/wwopen/sso/qrConnect?appid=${encodeURIComponent(c.notification.wecomCorpId)}&agentid=${encodeURIComponent(c.notification.wecomAgentId)}&redirect_uri=${redirect}&state=${state}`;
  res.json(ok({ url, real: true }));
});

// 真实 OAuth 回调：校验 state → code → 企微成员 → 已绑定则首页，否则绑定页
authRoutes.get('/wecom/callback', asyncRoute(async (req, res) => {
  const code = String(req.query.code ?? '');
  const state = String(req.query.state ?? '');
  if (!code) return res.redirect('/login?error=' + encodeURIComponent('企微回调缺少 code'));
  if (!state || !consumeOAuthState(state)) return res.redirect('/login?error=' + encodeURIComponent('登录状态无效或已过期，请重新扫码'));
  const c = getConfig();
  if (!weComRealReady(c)) return res.redirect('/login?error=' + encodeURIComponent('企微凭据未配置'));
  try {
    const identity = await resolveWeComUser(code, c);
    if (!identity) return res.redirect('/login?error=' + encodeURIComponent('企微身份校验失败'));
    dispatchWeCom(req, res, identity.wecomUserId, identity.wecomName, 'redirect');
  } catch {
    res.redirect('/login?error=' + encodeURIComponent('企微服务暂不可用'));
  }
}));

// 演示扫码：仅允许白名单模拟身份，且不得命中真实绑定身份
authRoutes.post('/wecom/demo-login', (req, res) => {
  if (!DEMO_MODE) return res.status(403).json(fail('演示扫码已关闭，请使用企业微信登录', 403));
  const { wecomUserId, wecomName } = req.body as { wecomUserId: string; wecomName?: string };
  if (!wecomUserId?.trim()) return res.status(400).json(fail('请选择演示企微账号'));
  const id = wecomUserId.trim();
  if (!DEMO_IDENTITIES.has(id)) return res.status(400).json(fail('非法的演示身份'));
  if (userByWeCom(id)) return res.status(400).json(fail('该身份已绑定内部账号，请使用企业微信扫码登录'));
  dispatchWeCom(req, res, id, wecomName?.trim() || id, 'json');
});

authRoutes.get('/wecom/ticket/:ticket', (req, res) => {
  const ticket = readBindTicket(req.params.ticket);
  if (!ticket) return res.status(400).json(fail('绑定链接已失效，请重新扫码', 400));
  res.json(ok({ wecomUserId: ticket.wecom_user_id, wecomName: ticket.wecom_name }));
});

// 绑定：验证内部账号密码后，把企微身份写到该用户
authRoutes.post('/bind', asyncRoute(async (req, res) => {
  const { ticket, username, password } = req.body as { ticket: string; username: string; password: string };
  const pending = readBindTicket(ticket);
  if (!pending) return res.status(400).json(fail('绑定链接已失效，请重新扫码', 400));
  if (!username?.trim() || !password) return res.status(400).json(fail('用户名与密码必填'));
  const key = loginKey(req, username.trim());
  const blocked = loginBlocked(key);
  if (blocked) return res.status(429).json(fail(`尝试次数过多，请 ${blocked} 秒后再试`, 429));
  const row = userByUsername(username.trim());
  if (!row || !(await verifyPassword(password, row.password_hash as string | null))) {
    loginFailed(key);
    return res.status(401).json(fail('用户名或密码错误', 401));
  }
  loginSucceeded(key);
  const occupied = userByWeCom(pending.wecom_user_id);
  if (occupied && occupied.id !== row.id) return res.status(400).json(fail('该企微账号已绑定其他成员'));
  db.transaction(() => {
    db.prepare('UPDATE users SET wecom_user_id=? WHERE id=?').run(pending.wecom_user_id, row.id);
    db.prepare('UPDATE wecom_bind_tickets SET bound_user_id=?, created_at=? WHERE ticket=?')
      .run(row.id, now(), pending.ticket);
    db.prepare(`INSERT INTO wecom_contacts (wecom_user_id,name,synced_at,bound_user_id) VALUES (?,?,?,?)
      ON CONFLICT(wecom_user_id) DO UPDATE SET bound_user_id=excluded.bound_user_id, name=excluded.name`)
      .run(pending.wecom_user_id, pending.wecom_name, now(), row.id);
  })();
  createSession(req, res, row.id as string);
  const updated = db.prepare('SELECT * FROM users WHERE id=?').get(row.id) as Record<string, unknown>;
  res.json(ok(publicUser(updated), '绑定成功，已登录'));
}));

// 已登录用户主动解绑
authRoutes.post('/wecom/unbind', requireAuth, (req, res) => {
  const user = currentUserPayload(req);
  if (!user) return res.status(401).json(fail('请先登录', 401));
  db.prepare('UPDATE users SET wecom_user_id=NULL WHERE id=?').run(user.id);
  db.prepare('UPDATE wecom_contacts SET bound_user_id=NULL WHERE wecom_user_id=?').run(user.wecomUserId ?? '');
  res.json(ok({ ok: true }, '已解绑'));
});
