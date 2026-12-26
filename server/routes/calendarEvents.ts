import { Router, type Request, type Response } from 'express';
import { db } from '../db.js';
import { businessToday } from '../env.js';
import { validDate, userExists } from '../validation.js';
import { addCalendarDays } from '@shared/datePhrase';
import { publish } from '../events.js';
import { isConversationMember } from '../messageCenter.js';
import { listNotes } from '../notes.js';
import { visibleTaskProjectWhere, visibleTaskWhere } from '../visibility.js';
import {
  MAX_EVENT_LINKS, createEventConversation, createEventNote, eventLinksFor,
  linkedEvents, recordLinkActivity, replaceEventLinks, validateEventLinks, isLinkKind,
} from '../eventLinks.js';
import type { ApiResponse, CalendarEvent, CalendarEventAttendee, CalendarEventColor, CalendarEventInput, CalendarLinkInput, CalendarLinkKind, EventResponse } from '@shared/types';

export const calendarEvents = Router();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });
const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();

export const EVENT_COLORS: readonly CalendarEventColor[] = ['blue', 'purple', 'amber', 'green', 'pink', 'teal'];
export const EVENT_RESPONSES: readonly EventResponse[] = ['pending', 'accepted', 'tentative', 'declined'];
const MINUTES_PER_DAY = 1440;
/** 单次查询的最大跨度，防止 ?from=0000-01-01&to=9999-12-31 全表扫描 */
const MAX_RANGE_DAYS = 370;

interface EventRow {
  id: string; title: string; description: string; date: string;
  start_minute: number; end_minute: number; location: string; color: string;
  organizer_id: string; organizer_name: string; created_at: string; updated_at: string;
}
interface AttendeeRow {
  event_id: string; user_id: string; name: string; response: string; responded_at: string | null;
}

function isColor(v: unknown): v is CalendarEventColor {
  return typeof v === 'string' && EVENT_COLORS.includes(v as CalendarEventColor);
}
function isResponse(v: unknown): v is EventResponse {
  return typeof v === 'string' && EVENT_RESPONSES.includes(v as EventResponse);
}
function isMinute(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MINUTES_PER_DAY;
}
function text(p: Record<string, unknown>, key: 'description' | 'location', max: number): string | null {
  if (!(key in p)) return null;
  const v = p[key];
  if (typeof v !== 'string' || v.length > max) return `${key === 'description' ? '备注' : '地点'}格式无效或超过 ${max} 字`;
  return null;
}

/** 日程字段统一校验；partial 用于 PATCH，只校验出现的字段 */
export function validateEventInput(body: unknown, opts: { partial?: boolean } = {}): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '日程参数格式无效';
  const p = body as Record<string, unknown>;
  const required = !opts.partial;
  if ('title' in p || required) {
    if (typeof p.title !== 'string' || !p.title.trim()) return '日程标题不能为空';
    if (p.title.trim().length > 200) return '日程标题不能超过 200 字';
  }
  for (const [key, max] of [['description', 2000], ['location', 200]] as const) {
    const err = text(p, key, max);
    if (err) return err;
  }
  if ('date' in p || required) {
    if (!validDate(p.date)) return '日程日期格式应为 YYYY-MM-DD';
  }
  if ('startMinute' in p && !isMinute(p.startMinute)) return '开始时间无效';
  if ('endMinute' in p && !isMinute(p.endMinute)) return '结束时间无效';
  if (required) {
    if (!('startMinute' in p) || !('endMinute' in p)) return '开始与结束时间必填';
  }
  const start = 'startMinute' in p ? Number(p.startMinute) : NaN;
  const end = 'endMinute' in p ? Number(p.endMinute) : NaN;
  if (Number.isFinite(start) && Number.isFinite(end) && !(start < end)) return '结束时间必须晚于开始时间';
  if ('color' in p && !isColor(p.color)) return '日程颜色无效';
  if ('attendeeIds' in p || required) {
    const ids = p.attendeeIds;
    if (!Array.isArray(ids) || ids.length > 50 || ids.some((id) => !userExists(id))) return '参与人最多 50 人且必须存在';
  }
  return null;
}

function eventRow(id: string): EventRow | undefined {
  return db.prepare(`SELECT e.*, u.name AS organizer_name FROM calendar_events e
    JOIN users u ON u.id = e.organizer_id WHERE e.id = ?`).get(id) as EventRow | undefined;
}
function canRespond(userId: string, eventId: string): boolean {
  return !!db.prepare('SELECT 1 FROM calendar_event_attendees WHERE event_id=? AND user_id=?').get(eventId, userId);
}
function guardEvent(req: Request, res: Response, id: string, write = false): EventRow | null {
  const row = eventRow(id);
  if (!row) { res.status(404).json(fail('日程不存在', 404)); return null; }
  if (write) {
    if (row.organizer_id !== req.authUser!.id) { res.status(403).json(fail('只有组织者可以修改日程', 403)); return null; }
  } else if (row.organizer_id !== req.authUser!.id && !canRespond(req.authUser!.id, id)) {
    res.status(403).json(fail('无权查看该日程', 403)); return null;
  }
  return row;
}
/** 组装带参与人回复与当前用户视角的日程对象 */
export function hydrateEvent(row: EventRow, userId: string): CalendarEvent {
  const rows = db.prepare(`SELECT a.event_id, a.user_id, u.name, a.response, a.responded_at
    FROM calendar_event_attendees a JOIN users u ON u.id = a.user_id WHERE a.event_id = ? ORDER BY u.name`)
    .all(row.id) as AttendeeRow[];
  const attendees: CalendarEventAttendee[] = rows.map((a) => ({
    userId: a.user_id, name: a.name,
    response: isResponse(a.response) ? a.response : 'pending', respondedAt: a.responded_at,
  }));
  return {
    id: row.id, title: row.title, description: row.description, date: row.date,
    startMinute: row.start_minute, endMinute: row.end_minute, location: row.location,
    color: isColor(row.color) ? row.color : 'blue',
    organizerId: row.organizer_id, organizerName: row.organizer_name,
    attendees, myResponse: attendees.find((a) => a.userId === userId)?.response ?? 'pending',
    canManage: row.organizer_id === userId, links: eventLinksFor(userId, row.id),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** 我的日程：仅组织者与受邀参与人可见，按日期范围过滤（与任务可见性互不干扰） */
export function queryCalendarEvents(userId: string, from: string, to: string): CalendarEvent[] {
  const rows = db.prepare(`SELECT e.*, u.name AS organizer_name FROM calendar_events e
    JOIN users u ON u.id = e.organizer_id
    WHERE e.date BETWEEN ? AND ? AND (e.organizer_id = ? OR EXISTS (
      SELECT 1 FROM calendar_event_attendees a WHERE a.event_id = e.id AND a.user_id = ?))
    ORDER BY e.date, e.start_minute, e.title`).all(from, to, userId, userId) as EventRow[];
  return rows.map((r) => hydrateEvent(r, userId));
}

/** 替换参与人：保留已有回复，新增者置为待答复，组织者始终为已接受 */
function setAttendees(eventId: string, organizerId: string, ids: string[], at: string) {
  const keep = new Set([...ids, organizerId]);
  const existing = db.prepare('SELECT user_id FROM calendar_event_attendees WHERE event_id=?').all(eventId) as { user_id: string }[];
  const remove = db.prepare('DELETE FROM calendar_event_attendees WHERE event_id=? AND user_id=?');
  for (const r of existing) if (!keep.has(r.user_id)) remove.run(eventId, r.user_id);
  const add = db.prepare(`INSERT INTO calendar_event_attendees (event_id,user_id,response,responded_at)
    VALUES (?,?,?,?) ON CONFLICT(event_id,user_id) DO NOTHING`);
  for (const id of keep) add.run(eventId, id, id === organizerId ? 'accepted' : 'pending', id === organizerId ? at : null);
}

calendarEvents.get('/calendar/events', (req, res) => {
  const q = req.query as { from?: string; to?: string };
  const today = businessToday();
  const from = q.from && validDate(q.from) ? q.from : addCalendarDays(today, -31);
  const to = q.to && validDate(q.to) ? q.to : addCalendarDays(today, 31);
  if (to < from) return res.status(400).json(fail('结束日期不能早于开始日期', 400));
  const capped = to > addCalendarDays(from, MAX_RANGE_DAYS) ? addCalendarDays(from, MAX_RANGE_DAYS) : to;
  res.json(ok({ today, items: queryCalendarEvents(req.authUser!.id, from, capped) }));
});

calendarEvents.post('/calendar/events', (req, res) => {
  const err = validateEventInput(req.body);
  if (err) return res.status(400).json(fail(err, 400));
  const p = req.body as CalendarEventInput;
  const { links, error: linkErr } = validateEventLinks(req.authUser!.id, p.links);
  if (linkErr) return res.status(400).json(fail(linkErr, 400));
  const id = uid();
  const at = now();
  const me = req.authUser!.id;
  db.transaction(() => {
    db.prepare(`INSERT INTO calendar_events
      (id,title,description,date,start_minute,end_minute,location,color,organizer_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, p.title.trim(), p.description ?? '', p.date, p.startMinute, p.endMinute,
        p.location ?? '', p.color ?? 'blue', me, at, at);
    setAttendees(id, me, [...new Set(p.attendeeIds)], at);
    if (links.length) replaceEventLinks(me, id, links);
  })();
  const created = hydrateEvent(eventRow(id)!, me);
  if (links.length) recordLinkActivity(me, created, 'create', links);
  res.json(ok(created, '日程已创建，邀请已发出'));
});

// ---------- 日程关联（任务 / 笔记 / 会话） ----------
export interface CalendarLinkTarget {
  kind: CalendarLinkKind;
  refId: string;
  title: string;
  subtitle: string;
}

/** 关联选择器数据源：只返回当前用户可见的目标，避免借搜索探测私密数据 */
calendarEvents.get('/calendar/link-targets', (req, res) => {
  const q = req.query as { kind?: string; q?: string };
  if (!isLinkKind(q.kind)) return res.status(400).json(fail('关联类型无效', 400));
  const user = req.authUser!;
  const search = typeof q.q === 'string' ? q.q.trim().slice(0, 50) : '';
  const like = `%${search}%`;
  let items: CalendarLinkTarget[] = [];
  if (q.kind === 'task') {
    const vp = visibleTaskProjectWhere(user, 't');
    const vt = visibleTaskWhere(user, 't');
    const rows = db.prepare(`SELECT t.id,t.code,t.title,p.name AS project_name FROM tasks t
      JOIN projects p ON p.id=t.project_id
      WHERE t.archived=0 AND t.deleted_at IS NULL${vp.sql}${vt.sql} AND (t.title LIKE ? OR t.code LIKE ?)
      ORDER BY t.updated_at DESC LIMIT 20`).all(...vp.params, ...vt.params, like, like) as
      { id: string; code: string; title: string; project_name: string }[];
    items = rows.map((r) => ({ kind: 'task' as const, refId: r.id, title: r.title, subtitle: `${r.code} · ${r.project_name}` }));
  } else if (q.kind === 'note') {
    items = listNotes(user, { q: search, limit: 20 }).map((n) => ({
      kind: 'note' as const, refId: n.id, title: n.title,
      subtitle: n.projectName ? `项目笔记 · ${n.projectName}` : '个人笔记',
    }));
  } else {
    const rows = db.prepare('SELECT id,type,name FROM conversations WHERE member_ids LIKE ? AND (name LIKE ? OR id LIKE ?) ORDER BY last_message_at DESC LIMIT 50')
      .all(`%${user.id}%`, like, like) as { id: string; type: string; name: string | null }[];
    items = rows.filter((r) => isConversationMember(r.id, user.id)).slice(0, 20).map((r) => ({
      kind: 'conversation' as const, refId: r.id, title: r.name || (r.type === 'GROUP' ? '群聊' : '一对一会话'),
      subtitle: r.type === 'GROUP' ? '群聊' : '私信',
    }));
  }
  res.json(ok({ items }));
});

/** 反向查询：任务详情、笔记编辑器、会话头部展示「相关日程」 */
calendarEvents.get('/calendar/events/links', (req, res) => {
  const q = req.query as { kind?: string; refId?: string };
  if (!isLinkKind(q.kind) || typeof q.refId !== 'string' || !q.refId || q.refId.length > 200) {
    return res.status(400).json(fail('关联类型或目标无效', 400));
  }
  res.json(ok({ items: linkedEvents(req.authUser!.id, q.kind, q.refId) }));
});

/** 全量替换链接：仅组织者，逐个目标按本人权限校验 */
calendarEvents.put('/calendar/events/:id/links', (req, res) => {
  const row = guardEvent(req, res, req.params.id, true);
  if (!row) return;
  const { links, error } = validateEventLinks(req.authUser!.id, (req.body as { links?: unknown } | undefined)?.links);
  if (error) return res.status(400).json(fail(error, 400));
  const me = req.authUser!.id;
  db.transaction(() => {
    replaceEventLinks(me, row.id, links);
    db.prepare('UPDATE calendar_events SET updated_at=? WHERE id=?').run(now(), row.id);
  })();
  const event = hydrateEvent(eventRow(row.id)!, me);
  recordLinkActivity(me, event, 'replace', links);
  res.json(ok(event, '关联已更新'));
});

/** 一键为本次日程建临时群聊（成员=参与人），并自动关联 */
calendarEvents.post('/calendar/events/:id/links/conversation', (req, res) => {
  const row = guardEvent(req, res, req.params.id, true);
  if (!row) return;
  const me = req.authUser!.id;
  const event = hydrateEvent(row, me);
  if (event.links.length >= MAX_EVENT_LINKS) return res.status(400).json(fail(`单个日程最多关联 ${MAX_EVENT_LINKS} 项`, 400));
  const name = (req.body as { name?: unknown } | undefined)?.name;
  const link = createEventConversation(me, event, typeof name === 'string' ? name : undefined);
  const updated = hydrateEvent(eventRow(row.id)!, me);
  recordLinkActivity(me, updated, 'conversation', [link]);
  // 会话属消息域，显式广播让消息中心会话列表即时刷新
  publish('message', 'POST /calendar/events/:id/links/conversation', { conversationId: link.refId }, event.attendees.map((a) => a.userId));
  res.json(ok(updated, '已创建讨论群并关联'));
});

/** 一键生成会议纪要并关联（有可写项目任务时建项目笔记，否则个人笔记） */
calendarEvents.post('/calendar/events/:id/links/note', (req, res) => {
  const row = guardEvent(req, res, req.params.id, true);
  if (!row) return;
  const me = req.authUser!.id;
  const event = hydrateEvent(row, me);
  if (event.links.length >= MAX_EVENT_LINKS) return res.status(400).json(fail(`单个日程最多关联 ${MAX_EVENT_LINKS} 项`, 400));
  let link: CalendarLinkInput;
  try { link = createEventNote(req.authUser!, event); }
  catch (e) { return res.status(400).json(fail(e instanceof Error ? e.message : '创建纪要失败', 400)); }
  const updated = hydrateEvent(eventRow(row.id)!, me);
  recordLinkActivity(me, updated, 'note', [link]);
  res.json(ok(updated, '已生成会议纪要并关联'));
});

calendarEvents.patch('/calendar/events/:id', (req, res) => {
  const row = guardEvent(req, res, req.params.id, true);
  if (!row) return;
  const err = validateEventInput(req.body, { partial: true });
  if (err) return res.status(400).json(fail(err, 400));
  const p = req.body as Partial<CalendarEventInput>;
  const start = p.startMinute ?? row.start_minute;
  const end = p.endMinute ?? row.end_minute;
  if (!(start < end)) return res.status(400).json(fail('结束时间必须晚于开始时间', 400));
  const next = {
    title: p.title !== undefined ? p.title.trim() : row.title,
    description: p.description ?? row.description,
    date: p.date ?? row.date,
    startMinute: start, endMinute: end,
    location: p.location ?? row.location,
    color: p.color ?? row.color,
  };
  const at = now();
  db.transaction(() => {
    db.prepare(`UPDATE calendar_events SET title=?,description=?,date=?,start_minute=?,end_minute=?,
      location=?,color=?,updated_at=? WHERE id=?`)
      .run(next.title, next.description, next.date, next.startMinute, next.endMinute,
        next.location, next.color, at, row.id);
    if (p.attendeeIds) setAttendees(row.id, row.organizer_id, [...new Set(p.attendeeIds)], at);
  })();
  res.json(ok(hydrateEvent(eventRow(row.id)!, req.authUser!.id), '日程已更新'));
});

calendarEvents.delete('/calendar/events/:id', (req, res) => {
  const row = guardEvent(req, res, req.params.id, true);
  if (!row) return;
  // 参与人表 ON DELETE CASCADE，单事务内由 SQLite 保证一致性
  db.prepare('DELETE FROM calendar_events WHERE id=?').run(row.id);
  res.json(ok({ id: row.id }, '日程已删除'));
});

calendarEvents.post('/calendar/events/:id/response', (req, res) => {
  const row = guardEvent(req, res, req.params.id);
  if (!row) return;
  if (!canRespond(req.authUser!.id, row.id)) {
    return res.status(403).json(fail('只有受邀参与人可以回复', 403));
  }
  const response = (req.body as { response?: unknown } | undefined)?.response;
  if (!isResponse(response)) return res.status(400).json(fail('回复状态无效', 400));
  db.prepare('UPDATE calendar_event_attendees SET response=?, responded_at=? WHERE event_id=? AND user_id=?')
    .run(response, response === 'pending' ? null : now(), row.id, req.authUser!.id);
  db.prepare('UPDATE calendar_events SET updated_at=? WHERE id=?').run(now(), row.id);
  res.json(ok(hydrateEvent(eventRow(row.id)!, req.authUser!.id), '已更新回复'));
});
