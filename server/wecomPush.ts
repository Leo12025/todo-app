import { db } from './db.js';
import { getConfig } from './config.js';
import { PUBLIC_BASE_URL } from './env.js';
import { sendWeComAppMessage } from './wecomApi.js';
import { shouldNotify } from './messageCenter.js';
import { buildWeComWebhookMessage, type WeComMessageContext } from './wecomMessages.js';

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
function log(target: string, targetId: string, status: string, error?: string) {
  try {
    db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
      VALUES (?,?,?,?,?,?,0,?)`).run(uid(), target, targetId, 'OUTBOUND', status, error ?? null, now());
  } catch (e) { console.error('[wecom] log failed:', e); }
}

/** 统一企微推送：应用消息发给所有已绑定成员 + 群机器人 Webhook（含 SSRF 防护）
 *  传入 type 时按每个成员的企微渠道偏好（渠道开关/静音类型/免打扰时段）过滤应用消息；
 *  群机器人为群发通知，不受个人偏好影响。 */
export async function pushWecom(text: string, ctx: WeComMessageContext = {}, type?: string) {
  const config = getConfig();
  if (!config.notification.wecomEnabled) return false;
  let sent = false;
  const n = config.notification;
  if (n.wecomCorpId && n.wecomAgentId && n.wecomSecret && n.wecomSecret !== '******') {
    const users = (db.prepare(`SELECT id, wecom_user_id FROM users WHERE wecom_user_id IS NOT NULL AND wecom_user_id<>''`)
      .all() as { id: string; wecom_user_id: string }[])
      .filter((u) => !type || shouldNotify(u.id, type, 'wecom'))
      .map((u) => u.wecom_user_id);
    if (users.length) {
      const result = await sendWeComAppMessage(config, users.join('|'), text, ctx);
      log('REMINDER', 'app', result.ok ? 'SUCCESS' : 'FAILED', result.ok ? undefined : result.errmsg ?? `errcode ${result.errcode ?? 'unknown'}`);
      sent = sent || result.ok;
    }
  }
  if (n.groupRobotWebhook && n.groupRobotWebhook !== '******') {
    try {
      const u = new URL(n.groupRobotWebhook);
      if (u.protocol !== 'https:' || u.hostname !== 'qyapi.weixin.qq.com' || u.pathname !== '/cgi-bin/webhook/send') {
        log('REMINDER', 'webhook', 'FAILED', 'Webhook 地址不受信任');
      } else {
        const res = await fetch(n.groupRobotWebhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildWeComWebhookMessage(config, text, ctx)),
          redirect: 'manual',
          signal: AbortSignal.timeout(5000),
        });
        const ok = res.ok;
        log('REMINDER', 'webhook', ok ? 'SUCCESS' : 'FAILED', ok ? undefined : `HTTP ${res.status}`);
        sent = sent || ok;
      }
    } catch (e) { log('REMINDER', 'webhook', 'FAILED', e instanceof Error ? e.message : 'unknown'); }
  }
  if (!sent) console.warn('[wecom] no channel succeeded:', text.slice(0, 80));
  return sent;
}

export function reportDeepLink(type: 'day' | 'week' | 'month') {
  return `${PUBLIC_BASE_URL}/?view=reports&period=${type}`;
}
