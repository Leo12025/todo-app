import { Router } from 'express';
import type { Request, Response } from 'express';
import { db } from '../db.js';
import { getConfig } from '../config.js';
import { PUBLIC_BASE_URL, businessToday } from '../env.js';
import { getWeComToken, getWeComUserName } from '../wecomApi.js';
import {
  verifyPassword, hashPassword, createSession, destroySession,
  createBindTicket, readBindTicket, currentUserPayload,
  createOAuthState, consumeOAuthState,
  loginBlocked, loginFailed, loginSucceeded, currentSessionTokenHash,
  DEMO_MODE, DEMO_IDENTITIES, asyncRoute, requireAuth,
} from '../auth.js';
import { sendPasswordResetCode, verifyPasswordResetCode } from '../passwordCode.js';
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
  res.json(ok({ name: brand.name, primaryColor: brand.primaryColor, fontFamily: brand.fontFamily, today: businessToday() }));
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

// 已登录用户自助修改姓名（不改变角色、项目权限与企微绑定）
authRoutes.patch('/profile', requireAuth, (req, res) => {
  const user = currentUserPayload(req);
  if (!user) return res.status(401).json(fail('请先登录', 401));
  const name = typeof (req.body as { name?: unknown })?.name === 'string'
    ? (req.body as { name: string }).name.trim() : '';
  if (!name || name.length > 60) return res.status(400).json(fail('姓名须为 1–60 个字符', 400));
  db.prepare('UPDATE users SET name=? WHERE id=?').run(name, user.id);
  const updated = db.prepare('SELECT * FROM users WHERE id=?').get(user.id) as Record<string, unknown>;
  res.json(ok(publicUser(updated), '姓名已更新'));
});

// ---------- 企业微信扫码登录 ----------
type WeComIdentityResult =
  | { ok: true; wecomUserId: string; wecomName: string }
  | { ok: false; reason: 'token' | 'code' | 'openid' | 'api' | 'ip'; errcode?: number; errmsg?: string };

async function resolveWeComUser(code: string, config: AppConfig): Promise<WeComIdentityResult> {
  const tokenRes = await getWeComToken(config.notification.wecomCorpId, config.notification.wecomSecret);
  if (!tokenRes.ok) {
    return { ok: false, reason: tokenRes.errcode === 60020 ? 'ip' : 'token', errcode: tokenRes.errcode, errmsg: tokenRes.errmsg };
  }
  const token = tokenRes.token;
  const res = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/user/getuserinfo?access_token=${encodeURIComponent(token)}&code=${encodeURIComponent(code)}`, {
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json() as { errcode: number; errmsg?: string; UserId?: string; userid?: string; OpenId?: string; openid?: string };
  if (data.errcode !== 0) {
    console.error('[wecom] getuserinfo failed:', data.errcode, data.errmsg);
    return { ok: false, reason: data.errcode === 60020 ? 'ip' : 'api', errcode: data.errcode, errmsg: data.errmsg };
  }
  const wecomUserId = data.UserId ?? data.userid;
  if (!wecomUserId) {
    // 企业微信对非企业成员返回 OpenId 而非 UserId，内部系统不能据此绑定成员
    console.warn('[wecom] getuserinfo returned no UserId:', data.OpenId || data.openid ? 'OpenId only' : 'empty');
    return { ok: false, reason: data.OpenId || data.openid ? 'openid' : 'code' };
  }
  const wecomName = await getWeComUserName(config, wecomUserId);
  return { ok: true, wecomUserId, wecomName };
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
    autoLogin: real && c.notification.wecomAutoLogin !== false,
    cardEnabled: c.notification.wecomCardEnabled !== false,
    messageType: c.notification.wecomMessageType ?? 'text',
    demoMode: DEMO_MODE,
    corpId: c.notification.wecomCorpId || '',
    agentId: c.notification.wecomAgentId || '',
    note: real ? '已配置企业微信凭据，使用真实扫码登录'
      : DEMO_MODE ? '未配置完整凭据，使用演示扫码（模拟企业微信身份）' : '未配置完整凭据且演示模式已关闭',
  }));
});

function wecomQrUrl(c: AppConfig, state: string) {
  const redirect = encodeURIComponent(`${PUBLIC_BASE_URL}/api/auth/wecom/callback`);
  return `https://open.work.weixin.qq.com/wwopen/sso/qrConnect?appid=${encodeURIComponent(c.notification.wecomCorpId)}&agentid=${encodeURIComponent(c.notification.wecomAgentId)}&redirect_uri=${redirect}&state=${state}`;
}

/** 企微内置浏览器静默授权：snsapi_base 直接 302 回跳，无需用户点击授权按钮 */
function wecomSilentAuthUrl(c: AppConfig, state: string) {
  const redirect = encodeURIComponent(`${PUBLIC_BASE_URL}/api/auth/wecom/callback`);
  return `https://open.weixin.qq.com/connect/oauth2/authorize?appid=${encodeURIComponent(c.notification.wecomCorpId)}`
    + `&redirect_uri=${redirect}&response_type=code&scope=snsapi_base`
    + `&state=${encodeURIComponent(state)}&agentid=${encodeURIComponent(c.notification.wecomAgentId)}#wechat_redirect`;
}

authRoutes.get('/wecom/url', (_req, res) => {
  const c = getConfig();
  if (!weComRealReady(c)) return res.json(ok({ url: '', real: false }));
  res.json(ok({ url: wecomQrUrl(c, createOAuthState()), real: true }));
});

// 在企微内打开页面时前端调用，拿静默授权链接直接完成登录
authRoutes.get('/wecom/auto-login/url', (_req, res) => {
  const c = getConfig();
  if (!weComRealReady(c) || c.notification.wecomAutoLogin === false) {
    return res.json(ok({ url: '', enabled: false }));
  }
  res.json(ok({ url: wecomSilentAuthUrl(c, createOAuthState()), enabled: true }));
});

// 已登录状态下主动发起企微绑定：state 绑定当前用户 ID，回调无需再输账号密码
authRoutes.post('/wecom/bind/start', requireAuth, (req, res) => {
  const user = currentUserPayload(req);
  if (!user) return res.status(401).json(fail('请先登录', 401));
  const c = getConfig();
  if (!weComRealReady(c)) return res.status(400).json(fail('企业微信凭据未配置，无法绑定', 400));
  res.json(ok({ url: wecomQrUrl(c, createOAuthState(user.id)), real: true }));
});

function wecomErrorMessage(identity: Extract<WeComIdentityResult, { ok: false }>): string {
  if (identity.reason === 'ip') {
    // 60020 的 errmsg 形如 "not allow to access from your ip, ... from ip: 1.2.3.4, ..."
    const ip = identity.errmsg?.match(/from ip:\s*([^,\s]+)/)?.[1];
    return `企微拒绝当前服务器 IP 访问（errcode 60020）${ip ? `：${ip}` : ''}，请在企微应用「企业可信 IP」中加入该出口公网 IP，约 1 分钟后生效`;
  }
  if (identity.reason === 'token') return '企微应用凭据校验失败，请检查 CorpID 与 Secret';
  if (identity.reason === 'openid') return '请使用企业微信成员身份扫码登录';
  if (identity.reason === 'code') return '企微身份校验失败，请重新扫码';
  if (identity.errcode === 40029) return '扫码凭证已失效，请重新扫码';
  return `企微身份校验失败（errcode ${identity.errcode ?? '未知'}）`;
}

// 真实 OAuth 回调：校验 state → code → 企微成员 → 已绑定则首页，否则绑定页
authRoutes.get('/wecom/callback', asyncRoute(async (req, res) => {
  const code = String(req.query.code ?? '');
  const state = String(req.query.state ?? '');
  if (!code) return res.redirect('/login?error=' + encodeURIComponent('企微回调缺少 code'));
  const consumed = state ? consumeOAuthState(state) : null;
  if (!consumed) return res.redirect('/login?error=' + encodeURIComponent('登录状态无效或已过期，请重新扫码'));
  const c = getConfig();
  if (!weComRealReady(c)) return res.redirect('/login?error=' + encodeURIComponent('企微凭据未配置'));
  try {
    const identity = await resolveWeComUser(code, c);
    if (!identity.ok) {
      return res.redirect('/login?error=' + encodeURIComponent(wecomErrorMessage(identity)));
    }
    // 已登录用户发起的绑定：直接把企微身份关联到该用户，不走登录分流
    if (consumed.bindUserId) {
      const userId = consumed.bindUserId;
      const target = db.prepare('SELECT * FROM users WHERE id=?').get(userId) as Record<string, unknown> | undefined;
      if (!target) return res.redirect('/login?error=' + encodeURIComponent('绑定用户不存在'));
      if (DEMO_IDENTITIES.has(identity.wecomUserId) && target.role === 'admin') {
        return res.redirect('/?error=' + encodeURIComponent('演示身份不能绑定管理员账号'));
      }
      const occupied = userByWeCom(identity.wecomUserId);
      if (occupied && occupied.id !== userId) {
        return res.redirect('/?error=' + encodeURIComponent('该企微账号已绑定其他成员'));
      }
      db.transaction(() => {
        db.prepare('UPDATE users SET wecom_user_id=? WHERE id=?').run(identity.wecomUserId, userId);
        db.prepare(`INSERT INTO wecom_contacts (wecom_user_id,name,synced_at,bound_user_id) VALUES (?,?,?,?)
          ON CONFLICT(wecom_user_id) DO UPDATE SET bound_user_id=excluded.bound_user_id, name=excluded.name`)
          .run(identity.wecomUserId, identity.wecomName, now(), userId);
      })();
      createSession(req, res, userId);
      return res.redirect('/?ok=' + encodeURIComponent('企业微信绑定成功'));
    }
    dispatchWeCom(req, res, identity.wecomUserId, identity.wecomName, 'redirect');
  } catch (e) {
    console.error('[wecom] callback error:', e instanceof Error ? e.message : e);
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
  const bound = userByWeCom(id);
  if (bound?.role === 'admin') return res.status(403).json(fail('演示身份不能登录管理员账号', 403));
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
  // 演示扫码身份不得绑定到管理员账号，避免弱口令 + 演示模式形成免密接管链
  if (DEMO_IDENTITIES.has(pending.wecom_user_id) && row.role === 'admin') {
    return res.status(403).json(fail('演示身份不能绑定管理员账号', 403));
  }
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

// 企微扫码后注册新账号：必须持有有效 bind ticket，角色固定 member，用户名默认企微 UserID
authRoutes.post('/bind/register', asyncRoute(async (req, res) => {
  const { ticket, username, name, password } = req.body as {
    ticket?: string; username?: string; name?: string; password?: string;
  };
  const pending = ticket ? readBindTicket(ticket) : undefined;
  if (!pending) return res.status(400).json(fail('绑定链接已失效，请重新扫码', 400));
  if (DEMO_IDENTITIES.has(pending.wecom_user_id)) {
    return res.status(403).json(fail('演示身份不能注册新账号，请绑定已有账号', 403));
  }
  const key = loginKey(req, `register:${pending.wecom_user_id}`);
  const blocked = loginBlocked(key);
  if (blocked) return res.status(429).json(fail(`操作过于频繁，请 ${blocked} 秒后再试`, 429));

  const uname = (username ?? '').trim();
  const displayName = (name ?? pending.wecom_name).trim();
  if (!/^[A-Za-z0-9._-]{3,32}$/.test(uname)) {
    loginFailed(key);
    return res.status(400).json(fail('用户名须为 3–32 位字母、数字、点、下划线或连字符', 400));
  }
  if (!displayName || displayName.length > 60) return res.status(400).json(fail('姓名须为 1–60 个字符', 400));
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return res.status(400).json(fail('密码须为 8–128 位', 400));
  }
  if (userByUsername(uname)) return res.status(400).json(fail('用户名已存在，请更换或直接绑定该账号', 400));
  if (userByWeCom(pending.wecom_user_id)) return res.status(400).json(fail('该企微身份已绑定内部账号', 400));

  const hash = await hashPassword(password);
  const id = `u-${globalThis.crypto.randomUUID().slice(0, 12)}`;
  const ts = now();
  db.transaction(() => {
    db.prepare(`INSERT INTO users (id,name,username,role,password_hash,project_ids,created_at,wecom_user_id)
      VALUES (?,?,?,?,?,?,?,?)`).run(id, displayName, uname, 'member', hash, '[]', ts, pending.wecom_user_id);
    db.prepare('UPDATE wecom_bind_tickets SET bound_user_id=?, created_at=? WHERE ticket=?').run(id, ts, pending.ticket);
    db.prepare(`INSERT INTO wecom_contacts (wecom_user_id,name,synced_at,bound_user_id) VALUES (?,?,?,?)
      ON CONFLICT(wecom_user_id) DO UPDATE SET bound_user_id=excluded.bound_user_id, name=excluded.name`)
      .run(pending.wecom_user_id, displayName, ts, id);
  })();
  loginSucceeded(key);
  createSession(req, res, id);
  const created = db.prepare('SELECT * FROM users WHERE id=?').get(id) as Record<string, unknown>;
  res.json(ok(publicUser(created), '注册成功，已登录；请联系管理员分配项目'));
}));

// 已登录用户请求企微应用消息验证码（验证绑定的企微身份）
authRoutes.post('/password/code', requireAuth, asyncRoute(async (req, res) => {
  const user = currentUserPayload(req);
  if (!user) return res.status(401).json(fail('请先登录', 401));
  const result = await sendPasswordResetCode(user.id);
  if (!result.ok) return res.status(result.status ?? 400).json(fail(result.message, result.status ?? 400));
  res.json(ok({ cooldownSeconds: result.cooldownSeconds, expiresIn: 300 }, '验证码已发送至企业微信'));
}));

// 凭企微验证码修改登录密码，成功后使其他会话失效
authRoutes.post('/password', requireAuth, asyncRoute(async (req, res) => {
  const user = currentUserPayload(req);
  if (!user) return res.status(401).json(fail('请先登录', 401));
  const { code, newPassword } = req.body as { code?: string; newPassword?: string };
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return res.status(400).json(fail('请输入 6 位数字验证码', 400));
  if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) {
    return res.status(400).json(fail('新密码须为 8–128 位', 400));
  }
  const verified = verifyPasswordResetCode(user.id, code);
  if (!verified.ok) return res.status(400).json(fail(verified.message, 400));
  const hash = await hashPassword(newPassword);
  const sessionHash = currentSessionTokenHash(req);
  db.transaction(() => {
    db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hash, user.id);
    if (sessionHash) db.prepare('DELETE FROM sessions WHERE user_id=? AND token<>?').run(user.id, sessionHash);
    else db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
  })();
  res.json(ok({ ok: true }, '密码已修改，其他设备的登录会话已退出'));
}));

// 已登录用户主动解绑
authRoutes.post('/wecom/unbind', requireAuth, (req, res) => {
  const user = currentUserPayload(req);
  if (!user) return res.status(401).json(fail('请先登录', 401));
  db.prepare('UPDATE users SET wecom_user_id=NULL WHERE id=?').run(user.id);
  db.prepare('UPDATE wecom_contacts SET bound_user_id=NULL WHERE wecom_user_id=?').run(user.wecomUserId ?? '');
  res.json(ok({ ok: true }, '已解绑'));
});
