import { Router } from 'express';
import { db } from './db.js';
import { actor as currentActor } from './auth.js';
import { businessClock } from './env.js';
import { safeJson } from './pagination.js';
import { canViewTask, projectRow, visibleTaskProjectWhere, visibleTaskWhere } from './visibility.js';
import type { AuthUser } from './auth.js';
import type { ApiResponse, NotificationPreferences, UnreadSummary } from '@shared/types';

// 私信提醒：DIRECT_MESSAGE 为新命名，MENTIONED 为历史数据兼容
export const DM_INBOX_TYPES = ['DIRECT_MESSAGE', 'MENTIONED'] as const;
export const DM_INBOX_TYPE_SQL = DM_INBOX_TYPES.map(() => '?').join(',');
// 同一会话在该窗口内的多条消息聚合为一条收件箱提醒，避免刷屏
export const DM_INBOX_WINDOW_MS = 30 * 60 * 1000;

export const messageCenter = Router();
const ok = <T>(data: T): ApiResponse<T> => ({ code: 0, data, message: 'ok' });
const now = () => new Date().toISOString();

// ---------- 个人通知偏好 ----------
export const HH_MM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  channels: { inbox: true, wecom: true },
  mutedTypes: [],
  quietHours: null,
};

export function validClock(value: unknown): value is string {
  return typeof value === 'string' && HH_MM_RE.test(value);
}

function validQuietHours(raw: unknown): { start: string; end: string } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { start, end } = raw as Record<string, unknown>;
  return validClock(start) && validClock(end) ? { start, end } : null;
}

/** 读取个人通知偏好；无记录或脏 JSON 一律回退默认值，不让单条坏数据影响提醒 */
export function notificationPreferences(userId: string): NotificationPreferences {
  const row = db.prepare('SELECT channels, muted_types, quiet_hours FROM user_notification_preferences WHERE user_id=?')
    .get(userId) as { channels: string; muted_types: string; quiet_hours: string | null } | undefined;
  if (!row) return {
    channels: { ...DEFAULT_NOTIFICATION_PREFERENCES.channels }, mutedTypes: [], quietHours: null,
  };
  const channels = safeJson<Record<string, unknown>>(row.channels, {});
  const muted = safeJson<unknown>(row.muted_types, []);
  return {
    channels: { inbox: channels.inbox !== false, wecom: channels.wecom !== false },
    mutedTypes: Array.isArray(muted) ? muted.filter((t): t is string => typeof t === 'string') : [],
    quietHours: validQuietHours(safeJson<unknown>(row.quiet_hours ?? 'null', null)),
  };
}

/**
 * 是否允许向该用户推送指定类型的提醒：渠道开关 + 免打扰类型 + 免打扰时段（支持跨夜）。
 * 默认渠道为 inbox；企微渠道由调用方传 'wecom' 自行判断。start===end 视为不开启免打扰。
 */
export function shouldNotify(userId: string, type: string, channel: 'inbox' | 'wecom' = 'inbox'): boolean {
  const pref = notificationPreferences(userId);
  if (!pref.channels[channel]) return false;
  if (pref.mutedTypes.includes(type)) return false;
  const quiet = pref.quietHours;
  if (!quiet || quiet.start === quiet.end) return true;
  const clock = businessClock();
  const inQuiet = quiet.start < quiet.end
    ? clock >= quiet.start && clock < quiet.end
    : clock >= quiet.start || clock < quiet.end;
  return !inQuiet;
}

function authUserOf(userId: string): AuthUser | null {
  return (db.prepare('SELECT id, name, role, wecom_user_id FROM users WHERE id=?').get(userId) as AuthUser | undefined) ?? null;
}

/** 收件箱提醒统一写入口：不该收的提醒直接跳过，返回是否真的落库 */
export function writeInboxReminder(userId: string, type: string, taskId: string | null, payload: object): boolean {
  if (!shouldNotify(userId, type)) return false;
  // 收件人看不到该任务时，不写入含任务标题/内容的提醒，避免借通知泄露敏感任务
  if (taskId) {
    const task = db.prepare('SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL').get(taskId) as Record<string, unknown> | undefined;
    if (task) {
      const u = authUserOf(userId);
      const p = projectRow(task.project_id as string);
      if (!u || !p || !canViewTask(u, task, p)) return false;
    }
  }
  db.prepare('INSERT INTO inbox (id,user_id,type,task_id,payload,created_at) VALUES (?,?,?,?,?,?)')
    .run(globalThis.crypto.randomUUID(), userId, type, taskId, JSON.stringify(payload), new Date().toISOString());
  return true;
}

function memberIdsOf(raw: string): string[] {
  try { return JSON.parse(raw ?? '[]') as string[]; } catch { return []; }
}

/** 会话成员校验：历史通知不得指向当前用户已无权访问的会话 */
export function isConversationMember(conversationId: string, userId: string): boolean {
  const conv = db.prepare('SELECT member_ids FROM conversations WHERE id=?').get(conversationId) as { member_ids: string } | undefined;
  return !!conv && memberIdsOf(conv.member_ids).includes(userId);
}

/**
 * 会话统一创建入口：一对一用排序成员拼确定性 id（自动去重），群聊用随机 id。
 * 供 /conversations 与日程「一键建群聊」共用，避免两处 SQL 口径漂移。
 */
export function createConversation(userId: string, input: { type: 'DIRECT' | 'GROUP'; name?: string; memberIds: string[] }): Record<string, unknown> {
  const me = userId;
  const members = [...new Set([...input.memberIds.filter((x): x is string => typeof x === 'string' && !!x), me])];
  const ts = now();
  const id = input.type === 'DIRECT' ? `dm:${[...members].sort().join(':')}` : `g-${globalThis.crypto.randomUUID()}`;
  const exists = input.type === 'DIRECT'
    ? db.prepare('SELECT * FROM conversations WHERE id=?').get(id) as Record<string, unknown> | undefined
    : undefined;
  if (exists) return exists;
  db.prepare('INSERT INTO conversations (id,type,name,member_ids,created_by,created_at,last_message_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, input.type, input.name ?? null, JSON.stringify(members), me, ts, ts);
  return db.prepare('SELECT * FROM conversations WHERE id=?').get(id) as Record<string, unknown>;
}

export function lastMessageOf(conversationId: string) {
  return db.prepare('SELECT content, sender_id, created_at FROM messages WHERE conversation_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(conversationId) as { content: string; sender_id: string; created_at: string } | undefined;
}

/** 私信提醒只存会话指针，正文在读取时从 messages 富化，避免同一内容存两份 */
export function dmInboxPayload(conversationId: string): Record<string, string> {
  const last = lastMessageOf(conversationId);
  return last ? { content: last.content.slice(0, 40), senderId: last.sender_id } : {};
}

/** 统一未读口径：通知未读 + 会话未读（与 /conversations 的水位线算法一致） */
export function computeUnread(userId: string): UnreadSummary {
  const user = authUserOf(userId);
  let visibleSql = '';
  let visibleParams: string[] = [];
  if (user) {
    const vp = visibleTaskProjectWhere(user, 'it');
    const vt = visibleTaskWhere(user, 'it');
    visibleSql = ` AND (i.task_id IS NULL OR i.task_id='' OR EXISTS (SELECT 1 FROM tasks it
      WHERE it.id=i.task_id AND it.deleted_at IS NULL${vp.sql}${vt.sql}))`;
    visibleParams = [...vp.params, ...vt.params];
  }
  const notices = (db.prepare(`SELECT COUNT(*) AS n FROM inbox i
    WHERE i.user_id=? AND i.is_read=0 AND i.conversation_id IS NULL${visibleSql}`)
    .get(userId, ...visibleParams) as { n: number }).n;
  const rows = db.prepare('SELECT id, member_ids FROM conversations WHERE member_ids LIKE ?').all(`%${userId}%`) as { id: string; member_ids: string }[];
  const readStmt = db.prepare('SELECT last_read_at FROM conversation_reads WHERE conversation_id=? AND user_id=?');
  const countStmt = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND created_at>? AND sender_id<>?');
  let chats = 0;
  for (const row of rows) {
    if (!memberIdsOf(row.member_ids).includes(userId)) continue;
    const read = readStmt.get(row.id, userId) as { last_read_at: string } | undefined;
    chats += (countStmt.get(row.id, read?.last_read_at ?? '1970-01-01', userId) as { n: number }).n;
  }
  return { notices, chats, total: notices + chats };
}

messageCenter.get('/message-center/unread', (req, res) => {
  res.json(ok(computeUnread(currentActor(req))));
});
