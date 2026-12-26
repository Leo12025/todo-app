import { db } from './db.js';
import { createNote, getNote } from './notes.js';
import { canViewTask, canWriteProjectTasks, projectRow } from './visibility.js';
import { createConversation, isConversationMember } from './messageCenter.js';
import type { AuthUser } from './auth.js';
import type { CalendarEvent, CalendarEventLink, CalendarEventRef, CalendarLinkInput, CalendarLinkKind } from '@shared/types';

export const LINK_KINDS: readonly CalendarLinkKind[] = ['task', 'note', 'conversation'];
export const MAX_EVENT_LINKS = 20;
const KIND_LABEL: Record<CalendarLinkKind, string> = { task: '任务', note: '笔记', conversation: '会话' };
const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();

export function isLinkKind(v: unknown): v is CalendarLinkKind {
  return typeof v === 'string' && LINK_KINDS.includes(v as CalendarLinkKind);
}
export function linkKindLabel(kind: CalendarLinkKind): string { return KIND_LABEL[kind]; }
function userOf(id: string): AuthUser | null {
  return (db.prepare('SELECT id, name, role, wecom_user_id FROM users WHERE id=?').get(id) as AuthUser | undefined) ?? null;
}

export interface ResolvedLink {
  status: CalendarEventLink['status'];
  title: string;
  subtitle: string;
  url: string;
}
const hidden = (kind: CalendarLinkKind): ResolvedLink => ({ status: 'hidden', title: '无权查看', subtitle: KIND_LABEL[kind], url: '' });
const missing = (kind: CalendarLinkKind): ResolvedLink => ({ status: 'missing', title: '已失效', subtitle: KIND_LABEL[kind], url: '' });

/**
 * 按「当前查看者」解析链接目标：先判存在，再判权限，最后才给标题与深链。
 * 关联不等于授权，无权时绝不泄漏目标标题 / 项目编号 / 会话名。
 */
export function resolveEventLink(userId: string, kind: CalendarLinkKind, refId: string): ResolvedLink {
  const user = userOf(userId);
  if (!user) return hidden(kind);
  if (kind === 'task') {
    const t = db.prepare('SELECT * FROM tasks WHERE id=? AND archived=0 AND deleted_at IS NULL').get(refId) as Record<string, unknown> | undefined;
    if (!t) return missing(kind);
    const p = projectRow(t.project_id as string);
    if (!p || !canViewTask(user, t, p)) return hidden(kind);
    return { status: 'ok', title: String(t.title ?? ''), subtitle: `${t.code ?? ''} · ${p.name}`, url: `/?task=${encodeURIComponent(refId)}` };
  }
  if (kind === 'note') {
    const exists = db.prepare('SELECT 1 FROM notes WHERE id=? AND archived_at IS NULL').get(refId);
    if (!exists) return missing(kind);
    const n = getNote(user, refId);
    if (!n) return hidden(kind);
    // getNote 已按作者 / 项目可见性过滤；个人笔记仅作者能取到
    return { status: 'ok', title: n.title, subtitle: n.projectName ? `项目笔记 · ${n.projectName}` : '个人笔记', url: `/notes?note=${encodeURIComponent(refId)}` };
  }
  const c = db.prepare('SELECT id,type,name,member_ids FROM conversations WHERE id=?').get(refId) as
    { id: string; type: string; name: string | null; member_ids: string } | undefined;
  if (!c) return missing(kind);
  if (!isConversationMember(refId, userId)) return hidden(kind);
  const count = (() => { try { return (JSON.parse(c.member_ids ?? '[]') as string[]).length; } catch { return 0; } })();
  return {
    status: 'ok', title: c.name || (c.type === 'GROUP' ? '群聊' : '一对一会话'),
    subtitle: `${c.type === 'GROUP' ? '群聊' : '私信'} · ${count} 位成员`,
    url: `/messages?conversation=${encodeURIComponent(refId)}`,
  };
}

interface LinkRow { event_id: string; kind: string; ref_id: string; created_by: string; created_at: string }

/** 卡片用的链接清单；目标失效/无权时保留占位，由组织者决定是否移除 */
export function eventLinksFor(userId: string, eventId: string): CalendarEventLink[] {
  const rows = db.prepare('SELECT * FROM calendar_event_links WHERE event_id=? ORDER BY created_at, kind')
    .all(eventId) as LinkRow[];
  return rows.filter((r) => isLinkKind(r.kind)).map((r) => {
    const kind = r.kind as CalendarLinkKind;
    const resolved = resolveEventLink(userId, kind, r.ref_id);
    return {
      kind, refId: r.ref_id, createdBy: r.created_by, createdAt: r.created_at,
      status: resolved.status, title: resolved.title, subtitle: resolved.subtitle, url: resolved.url,
    };
  });
}

/** 写入前逐个校验：白名单、去重、上限、目标存在且本人可见，防止借关联探测私密数据 */
export function validateEventLinks(userId: string, inputs: unknown): { links: CalendarLinkInput[]; error: string | null } {
  if (inputs === undefined || inputs === null) return { links: [], error: null };
  if (!Array.isArray(inputs)) return { links: [], error: '关联格式无效' };
  if (inputs.length > MAX_EVENT_LINKS) return { links: [], error: `单个日程最多关联 ${MAX_EVENT_LINKS} 项` };
  const seen = new Set<string>();
  const links: CalendarLinkInput[] = [];
  for (const raw of inputs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { links: [], error: '关联格式无效' };
    const { kind, refId } = raw as Record<string, unknown>;
    if (!isLinkKind(kind) || typeof refId !== 'string' || !refId.trim() || refId.length > 200) {
      return { links: [], error: '关联类型或目标无效' };
    }
    const key = `${kind}:${refId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (resolveEventLink(userId, kind, refId).status !== 'ok') return { links: [], error: '关联目标不存在或无权查看' };
    links.push({ kind, refId });
  }
  return { links, error: null };
}

export function replaceEventLinks(userId: string, eventId: string, links: CalendarLinkInput[]) {
  const at = now();
  db.transaction(() => {
    db.prepare('DELETE FROM calendar_event_links WHERE event_id=?').run(eventId);
    const ins = db.prepare('INSERT INTO calendar_event_links (event_id,kind,ref_id,created_by,created_at) VALUES (?,?,?,?,?)');
    for (const l of links) ins.run(eventId, l.kind, l.refId, userId, at);
  })();
}

export function addEventLink(userId: string, eventId: string, link: CalendarLinkInput) {
  db.prepare(`INSERT INTO calendar_event_links (event_id,kind,ref_id,created_by,created_at)
    VALUES (?,?,?,?,?) ON CONFLICT(event_id,kind,ref_id) DO NOTHING`).run(eventId, link.kind, link.refId, userId, now());
}

/** 关联变更审计：与 CONFIG_CHANGED 同口径（不挂项目、不进操作记录页，但落 activities 表可追溯） */
export function recordLinkActivity(userId: string, event: CalendarEvent, action: string, links: CalendarLinkInput[]) {
  db.prepare('INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(uid(), '', '', userId, 'CALENDAR_LINK_CHANGED', JSON.stringify({
      eventId: event.id, title: event.title, action, links,
    }), now());
}

/** 反向查询「相关日程」：只返回当前用户既受邀、又能查看该目标的日程 */
export function linkedEvents(userId: string, kind: CalendarLinkKind, refId: string): CalendarEventRef[] {
  if (resolveEventLink(userId, kind, refId).status !== 'ok') return [];
  const rows = db.prepare(`SELECT e.id, e.title, e.date, e.start_minute, e.end_minute, e.color,
      (SELECT a.response FROM calendar_event_attendees a WHERE a.event_id=e.id AND a.user_id=?) AS my_response
    FROM calendar_events e JOIN calendar_event_links l ON l.event_id=e.id
    WHERE l.kind=? AND l.ref_id=? AND (e.organizer_id=? OR EXISTS (
      SELECT 1 FROM calendar_event_attendees a2 WHERE a2.event_id=e.id AND a2.user_id=?))
    ORDER BY e.date, e.start_minute LIMIT 50`).all(userId, kind, refId, userId, userId) as {
      id: string; title: string; date: string; start_minute: number; end_minute: number;
      color: string; my_response: string | null;
    }[];
  return rows.map((r) => ({
    id: r.id, title: r.title, date: r.date, startMinute: r.start_minute, endMinute: r.end_minute,
    color: (['blue', 'purple', 'amber', 'green', 'pink', 'teal'].includes(r.color) ? r.color : 'blue') as CalendarEventRef['color'],
    myResponse: (['pending', 'accepted', 'tentative', 'declined'].includes(r.my_response ?? '')
      ? r.my_response : 'pending') as CalendarEventRef['myResponse'],
  }));
}

function targetExists(kind: string, refId: string): boolean {
  if (kind === 'task') return !!db.prepare('SELECT 1 FROM tasks WHERE id=? AND archived=0 AND deleted_at IS NULL').get(refId);
  if (kind === 'note') return !!db.prepare('SELECT 1 FROM notes WHERE id=? AND archived_at IS NULL').get(refId);
  if (kind === 'conversation') return !!db.prepare('SELECT 1 FROM conversations WHERE id=?').get(refId);
  return false;
}

/** 异构链接没有 FK 级联：由 03:00 清理任务软删/笔记归档/会话删除留下的失效行 */
export function pruneDanglingEventLinks(): number {
  const rows = db.prepare('SELECT event_id,kind,ref_id FROM calendar_event_links').all() as LinkRow[];
  const del = db.prepare('DELETE FROM calendar_event_links WHERE event_id=? AND kind=? AND ref_id=?');
  let removed = 0;
  db.transaction(() => {
    for (const r of rows) if (!isLinkKind(r.kind) || !targetExists(r.kind, r.ref_id)) { del.run(r.event_id, r.kind, r.ref_id); removed++; }
  })();
  return removed;
}

/** 一键为日程建临时群聊：成员取全部参与人，复用会话创建口径并落关联 */
export function createEventConversation(userId: string, event: CalendarEvent, name?: string): CalendarLinkInput {
  const memberIds = [...new Set(event.attendees.map((a) => a.userId))].filter((id) => id !== userId);
  const row = createConversation(userId, {
    type: 'GROUP', name: name?.trim() || `${event.title} · 讨论`, memberIds,
  });
  const refId = String(row.id);
  addEventLink(userId, event.id, { kind: 'conversation', refId });
  return { kind: 'conversation', refId };
}

/** 一键生成会议纪要：有可见且可写的项目任务时建项目笔记并关联同批任务，否则建个人笔记 */
export function createEventNote(user: AuthUser, event: CalendarEvent): CalendarLinkInput {
  const taskLinks = event.links.filter((l) => l.kind === 'task' && l.status === 'ok');
  let projectId: string | null = null;
  const taskIds: string[] = [];
  for (const l of taskLinks) {
    const t = db.prepare('SELECT project_id FROM tasks WHERE id=? AND archived=0 AND deleted_at IS NULL').get(l.refId) as { project_id: string } | undefined;
    if (!t) continue;
    taskIds.push(l.refId);
    if (!projectId) {
      const p = projectRow(t.project_id);
      if (p && canWriteProjectTasks(user, p)) projectId = t.project_id;
    }
  }
  const note = createNote(user, {
    title: `${event.title} · 会议纪要`,
    content: `## ${event.date} ${event.title}\n\n时间：${event.date}\n地点：${event.location || '待定'}\n\n### 议题\n\n### 结论与待办\n`,
    projectId, taskIds,
  });
  addEventLink(user.id, event.id, { kind: 'note', refId: note.id });
  return { kind: 'note', refId: note.id };
}
