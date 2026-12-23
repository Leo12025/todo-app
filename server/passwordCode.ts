import crypto from 'node:crypto';
import { db } from './db.js';
import { getConfig } from './config.js';
import { sendWeComAppMessage } from './wecomApi.js';

const CODE_TTL_SECONDS = 300;
const RESEND_SECONDS = 60;
const MAX_SEND_PER_DAY = 5;
const MAX_ATTEMPTS = 5;
const now = () => new Date().toISOString();
const uid = () => globalThis.crypto.randomUUID();

export type CodeSender = (wecomUserId: string, code: string) => Promise<{ ok: boolean; message?: string }>;

export function hashResetCode(userId: string, code: string): string {
  return crypto.createHash('sha256').update(`${userId}:${code}`).digest('hex');
}

async function defaultSender(wecomUserId: string, code: string): Promise<{ ok: boolean; message?: string }> {
  const config = getConfig();
  const n = config.notification;
  if (!n.wecomEnabled || !n.wecomCorpId || !n.wecomAgentId || !n.wecomSecret || n.wecomSecret === '******') {
    return { ok: false, message: '企微应用消息未配置，无法发送验证码' };
  }
  const r = await sendWeComAppMessage(config, wecomUserId, `【序点】修改密码验证码：${code}，5 分钟内有效。如非本人操作请忽略。`);
  try {
    db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
      VALUES (?,?,?,?,?,?,0,?)`).run(uid(), 'PASSWORD', wecomUserId, 'OUTBOUND', r.ok ? 'SUCCESS' : 'FAILED', r.errmsg ?? null, now());
  } catch (e) { console.error('[password-code] log failed:', e); }
  return r.ok ? { ok: true } : { ok: false, message: `企微发送验证码失败：${r.errmsg || `errcode ${r.errcode ?? '未知'}`}` };
}

/** 生成并通过企微应用消息发送改密验证码；发送成功才落库 */
export async function sendPasswordResetCode(userId: string, sender: CodeSender = defaultSender): Promise<{ ok: true; cooldownSeconds: number } | { ok: false; message: string; status?: number }> {
  const user = db.prepare('SELECT wecom_user_id FROM users WHERE id=?').get(userId) as { wecom_user_id: string | null } | undefined;
  if (!user?.wecom_user_id) return { ok: false, status: 400, message: '请先绑定企业微信，再通过企微验证码修改密码' };
  const ts = Date.now();
  const last = db.prepare('SELECT created_at FROM password_reset_codes WHERE user_id=? ORDER BY created_at DESC LIMIT 1')
    .get(userId) as { created_at: string } | undefined;
  if (last) {
    const elapsed = Math.floor((ts - new Date(last.created_at).getTime()) / 1000);
    if (elapsed < RESEND_SECONDS) {
      return { ok: false, status: 429, message: `发送过于频繁，请 ${RESEND_SECONDS - elapsed} 秒后再试` };
    }
  }
  const dayStart = new Date(ts - 86400000).toISOString();
  const sentToday = (db.prepare('SELECT COUNT(*) AS n FROM password_reset_codes WHERE user_id=? AND created_at>=?')
    .get(userId, dayStart) as { n: number }).n;
  if (sentToday >= MAX_SEND_PER_DAY) return { ok: false, status: 429, message: '今日验证码发送次数已达上限（5 次）' };

  const code = String(crypto.randomInt(100000, 1000000));
  const sent = await sender(user.wecom_user_id, code);
  if (!sent.ok) return { ok: false, status: 502, message: sent.message || '验证码发送失败' };
  const created = now();
  const expires = new Date(ts + CODE_TTL_SECONDS * 1000).toISOString();
  db.prepare('DELETE FROM password_reset_codes WHERE user_id=? AND expires_at < ?').run(userId, created);
  db.prepare(`INSERT INTO password_reset_codes (id,user_id,code_hash,created_at,expires_at) VALUES (?,?,?,?,?)`)
    .run(uid(), userId, hashResetCode(userId, code), created, expires);
  return { ok: true, cooldownSeconds: RESEND_SECONDS };
}

/** 校验并消费一次性验证码 */
export function verifyPasswordResetCode(userId: string, code: string): { ok: true } | { ok: false; message: string } {
  const row = db.prepare(`SELECT id, code_hash, attempts FROM password_reset_codes
    WHERE user_id=? AND used_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 1`)
    .get(userId, now()) as { id: string; code_hash: string; attempts: number } | undefined;
  if (!row) return { ok: false, message: '验证码不存在或已过期，请重新获取' };
  if (row.attempts >= MAX_ATTEMPTS) return { ok: false, message: '尝试次数过多，请重新获取验证码' };
  const expected = Buffer.from(row.code_hash, 'hex');
  const actual = Buffer.from(hashResetCode(userId, code), 'hex');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    db.prepare('UPDATE password_reset_codes SET attempts=attempts+1 WHERE id=?').run(row.id);
    return { ok: false, message: '验证码不正确' };
  }
  db.prepare('UPDATE password_reset_codes SET used_at=? WHERE id=?').run(now(), row.id);
  db.prepare('DELETE FROM password_reset_codes WHERE user_id=? AND used_at IS NULL').run(userId);
  return { ok: true };
}
