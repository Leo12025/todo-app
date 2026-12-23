import type { AppConfig } from '@shared/types';

let tokenCache: { key: string; token: string; expiresAt: number } | null = null;

export type WeComTokenResult =
  | { ok: true; token: string }
  | { ok: false; errcode?: number; errmsg?: string };

/** 获取企微应用 access_token，缓存按 corpId+secret 隔离 */
export async function getWeComToken(corpId: string, secret: string): Promise<WeComTokenResult> {
  if (!corpId || !secret || secret === '******') return { ok: false, errcode: -1, errmsg: '企微凭据未配置' };
  const key = `${corpId}\0${secret}`;
  if (tokenCache && tokenCache.key === key && tokenCache.expiresAt > Date.now() + 60000) {
    return { ok: true, token: tokenCache.token };
  }
  try {
    const url = `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(secret)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const data = await res.json() as { errcode: number; errmsg?: string; access_token?: string; expires_in?: number };
    if (data.errcode !== 0 || !data.access_token) {
      console.error('[wecom] gettoken failed:', data.errcode, data.errmsg);
      tokenCache = null;
      return { ok: false, errcode: data.errcode, errmsg: data.errmsg };
    }
    tokenCache = { key, token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 7200) * 1000 };
    return { ok: true, token: data.access_token };
  } catch (e) {
    return { ok: false, errmsg: e instanceof Error ? e.message : 'request failed' };
  }
}

export type WeComSendResult = { ok: boolean; errcode?: number; errmsg?: string };

/** 通过企微应用向绑定成员推送文本消息 */
export async function sendWeComAppMessage(config: AppConfig, toUser: string, content: string): Promise<WeComSendResult> {
  const n = config.notification;
  if (!n.wecomEnabled || !n.wecomCorpId || !n.wecomAgentId || !n.wecomSecret) {
    return { ok: false, errmsg: '企微应用未配置' };
  }
  const token = await getWeComToken(n.wecomCorpId, n.wecomSecret);
  if (!token.ok) return { ok: false, errcode: token.errcode, errmsg: token.errmsg };
  try {
    const res = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${encodeURIComponent(token.token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        touser: toUser,
        msgtype: 'text',
        agentid: Number(n.wecomAgentId),
        text: { content },
        safe: 0,
      }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json() as { errcode: number; errmsg?: string };
    return { ok: data.errcode === 0, errcode: data.errcode, errmsg: data.errmsg };
  } catch (e) {
    return { ok: false, errmsg: e instanceof Error ? e.message : 'request failed' };
  }
}

/** 获取企微通讯录成员姓名（用于回调同步） */
export async function getWeComUserName(config: AppConfig, wecomUserId: string): Promise<string> {
  const token = await getWeComToken(config.notification.wecomCorpId, config.notification.wecomSecret);
  if (!token.ok) return wecomUserId;
  try {
    const res = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/user/get?access_token=${encodeURIComponent(token.token)}&userid=${encodeURIComponent(wecomUserId)}`, {
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json() as { errcode: number; name?: string };
    return data.errcode === 0 && data.name ? data.name : wecomUserId;
  } catch { return wecomUserId; }
}
