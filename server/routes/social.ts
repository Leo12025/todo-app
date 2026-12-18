import { Router } from 'express';
import type { Request, Response } from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import { db, UPLOAD_DIR } from '../db.js';
import { actor as currentActor } from '../auth.js';
import type { ApiResponse } from '@shared/types';

export const social = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T): ApiResponse<T> => ({ code: 0, data, message: 'ok' });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });

// ---------- 附件上传 ----------
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).slice(0, 10);
    cb(null, `${uid()}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = /^(image\/|application\/pdf|text\/)/;
    cb(null, allowed.test(file.mimetype));
  },
});

social.post('/tasks/:id/attachments', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json(fail('未收到文件或类型不支持'));
  const task = db.prepare('SELECT id FROM tasks WHERE id=?').get(req.params.id);
  if (!task) {
    fs.unlinkSync(req.file.path);
    return res.status(404).json(fail('任务不存在', 404));
  }
  const id = uid();
  const ts = now();
  const me = currentActor(req);
  db.prepare(`INSERT INTO attachments (id,task_id,file_name,url,mime_type,size,uploaded_by,created_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    id, req.params.id, req.file.originalname, `/uploads/${req.file.filename}`,
    req.file.mimetype, req.file.size, me, ts,
  );
  db.prepare('INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(uid(), req.params.id, (db.prepare('SELECT project_id FROM tasks WHERE id=?').get(req.params.id) as { project_id: string }).project_id,
      me, 'ATTACHMENT_ADDED', JSON.stringify({ fileName: req.file.originalname }), ts);
  res.json(ok({ id, taskId: req.params.id, fileName: req.file.originalname, url: `/uploads/${req.file.filename}`,
    mimeType: req.file.mimetype, size: req.file.size, uploadedBy: me, createdAt: ts }));
});

social.delete('/attachments/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM attachments WHERE id=?').get(req.params.id) as { url: string } | undefined;
  if (!row) return res.status(404).json(fail('附件不存在', 404));
  const filePath = path.join(UPLOAD_DIR, path.basename(row.url));
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  db.prepare('DELETE FROM attachments WHERE id=?').run(req.params.id);
  res.json(ok({ id: req.params.id }));
});

// ---------- 会话 ----------
// 会话隔离：读写消息、标记已读都必须先确认调用者是会话成员
function assertMember(req: Request, res: Response, convId: string) {
  const conv = db.prepare('SELECT member_ids FROM conversations WHERE id=?').get(convId) as { member_ids: string } | undefined;
  if (!conv) { res.status(404).json(fail('会话不存在', 404)); return null; }
  let members: string[] = [];
  try { members = JSON.parse(conv.member_ids ?? '[]') as string[]; } catch { /* ignore */ }
  if (!members.includes(currentActor(req))) { res.status(403).json(fail('无权访问该会话', 403)); return null; }
  return members;
}

function mapConversation(r: Record<string, unknown>, me: string) {
  const last = db.prepare('SELECT content, sender_id, created_at FROM messages WHERE conversation_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(r.id) as { content: string; sender_id: string; created_at: string } | undefined;
  const read = db.prepare('SELECT last_read_at FROM conversation_reads WHERE conversation_id=? AND user_id=?')
    .get(r.id, me) as { last_read_at: string } | undefined;
  const unread = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND created_at>? AND sender_id<>?')
    .get(r.id, read?.last_read_at ?? '1970-01-01', me) as { n: number };
  return {
    id: r.id, type: r.type, name: r.name, memberIds: JSON.parse(r.member_ids as string),
    createdBy: r.created_by, createdAt: r.created_at, lastMessageAt: r.last_message_at,
    lastMessage: last?.content ?? '', unread: unread.n,
  };
}

social.get('/conversations', (req, res) => {
  const me = currentActor(req);
  const rows = db.prepare(`SELECT * FROM conversations WHERE member_ids LIKE ? ORDER BY last_message_at DESC`)
    .all(`%${me}%`) as Record<string, unknown>[];
  res.json(ok(rows.filter((r) => (JSON.parse(r.member_ids as string) as string[]).includes(me)).map((r) => mapConversation(r, me))));
});

social.post('/conversations', (req, res) => {
  const { type, name, memberIds } = req.body as { type: 'DIRECT' | 'GROUP'; name?: string; memberIds: string[] };
  if (!memberIds?.length) return res.status(400).json(fail('成员不能为空'));
  const me = currentActor(req);
  const members = [...new Set([...memberIds, me])];
  if (type === 'DIRECT') {
    if (members.length !== 2) return res.status(400).json(fail('一对一会话需要且仅需要两名成员'));
    const key = [...members].sort().join(':');
    const exists = db.prepare('SELECT * FROM conversations WHERE id=?').get(`dm:${key}`) as Record<string, unknown> | undefined;
    if (exists) return res.json(ok(mapConversation(exists, me)));
  }
  const id = type === 'DIRECT' ? `dm:${[...members].sort().join(':')}` : `g-${uid()}`;
  const ts = now();
  db.prepare('INSERT INTO conversations (id,type,name,member_ids,created_by,created_at,last_message_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, type, name ?? null, JSON.stringify(members), me, ts, ts);
  const row = db.prepare('SELECT * FROM conversations WHERE id=?').get(id) as Record<string, unknown>;
  res.json(ok(mapConversation(row, me)));
});

social.get('/conversations/:id/messages', (req, res) => {
  if (!assertMember(req, res, req.params.id)) return;
  const rows = db.prepare('SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at, rowid LIMIT 300')
    .all(req.params.id) as Record<string, unknown>[];
  res.json(ok(rows.map((r) => ({
    id: r.id, conversationId: r.conversation_id, senderId: r.sender_id,
    type: r.type, content: r.content, createdAt: r.created_at,
  }))));
});

social.post('/conversations/:id/messages', (req, res) => {
  const members = assertMember(req, res, req.params.id);
  if (!members) return;
  const { content } = req.body as { content: string };
  if (!content?.trim()) return res.status(400).json(fail('消息不能为空'));
  const id = uid(); const ts = now(); const me = currentActor(req);
  db.transaction(() => {
    db.prepare('INSERT INTO messages (id,conversation_id,sender_id,type,content,created_at) VALUES (?,?,?,?,?,?)')
      .run(id, req.params.id, me, 'TEXT', content.trim(), ts);
    db.prepare('UPDATE conversations SET last_message_at=? WHERE id=?').run(ts, req.params.id);
    for (const m of members) {
      if (m === me) continue;
      db.prepare('INSERT INTO inbox (id,user_id,type,conversation_id,payload,created_at) VALUES (?,?,?,?,?,?)')
        .run(uid(), m, 'MENTIONED', req.params.id, JSON.stringify({ content: content.trim().slice(0, 40) }), ts);
    }
  })();
  res.json(ok({ id, conversationId: req.params.id, senderId: me, type: 'TEXT', content: content.trim(), createdAt: ts }));
});

social.patch('/conversations/:id/read', (req, res) => {
  if (!assertMember(req, res, req.params.id)) return;
  db.prepare(`INSERT INTO conversation_reads (conversation_id,user_id,last_read_at) VALUES (?,?,?)
    ON CONFLICT(conversation_id,user_id) DO UPDATE SET last_read_at=excluded.last_read_at`)
    .run(req.params.id, currentActor(req), now());
  res.json(ok({ id: req.params.id }));
});
