import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import { db, UPLOAD_DIR } from '../db.js';
import { actor as currentActor } from '../auth.js';
import { guardTaskWrite } from '../visibility.js';
import { DM_INBOX_TYPES, DM_INBOX_TYPE_SQL, DM_INBOX_WINDOW_MS, lastMessageOf, shouldNotify } from '../messageCenter.js';
import { safeJson } from '../pagination.js';
import type { ApiResponse } from '@shared/types';

export const social = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T): ApiResponse<T> => ({ code: 0, data, message: 'ok' });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });

/** 成员 ID JSON 兜底解析，脏数据不应打断会话列表 */
function parseIds(raw: unknown): string[] {
  const v = safeJson<unknown>(raw, []);
  return Array.isArray(v) ? v.map(String) : [];
}

// ---------- 附件上传 ----------
// 仅按文件头魔数识别类型，绝不信任客户端 MIME 或扩展名；拒绝 HTML/SVG 等可同源执行的内容
const FILE_KINDS: { ext: string; mime: string; match: (b: Buffer) => boolean }[] = [
  { ext: '.png', mime: 'image/png', match: (b) => b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: '.jpg', mime: 'image/jpeg', match: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: '.gif', mime: 'image/gif', match: (b) => b.length >= 6 && ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('ascii')) },
  { ext: '.webp', mime: 'image/webp', match: (b) => b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP' },
  { ext: '.pdf', mime: 'application/pdf', match: (b) => b.length >= 5 && b.subarray(0, 5).toString('ascii') === '%PDF-' },
  { ext: '.txt', mime: 'text/plain', match: (b) => !b.includes(0) && (() => { try { new TextDecoder('utf-8', { fatal: true }).decode(b); return true; } catch { return false; } })() },
];
const ALLOWED_EXTS = new Set(FILE_KINDS.map((k) => k.ext));

function detectFileKind(buf: Buffer) {
  if (!buf.length) return null;
  // 文本兜底放最后，避免把 HTML/SVG 等可执行文本当作 txt 之外的类型放行
  return FILE_KINDS.find((k) => k.match(buf)) ?? null;
}

// 鉴权必须在文件落盘之前完成，避免未授权用户借上传接口打满磁盘
const guardAttachmentTask = (req: Request, res: Response, next: NextFunction) => {
  const found = guardTaskWrite(req, res, req.params.id);
  if (!found) return;
  res.locals.attachmentProjectId = found.project.id;
  next();
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, ALLOWED_EXTS.has(ext));
  },
});

social.post('/tasks/:id/attachments', guardAttachmentTask, upload.single('file'), (req, res) => {
  const file = req.file;
  if (!file) return res.status(400).json(fail('未收到文件或类型不支持'));
  const ext = path.extname(file.originalname).toLowerCase();
  const kind = detectFileKind(file.buffer);
  if (!kind || kind.ext === '.txt' && ext !== '.txt' && ext !== '.md' && ext !== '.csv' && ext !== '.json') {
    return res.status(400).json(fail('文件内容与扩展名不符或类型不支持（仅支持 PNG/JPEG/GIF/WebP/PDF/TXT）'));
  }
  if (kind.ext !== '.txt' && kind.ext !== ext.replace('.jpeg', '.jpg')) {
    return res.status(400).json(fail('文件内容与扩展名不符'));
  }
  const id = uid();
  const fileName = `${id}${kind.ext}`;
  const filePath = path.join(UPLOAD_DIR, fileName);
  const url = `/uploads/${fileName}`;
  const ts = now();
  const me = currentActor(req);
  try {
    fs.writeFileSync(filePath, file.buffer);
    db.transaction(() => {
      db.prepare(`INSERT INTO attachments (id,task_id,file_name,url,mime_type,size,uploaded_by,created_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(
        id, req.params.id, file.originalname, url, kind.mime, file.size, me, ts,
      );
      db.prepare('INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(uid(), req.params.id, res.locals.attachmentProjectId as string, me, 'ATTACHMENT_ADDED', JSON.stringify({ fileName: file.originalname }), ts);
    })();
  } catch (e) {
    try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch { /* ignore */ }
    throw e;
  }
  res.json(ok({ id, taskId: req.params.id, fileName: file.originalname, url,
    mimeType: kind.mime, size: file.size, uploadedBy: me, createdAt: ts }));
});

social.delete('/attachments/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM attachments WHERE id=?').get(req.params.id) as { url: string; task_id: string } | undefined;
  if (!row) return res.status(404).json(fail('附件不存在', 404));
  if (!guardTaskWrite(req, res, row.task_id)) return;
  const versions = db.prepare('SELECT url FROM attachment_versions WHERE attachment_id=?').all(req.params.id) as { url: string }[];
  const files = [row.url, ...versions.map((v) => v.url)].map((u) => path.join(UPLOAD_DIR, path.basename(u)));
  db.transaction(() => {
    db.prepare('DELETE FROM attachment_versions WHERE attachment_id=?').run(req.params.id);
    db.prepare('DELETE FROM attachments WHERE id=?').run(req.params.id);
  })();
  for (const f of files) { try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch { /* ignore */ } }
  res.json(ok({ id: req.params.id }));
});

// ---------- 会话 ----------
// 会话隔离：读写消息、标记已读都必须先确认调用者是会话成员
function assertMember(req: Request, res: Response, convId: string) {
  const conv = db.prepare('SELECT member_ids FROM conversations WHERE id=?').get(convId) as { member_ids: string } | undefined;
  if (!conv) { res.status(404).json(fail('会话不存在', 404)); return null; }
  const members = parseIds(conv.member_ids);
  if (!members.includes(currentActor(req))) { res.status(403).json(fail('无权访问该会话', 403)); return null; }
  return members;
}

type ConversationCtx = { last: Map<string, string>; unread: Map<string, number> };

/** 一次性批量预取末条消息与未读数，取代每条会话 3 次查询 */
function conversationCtx(ids: string[], me: string): ConversationCtx {
  const ctx: ConversationCtx = { last: new Map(), unread: new Map() };
  const unique = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 400) {
    const chunk = unique.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(',');
    const lastRows = db.prepare(`SELECT conversation_id, content FROM (
        SELECT conversation_id, content, ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY created_at DESC, rowid DESC) AS rn
        FROM messages WHERE conversation_id IN (${ph})) WHERE rn=1`).all(...chunk) as { conversation_id: string; content: string }[];
    for (const r of lastRows) ctx.last.set(r.conversation_id, r.content);
    const unreadRows = db.prepare(`SELECT m.conversation_id, COUNT(*) AS n FROM messages m
      LEFT JOIN conversation_reads cr ON cr.conversation_id=m.conversation_id AND cr.user_id=?
      WHERE m.conversation_id IN (${ph}) AND m.sender_id<>? AND m.created_at>COALESCE(cr.last_read_at, '1970-01-01')
      GROUP BY m.conversation_id`).all(me, me, ...chunk) as { conversation_id: string; n: number }[];
    for (const r of unreadRows) ctx.unread.set(r.conversation_id, r.n);
  }
  return ctx;
}

function mapConversation(r: Record<string, unknown>, me: string, ctx: ConversationCtx = conversationCtx([String(r.id)], me)) {
  return {
    id: r.id, type: r.type, name: r.name, memberIds: parseIds(r.member_ids),
    createdBy: r.created_by, createdAt: r.created_at, lastMessageAt: r.last_message_at,
    lastMessage: ctx.last.get(String(r.id)) ?? '', unread: ctx.unread.get(String(r.id)) ?? 0,
  };
}

social.get('/conversations', (req, res) => {
  const me = currentActor(req);
  const rows = db.prepare(`SELECT * FROM conversations WHERE member_ids LIKE ? ORDER BY last_message_at DESC LIMIT 200`)
    .all(`%${me}%`) as Record<string, unknown>[];
  const visible = rows.filter((r) => parseIds(r.member_ids).includes(me));
  const ctx = conversationCtx(visible.map((r) => String(r.id)), me);
  res.json(ok(visible.map((r) => mapConversation(r, me, ctx))));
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
  const id = uid();
  // 时间戳必须严格晚于上一条消息与所有已读水位线，否则同一毫秒内的新消息会被误判为已读
  const prevTs = lastMessageOf(req.params.id)?.created_at ?? '';
  const readTs = (db.prepare('SELECT MAX(last_read_at) AS t FROM conversation_reads WHERE conversation_id=?')
    .get(req.params.id) as { t: string | null }).t ?? '';
  let ts = now();
  for (const t of [prevTs, readTs]) {
    if (t && t >= ts) ts = new Date(Date.parse(t) + 1).toISOString();
  }
  const me = currentActor(req);
  // 同一会话、同一窗口内只保留一条收件箱提醒（更新为未读并刷新时间），payload 只存会话指针
  const windowStart = new Date(Date.parse(ts) - DM_INBOX_WINDOW_MS).toISOString();
  const findNotice = db.prepare(`SELECT id FROM inbox WHERE user_id=? AND type IN (${DM_INBOX_TYPE_SQL}) AND conversation_id=? AND created_at>=? ORDER BY created_at DESC LIMIT 1`);
  const insertNotice = db.prepare('INSERT INTO inbox (id,user_id,type,conversation_id,payload,created_at) VALUES (?,?,?,?,?,?)');
  const touchNotice = db.prepare("UPDATE inbox SET is_read=0, created_at=?, payload='{}' WHERE id=?");
  db.transaction(() => {
    db.prepare('INSERT INTO messages (id,conversation_id,sender_id,type,content,created_at) VALUES (?,?,?,?,?,?)')
      .run(id, req.params.id, me, 'TEXT', content.trim(), ts);
    db.prepare('UPDATE conversations SET last_message_at=? WHERE id=?').run(ts, req.params.id);
    for (const m of members) {
      if (m === me || !shouldNotify(m, 'DIRECT_MESSAGE', 'inbox')) continue;
      const existing = findNotice.get(m, ...DM_INBOX_TYPES, req.params.id, windowStart) as { id: string } | undefined;
      if (existing) touchNotice.run(ts, existing.id);
      else insertNotice.run(uid(), m, 'DIRECT_MESSAGE', req.params.id, '{}', ts);
    }
  })();
  res.json(ok({ id, conversationId: req.params.id, senderId: me, type: 'TEXT', content: content.trim(), createdAt: ts }));
});

social.patch('/conversations/:id/read', (req, res) => {
  if (!assertMember(req, res, req.params.id)) return;
  const me = currentActor(req);
  db.transaction(() => {
    db.prepare(`INSERT INTO conversation_reads (conversation_id,user_id,last_read_at) VALUES (?,?,?)
      ON CONFLICT(conversation_id,user_id) DO UPDATE SET last_read_at=excluded.last_read_at`)
      .run(req.params.id, me, now());
    // 会话已读后同步清掉指向该会话的收件箱提醒，避免两套未读数打架
    db.prepare(`UPDATE inbox SET is_read=1 WHERE user_id=? AND conversation_id=? AND type IN (${DM_INBOX_TYPE_SQL})`)
      .run(me, req.params.id, ...DM_INBOX_TYPES);
  })();
  res.json(ok({ id: req.params.id }));
});
