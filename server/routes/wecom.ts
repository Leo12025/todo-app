import express, { Router, type Request, type Response } from 'express';
import { db } from '../db.js';
import { getConfig, saveConfig } from '../config.js';
import { PUBLIC_BASE_URL } from '../env.js';
import { requireAuth, requireAdmin, actor as currentActor, asyncRoute } from '../auth.js';
import { decryptWecomMessage, encryptWecomMessage, verifyWecomSignature, wecomSignature } from '../wecomCrypto.js';
import { getWeComUserName, sendWeComAppMessage, getWorkbenchTemplate, setWorkbenchTemplate } from '../wecomApi.js';
import { applyWorkbenchTemplate, handleWorkbenchModeSwitch, syncWorkbenchAll } from '../wecomWorkbench.js';
import { handleTemplateCardEvent, sendTaskConfirmCard } from '../wecomCard.js';
import { createNoteFromWeCom } from '../notes.js';
import { WECOM_MESSAGE_TYPES, type ApiResponse, type WecomMessageType } from '@shared/types';

// 企微「设置 API 接收」回调：必须挂载在 /api requireAuth 之前，供企微服务器无 Cookie 访问
export const wecomRoutes = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });

function logCallback(status: string, error?: string, targetId = 'callback') {
  try {
    db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
      VALUES (?,?,?,?,?,?,0,?)`).run(uid(), 'MESSAGE', targetId, 'INBOUND', status, error ?? null, now());
  } catch (e) { console.error('[wecom] log failed:', e); }
}

function xmlField(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))</${tag}>`));
  return m ? (m[1] ?? m[2] ?? '') : '';
}

function validTimestamp(raw: string): boolean {
  const ts = Number(raw);
  return Number.isInteger(ts) && Math.abs(ts - Math.floor(Date.now() / 1000)) <= 300;
}

function callbackCredentials() {
  const c = getConfig().notification;
  const token = c.wecomCallbackToken;
  const aesKey = c.wecomCallbackAesKey;
  const corpId = c.wecomCorpId;
  if (!token || token === '******' || !aesKey || aesKey === '******' || !corpId) return null;
  return { token, aesKey, corpId, config: getConfig() };
}

// GET：企微配置「接收消息」时的 URL 所有权验证，需原样返回解密后的 echostr
wecomRoutes.get('/callback', (req, res) => {
  const cred = callbackCredentials();
  if (!cred) return res.status(400).type('text/plain').send('callback not configured');
  const { msg_signature: sig, timestamp, nonce, echostr } = req.query as Record<string, string>;
  if (!validTimestamp(timestamp ?? '') || !verifyWecomSignature(cred.token, timestamp, nonce, echostr ?? '', sig ?? '')) {
    logCallback('FAILED', 'URL 验证签名或时间戳无效');
    return res.status(403).type('text/plain').send('invalid signature');
  }
  try {
    const plain = decryptWecomMessage(cred.aesKey, echostr, cred.corpId);
    logCallback('SUCCESS', undefined, 'verify');
    res.type('text/plain').send(plain);
  } catch (e) {
    logCallback('FAILED', e instanceof Error ? e.message : 'decrypt failed');
    res.status(400).type('text/plain').send('invalid message');
  }
});

// POST：接收加密消息与事件回调（消息/事件在 5 秒内响应）
wecomRoutes.post('/callback', express.text({ type: ['text/xml', 'application/xml', 'text/plain'], limit: '256kb' }), async (req: Request, res: Response) => {
  const cred = callbackCredentials();
  if (!cred) return res.status(400).type('text/plain').send('callback not configured');
  const { msg_signature: sig, timestamp, nonce } = req.query as Record<string, string>;
  const xml = typeof req.body === 'string' ? req.body : '';
  const encrypt = xmlField(xml, 'Encrypt');
  if (!validTimestamp(timestamp ?? '') || !encrypt || !verifyWecomSignature(cred.token, timestamp, nonce, encrypt, sig ?? '')) {
    logCallback('FAILED', '回调签名或时间戳无效');
    return res.status(403).type('text/plain').send('invalid signature');
  }
  let plain: string;
  try {
    plain = decryptWecomMessage(cred.aesKey, encrypt, cred.corpId);
  } catch (e) {
    logCallback('FAILED', e instanceof Error ? e.message : 'decrypt failed');
    return res.status(400).type('text/plain').send('invalid message');
  }
  const from = xmlField(plain, 'FromUserName');
  const msgType = xmlField(plain, 'MsgType');
  const event = xmlField(plain, 'Event');
  const content = xmlField(plain, 'Content');
  const eventKey = xmlField(plain, 'EventKey');
  const responseCode = xmlField(plain, 'ResponseCode');
  const taskId = xmlField(plain, 'TaskId');
  const targetId = from || msgType || event || 'callback';

  try {
    if (event === 'template_card_event') {
      const result = await handleTemplateCardEvent({ wecomUserId: from, eventKey, responseCode, config: cred.config });
      logCallback(result.ok ? 'SUCCESS' : 'FAILED', result.error, `template_card_event:${result.taskId ?? taskId ?? eventKey}:${from}`);
      return res.type('text/plain').send('success');
    }
    if (event === 'switch_workbench_mode') {
      const mode = Number(xmlField(plain, 'Mode')) === 1 ? 1 : 0;
      logCallback('SUCCESS', undefined, `switch_workbench_mode:${mode}`);
      await handleWorkbenchModeSwitch(mode);
      return res.type('text/plain').send('success');
    }
    if (event === 'subscribe' || event === 'unsubscribe') {
      // 仅同步通讯录状态，不改动已有绑定关系
      if (from) {
        const name = event === 'subscribe' ? await getWeComUserName(cred.config, from) : from;
        db.prepare(`INSERT INTO wecom_contacts (wecom_user_id,name,synced_at,bound_user_id) VALUES (?,?,?,NULL)
          ON CONFLICT(wecom_user_id) DO UPDATE SET name=excluded.name, synced_at=excluded.synced_at`)
          .run(from, name, now());
        if (event === 'unsubscribe') {
          db.prepare('UPDATE wecom_contacts SET bound_user_id=NULL WHERE wecom_user_id=?').run(from);
        }
      }
      logCallback('SUCCESS', undefined, `${event}:${targetId}`);
      return res.type('text/plain').send('success');
    }
    if (msgType === 'text') {
      logCallback('SUCCESS', undefined, `text:${targetId}`);
      const quick = /^(笔记|速记|记一下)\s*[:：]?\s*/.exec(content.trim());
      let reply = `已收到：${content.slice(0, 40)}。请在序点系统中查看任务与提醒。`;
      if (quick) {
        const body = content.trim().slice(quick[0].length);
        if (body) {
          const note = createNoteFromWeCom(from, body);
          reply = note ? `已记入个人笔记「${note.title.slice(0, 30)}」，可在序点「笔记」中查看。` : '未绑定内部账号，无法保存笔记。';
        } else reply = '速记内容不能为空，请发送「笔记 内容」。';
      }
      const replyXml = `<xml><ToUserName><![CDATA[${from}]]></ToUserName><FromUserName><![CDATA[${cred.corpId}]]></FromUserName>`
        + `<CreateTime>${Math.floor(Date.now() / 1000)}</CreateTime><MsgType><![CDATA[text]]></MsgType>`
        + `<Content><![CDATA[${reply}]]></Content></xml>`;
      const encrypted = encryptWecomMessage(cred.aesKey, replyXml, cred.corpId);
      const signature = wecomSignature(cred.token, timestamp, nonce, encrypted);
      return res.type('application/xml').send(
        `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt><MsgSignature><![CDATA[${signature}]]></MsgSignature>`
        + `<TimeStamp>${timestamp}</TimeStamp><Nonce><![CDATA[${nonce}]]></Nonce></xml>`,
      );
    }
    logCallback('SUCCESS', undefined, `${event || eventKey || msgType}:${targetId}`);
    res.type('text/plain').send('success');
  } catch (e) {
    logCallback('FAILED', e instanceof Error ? e.message : 'handle failed', targetId);
    res.status(500).type('text/plain').send('error');
  }
});

// ---------- 企微工作台自定义展示（关键数据型） ----------
wecomRoutes.get('/workbench', requireAuth, requireAdmin, async (_req, res) => {
  const config = getConfig();
  const template = await getWorkbenchTemplate(config);
  const bound = (db.prepare(`SELECT COUNT(*) AS n FROM users WHERE wecom_user_id IS NOT NULL AND wecom_user_id<>''`).get() as { n: number }).n;
  res.json(ok({
    enabled: !!config.notification.wecomWorkbenchEnabled,
    items: config.notification.wecomWorkbenchItems ?? [],
    boundUsers: bound,
    callbackUrl: `${PUBLIC_BASE_URL}/api/wecom/callback`,
    template: template.ok ? template : null,
  }));
});

wecomRoutes.post('/workbench/template', requireAuth, requireAdmin, async (req, res) => {
  const config = getConfig();
  const replace = !!(req.body as { replace_user_data?: boolean })?.replace_user_data;
  const tpl = await applyWorkbenchTemplate(config, replace);
  if (!tpl.ok) return res.status(400).json(fail(`企微设置模板失败：${tpl.errmsg || `errcode ${tpl.errcode ?? '未知'}`}`, 400));
  // 设置模板即视为启用同步，确保后续定时刷新与本次数据写入不被开关拦截
  config.notification.wecomWorkbenchEnabled = true;
  config.updatedAt = now(); config.updatedBy = currentActor(req);
  saveConfig(config);
  const sync = await syncWorkbenchAll(config, true);
  res.json(ok({ template: tpl, sync }, '工作台模板已设置'));
});

wecomRoutes.post('/workbench/normal', requireAuth, requireAdmin, async (_req, res) => {
  const config = getConfig();
  const result = await setWorkbenchTemplate(config, { type: 'normal' });
  if (!result.ok) return res.status(400).json(fail(`企微切换普通展示失败：${result.errmsg || `errcode ${result.errcode ?? '未知'}`}`, 400));
  config.notification.wecomWorkbenchEnabled = false;
  config.updatedAt = now(); config.updatedBy = currentActor(_req);
  saveConfig(config);
  res.json(ok({ ok: true }, '已恢复普通展示模式'));
});

wecomRoutes.post('/workbench/sync', requireAuth, requireAdmin, async (_req, res) => {
  const config = getConfig();
  if (!config.notification.wecomWorkbenchEnabled) return res.status(400).json(fail('企微工作台自定义展示未启用', 400));
  const result = await syncWorkbenchAll(config, true);
  res.json(ok(result, '工作台数据已同步'));
});

// 管理员主动测试企微应用推送，便于验证 CorpID/Secret/AgentID、消息类型与成员绑定
wecomRoutes.post('/test-push', requireAuth, requireAdmin, async (req, res) => {
  const config = getConfig();
  const body = (req.body ?? {}) as { msgType?: WecomMessageType };
  const msgType = body.msgType ?? config.notification.wecomMessageType;
  if (msgType && !WECOM_MESSAGE_TYPES.includes(msgType)) return res.status(400).json(fail('企微消息推送类型无效', 400));
  const target = (db.prepare('SELECT wecom_user_id FROM users WHERE id=?').get(req.authUser!.id) as { wecom_user_id: string | null } | undefined)?.wecom_user_id;
  const users = (db.prepare('SELECT wecom_user_id FROM users WHERE wecom_user_id IS NOT NULL AND wecom_user_id<>\'\'').all() as { wecom_user_id: string }[]).map((r) => r.wecom_user_id);
  const toUser = target || users.join('|');
  if (!toUser) return res.status(400).json(fail('当前没有已绑定企微的成员，无法发送应用消息测试', 400));
  const result = await sendWeComAppMessage(config, toUser, '【序点】企业微信推送连通性测试', {
    msgType, title: '企微推送连通性测试', url: `${PUBLIC_BASE_URL}/`,
  });
  db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
    VALUES (?,?,?,?,?,?,0,?)`).run(uid(), 'REMINDER', `test-push:${msgType}`, 'OUTBOUND', result.ok ? 'SUCCESS' : 'FAILED', result.errmsg ?? null, now());
  if (!result.ok) return res.status(400).json(fail(result.errmsg || `企微推送失败（errcode ${result.errcode ?? '未知'}）`, 400));
  res.json(ok({ toUser, msgType, callbackUrl: `${PUBLIC_BASE_URL}/api/wecom/callback` }, '测试推送已发送'));
});

// 向任务负责人推送带「标记完成」按钮的互动卡片；任务权限在 sendTaskConfirmCard 内校验
wecomRoutes.post('/task-card', requireAuth, asyncRoute(async (req, res) => {
  const taskId = String((req.body as { taskId?: unknown })?.taskId ?? '');
  if (!taskId) return res.status(400).json(fail('缺少任务 ID', 400));
  const result = await sendTaskConfirmCard(taskId, req.authUser!);
  if (!result.ok) return res.status(400).json(fail(result.message ?? '卡片推送失败', 400));
  res.json(ok(result, '企微确认卡片已推送'));
}));

// 企微同步/回调日志（管理员）
wecomRoutes.get('/sync-logs', requireAuth, requireAdmin, (req, res) => {
  const limit = Math.min(200, Math.max(1, Number((req.query as { limit?: string }).limit) || 50));
  const rows = db.prepare('SELECT * FROM wecom_sync_logs ORDER BY created_at DESC LIMIT ?').all(limit) as Record<string, unknown>[];
  res.json(ok(rows.map((r) => ({
    id: r.id, target: r.target, targetId: r.target_id, direction: r.direction,
    status: r.status, error: r.error, retryCount: r.retry_count, createdAt: r.created_at,
  }))));
});
