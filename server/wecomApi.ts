import type { AppConfig } from '@shared/types';
import { buildWeComAppMessage, type WeComMessageContext } from './wecomMessages.js';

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

export type WeComSendResult = { ok: boolean; errcode?: number; errmsg?: string; response_code?: string };

/** 通过企微应用向绑定成员推送消息（类型由配置或 ctx.msgType 决定，默认 text） */
export async function sendWeComAppMessage(
  config: AppConfig, toUser: string, content: string, ctx: WeComMessageContext = {},
): Promise<WeComSendResult> {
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
        agentid: Number(n.wecomAgentId),
        ...buildWeComAppMessage(config, content, ctx),
        ...(ctx.msgType === 'text' || (!ctx.msgType && (config.notification.wecomMessageType ?? 'text') === 'text') ? { safe: 0 } : {}),
      }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json() as { errcode: number; errmsg?: string; response_code?: string };
    return { ok: data.errcode === 0, errcode: data.errcode, errmsg: data.errmsg, response_code: data.response_code };
  } catch (e) {
    return { ok: false, errmsg: e instanceof Error ? e.message : 'request failed' };
  }
}

/** 消费回调/发送返回的 response_code，将交互卡片按钮改为不可点击的替换文案 */
export async function updateTemplateCard(config: AppConfig, responseCode: string, userid: string, replaceName: string): Promise<WeComSendResult> {
  if (!responseCode || !config.notification.wecomCorpId || !config.notification.wecomSecret || config.notification.wecomSecret === '******') {
    return { ok: false, errmsg: '企微凭据或 response_code 缺失' };
  }
  const token = await getWeComToken(config.notification.wecomCorpId, config.notification.wecomSecret);
  if (!token.ok) return { ok: false, errcode: token.errcode, errmsg: token.errmsg };
  try {
    const res = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/message/update_template_card?access_token=${encodeURIComponent(token.token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userids: [userid],
        agentid: Number(config.notification.wecomAgentId),
        response_code: responseCode,
        button: { replace_name: replaceName },
      }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json() as { errcode: number; errmsg?: string };
    return { ok: data.errcode === 0, errcode: data.errcode, errmsg: data.errmsg };
  } catch (e) {
    return { ok: false, errmsg: e instanceof Error ? e.message : 'request failed' };
  }
}

export interface WorkbenchKeydataItem { key: string; data: string; jump_url?: string; }
export interface WorkbenchKeydata { items: WorkbenchKeydataItem[]; }
export interface WeComResult extends WeComSendResult { [key: string]: unknown }

async function postAgentApi(config: AppConfig, path: string, body: Record<string, unknown>): Promise<WeComResult> {
  const token = await getWeComToken(config.notification.wecomCorpId, config.notification.wecomSecret);
  if (!token.ok) return { ok: false, errcode: token.errcode, errmsg: token.errmsg };
  try {
    const res = await fetch(`https://qyapi.weixin.qq.com/cgi-bin/agent/${path}?access_token=${encodeURIComponent(token.token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json() as { errcode: number; errmsg?: string; [key: string]: unknown };
    return { ...data, ok: data.errcode === 0 };
  } catch (e) {
    return { ok: false, errmsg: e instanceof Error ? e.message : 'request failed' };
  }
}

/** 设置应用在工作台展示的模版（keydata / normal 等） */
export function setWorkbenchTemplate(config: AppConfig, body: {
  type: 'keydata' | 'image' | 'list' | 'webview' | 'normal';
  keydata?: WorkbenchKeydata;
  replace_user_data?: boolean;
}) {
  return postAgentApi(config, 'set_workbench_template', {
    agentid: Number(config.notification.wecomAgentId), ...body,
  });
}

export function getWorkbenchTemplate(config: AppConfig) {
  return postAgentApi(config, 'get_workbench_template', { agentid: Number(config.notification.wecomAgentId) });
}

/** 设置单个成员在工作台的展示数据（每用户每应用 10 次/分钟） */
export function setWorkbenchData(config: AppConfig, userid: string, keydata: WorkbenchKeydata) {
  return postAgentApi(config, 'set_workbench_data', {
    agentid: Number(config.notification.wecomAgentId), userid, type: 'keydata', keydata,
  });
}

/** 批量设置成员工作台数据（最多 1000 人，同一份数据） */
export function batchSetWorkbenchData(config: AppConfig, useridList: string[], keydata: WorkbenchKeydata) {
  return postAgentApi(config, 'batch_set_workbench_data', {
    agentid: Number(config.notification.wecomAgentId),
    userid_list: useridList.slice(0, 1000),
    data: { type: 'keydata', keydata },
  });
}

export function getWorkbenchData(config: AppConfig, userid: string) {
  return postAgentApi(config, 'get_workbench_data', { agentid: Number(config.notification.wecomAgentId), userid });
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
