import { Router } from 'express';
import { db } from './db.js';
import { actor as currentActor } from './auth.js';
import type { ApiResponse, UnreadSummary } from '@shared/types';

// 私信提醒：DIRECT_MESSAGE 为新命名，MENTIONED 为历史数据兼容
export const DM_INBOX_TYPES = ['DIRECT_MESSAGE', 'MENTIONED'] as const;
export const DM_INBOX_TYPE_SQL = DM_INBOX_TYPES.map(() => '?').join(',');
// 同一会话在该窗口内的多条消息聚合为一条收件箱提醒，避免刷屏
export const DM_INBOX_WINDOW_MS = 30 * 60 * 1000;

export const messageCenter = Router();
const ok = <T>(data: T): ApiResponse<T> => ({ code: 0, data, message: 'ok' });

function memberIdsOf(raw: string): string[] {
  try { return JSON.parse(raw ?? '[]') as string[]; } catch { return []; }
}

/** 会话成员校验：历史通知不得指向当前用户已无权访问的会话 */
export function isConversationMember(conversationId: string, userId: string): boolean {
  const conv = db.prepare('SELECT member_ids FROM conversations WHERE id=?').get(conversationId) as { member_ids: string } | undefined;
  return !!conv && memberIdsOf(conv.member_ids).includes(userId);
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
  const notices = (db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE user_id=? AND is_read=0 AND conversation_id IS NULL').get(userId) as { n: number }).n;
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
