import { db } from './db.js';
import { canViewTask, visibleProjectIds, visibleTaskProjectWhere, visibleTaskWhere, projectRow, canWriteProjectTasks, type ProjectRow } from './visibility.js';
import type { AuthUser } from './auth.js';
import type { Note, NoteRevision } from '@shared/types';

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const MAX_REVISIONS = 30;
const REVISION_INTERVAL_MS = 60_000;
const IN_CHUNK = 400;

function chunked<T>(list: T[], fn: (chunk: T[]) => void) {
  for (let i = 0; i < list.length; i += IN_CHUNK) fn(list.slice(i, i + IN_CHUNK));
}

type NoteRow = {
  id: string; author_id: string; project_id: string | null; title: string; content: string;
  pinned: number; archived_at: string | null; created_at: string; updated_at: string;
};

/** 个人笔记严格按作者隔离；项目笔记按可见项目过滤 */
function visibleNoteWhere(user: AuthUser, alias = 'n'): { sql: string; params: string[] } {
  const visible = visibleProjectIds(user);
  if (!visible.length) return { sql: `${alias}.author_id=?`, params: [user.id] };
  return {
    sql: `(${alias}.author_id=? OR (${alias}.project_id IS NOT NULL AND ${alias}.project_id IN (${visible.map(() => '?').join(',')})))`,
    params: [user.id, ...visible],
  };
}

export function canEditNote(user: AuthUser, row: NoteRow): boolean {
  if (!row.project_id) return row.author_id === user.id;
  const project = projectRow(row.project_id);
  return !!project && canWriteProjectTasks(user, project);
}

type NoteContext = {
  authorNames: Map<string, string>;
  projectNames: Map<string, string>;
  links: Map<string, string[]>;
  editable: Map<string, boolean>;
};

/** 批量预取作者名/项目名/关联任务/项目编辑权限，取代每条笔记 3+ 次查询 */
function noteContext(rows: NoteRow[], user: AuthUser): NoteContext {
  const ctx: NoteContext = {
    authorNames: new Map(), projectNames: new Map(), links: new Map(), editable: new Map(),
  };
  const authorIds = [...new Set(rows.map((r) => r.author_id).filter(Boolean))];
  const projectIds = [...new Set(rows.map((r) => r.project_id).filter((x): x is string => !!x))];
  const noteIds = rows.map((r) => r.id);
  chunked(authorIds, (chunk) => {
    const ph = chunk.map(() => '?').join(',');
    const found = db.prepare(`SELECT id, name FROM users WHERE id IN (${ph})`).all(...chunk) as { id: string; name: string }[];
    for (const r of found) ctx.authorNames.set(r.id, r.name);
  });
  chunked(projectIds, (chunk) => {
    const ph = chunk.map(() => '?').join(',');
    const found = db.prepare(`SELECT * FROM projects WHERE id IN (${ph})`).all(...chunk) as ProjectRow[];
    for (const p of found) {
      ctx.projectNames.set(p.id, p.name);
      ctx.editable.set(p.id, canWriteProjectTasks(user, p));
    }
  });
  const vt = visibleTaskWhere(user, 't');
  chunked(noteIds, (chunk) => {
    const ph = chunk.map(() => '?').join(',');
    const found = db.prepare(`SELECT nl.note_id, nl.task_id FROM note_links nl
      JOIN tasks t ON t.id=nl.task_id WHERE nl.note_id IN (${ph})${vt.sql}`)
      .all(...chunk, ...vt.params) as { note_id: string; task_id: string }[];
    for (const r of found) {
      const list = ctx.links.get(r.note_id) ?? [];
      list.push(r.task_id);
      ctx.links.set(r.note_id, list);
    }
  });
  return ctx;
}

function mapNote(row: NoteRow, user: AuthUser, ctx: NoteContext = noteContext([row], user)): Note {
  const projectName = row.project_id ? ctx.projectNames.get(row.project_id) : null;
  return {
    id: row.id, authorId: row.author_id, authorName: ctx.authorNames.get(row.author_id),
    projectId: row.project_id, projectName: projectName ?? (row.project_id ? '已删除项目' : null),
    title: row.title, content: row.content, pinned: !!row.pinned, archivedAt: row.archived_at,
    createdAt: row.created_at, updatedAt: row.updated_at, taskIds: ctx.links.get(row.id) ?? [],
    isMine: row.author_id === user.id,
    canEdit: row.project_id ? (ctx.editable.get(row.project_id) ?? false) : row.author_id === user.id,
  };
}

function mapNotes(rows: NoteRow[], user: AuthUser): Note[] {
  if (!rows.length) return [];
  const ctx = noteContext(rows, user);
  return rows.map((r) => mapNote(r, user, ctx));
}

export function listNotes(user: AuthUser, opts: {
  scope?: string; projectId?: string; q?: string; pinned?: boolean; includeArchived?: boolean;
  limit?: number; offset?: number;
} = {}): Note[] {
  // 两条走索引的分支 UNION ALL 取代 OR（OR 会让 idx_notes_scope / idx_notes_author_updated 失效）
  const visible = visibleProjectIds(user);
  const filters: string[] = [];
  const filterParams: string[] = [];
  if (opts.scope === 'personal') filters.push('n.project_id IS NULL AND n.author_id=?'), filterParams.push(user.id);
  else if (opts.scope === 'project') filters.push('n.project_id IS NOT NULL');
  if (opts.projectId) { filters.push('n.project_id=?'); filterParams.push(opts.projectId); }
  if (opts.q?.trim()) { filters.push('(n.title LIKE ? OR n.content LIKE ?)'); filterParams.push(`%${opts.q.trim()}%`, `%${opts.q.trim()}%`); }
  if (opts.pinned) filters.push('n.pinned=1');
  if (!opts.includeArchived) filters.push('n.archived_at IS NULL');
  const extra = filters.length ? ` AND ${filters.join(' AND ')}` : '';
  const limit = Math.min(500, Math.max(1, Math.trunc(Number(opts.limit) || 200)));
  const offset = Math.max(0, Math.trunc(Number(opts.offset) || 0));
  const branches: { sql: string; params: string[] }[] = [
    { sql: `SELECT n.* FROM notes n WHERE n.author_id=?${extra}`, params: [user.id, ...filterParams] },
  ];
  if (visible.length) {
    branches.push({
      sql: `SELECT n.* FROM notes n WHERE n.project_id IN (${visible.map(() => '?').join(',')}) AND n.author_id<>?${extra}`,
      params: [...visible, user.id, ...filterParams],
    });
  }
  const rows = db.prepare(`${branches.map((b) => b.sql).join(' UNION ALL ')}
    ORDER BY pinned DESC, updated_at DESC LIMIT ? OFFSET ?`)
    .all(...branches.flatMap((b) => b.params), limit, offset) as NoteRow[];
  return mapNotes(rows, user);
}

export function getNote(user: AuthUser, id: string): Note | null {
  const vis = visibleNoteWhere(user);
  const row = db.prepare(`SELECT n.* FROM notes n WHERE n.id=? AND ${vis.sql}`).get(id, ...vis.params) as NoteRow | undefined;
  return row ? mapNote(row, user) : null;
}

function saveRevision(row: NoteRow, actorId: string, force = false) {
  const latest = db.prepare('SELECT content, created_at FROM note_revisions WHERE note_id=? ORDER BY created_at DESC LIMIT 1')
    .get(row.id) as { content: string; created_at: string } | undefined;
  if (!force && latest && latest.content === row.content && Date.now() - new Date(latest.created_at).getTime() < REVISION_INTERVAL_MS) return;
  if (latest && latest.content === row.content) return;
  db.prepare('INSERT INTO note_revisions (id,note_id,title,content,saved_by,created_at) VALUES (?,?,?,?,?,?)')
    .run(uid(), row.id, row.title, row.content, actorId, now());
  db.prepare(`DELETE FROM note_revisions WHERE note_id=? AND id NOT IN
    (SELECT id FROM note_revisions WHERE note_id=? ORDER BY created_at DESC LIMIT ?)`).run(row.id, row.id, MAX_REVISIONS);
}

export function createNote(user: AuthUser, input: { title?: string; content?: string; projectId?: string | null; taskIds?: string[] }): Note {
  const title = (input.title ?? '').trim() || '未命名笔记';
  const content = typeof input.content === 'string' ? input.content : '';
  const projectId = input.projectId || null;
  if (projectId) {
    const project = projectRow(projectId);
    if (!project || !canWriteProjectTasks(user, project)) throw new Error('无权在该项目下创建笔记');
  }
  const id = `n-${uid().slice(0, 12)}`, ts = now();
  db.transaction(() => {
    db.prepare(`INSERT INTO notes (id,author_id,project_id,title,content,pinned,archived_at,created_at,updated_at)
      VALUES (?,?,?,?,?,0,NULL,?,?)`).run(id, user.id, projectId, title.slice(0, 200), content, ts, ts);
    if (Array.isArray(input.taskIds)) setNoteLinks(user, id, input.taskIds);
  })();
  return getNote(user, id)!;
}

export function updateNote(user: AuthUser, id: string, patch: { title?: string; content?: string; pinned?: boolean; archived?: boolean; taskIds?: string[] }): Note | null {
  const vis = visibleNoteWhere(user);
  const row = db.prepare(`SELECT n.* FROM notes n WHERE n.id=? AND ${vis.sql}`).get(id, ...vis.params) as NoteRow | undefined;
  if (!row) return null;
  if (!canEditNote(user, row)) throw new Error('无权编辑该笔记');
  const title = patch.title !== undefined ? (patch.title.trim() || '未命名笔记').slice(0, 200) : row.title;
  const content = patch.content !== undefined ? patch.content : row.content;
  const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : row.pinned;
  const archivedAt = patch.archived !== undefined ? (patch.archived ? (row.archived_at ?? now()) : null) : row.archived_at;
  const changed = title !== row.title || content !== row.content;
  const ts = now();
  db.transaction(() => {
    if (changed) saveRevision(row, user.id);
    db.prepare('UPDATE notes SET title=?, content=?, pinned=?, archived_at=?, updated_at=? WHERE id=?')
      .run(title, content, pinned, archivedAt, ts, id);
    if (Array.isArray(patch.taskIds)) setNoteLinks(user, id, patch.taskIds);
  })();
  return getNote(user, id);
}

/** 仅作者可置顶自己的笔记（项目成员不能改他人置顶状态） */
export function pinNote(user: AuthUser, id: string, pinned: boolean): Note | null {
  const vis = visibleNoteWhere(user);
  const row = db.prepare(`SELECT n.* FROM notes n WHERE n.id=? AND ${vis.sql}`).get(id, ...vis.params) as NoteRow | undefined;
  if (!row) return null;
  if (row.author_id !== user.id) throw new Error('仅作者可置顶该笔记');
  db.prepare('UPDATE notes SET pinned=?, updated_at=? WHERE id=?').run(pinned ? 1 : 0, now(), id);
  return getNote(user, id);
}

export function deleteNote(user: AuthUser, id: string): boolean {
  const vis = visibleNoteWhere(user);
  const row = db.prepare(`SELECT n.* FROM notes n WHERE n.id=? AND ${vis.sql}`).get(id, ...vis.params) as NoteRow | undefined;
  if (!row || !canEditNote(user, row)) return false;
  db.prepare('DELETE FROM notes WHERE id=?').run(id);
  return true;
}

/** 关联任务前逐个校验任务可见性，防止借关联探测私密任务 */
export function setNoteLinks(user: AuthUser, noteId: string, taskIds: string[]) {
  const vis = visibleTaskProjectWhere(user, 't');
  const vt = visibleTaskWhere(user, 't');
  const unique = [...new Set(taskIds.filter((x): x is string => typeof x === 'string' && !!x.trim()))].slice(0, 50);
  const rows = unique.length
    ? db.prepare(`SELECT t.id FROM tasks t WHERE t.id IN (${unique.map(() => '?').join(',')}) AND t.archived=0 AND t.deleted_at IS NULL ${vis.sql}${vt.sql}`)
      .all(...unique, ...vis.params, ...vt.params) as { id: string }[]
    : [];
  const allowed = new Set(rows.map((r) => r.id));
  db.transaction(() => {
    db.prepare('DELETE FROM note_links WHERE note_id=?').run(noteId);
    const ins = db.prepare('INSERT INTO note_links (note_id,task_id) VALUES (?,?)');
    for (const id of allowed) ins.run(noteId, id);
  })();
}

export function notesByTask(user: AuthUser, taskId: string): Note[] {
  const task = db.prepare('SELECT * FROM tasks WHERE id=? AND archived=0 AND deleted_at IS NULL').get(taskId) as Record<string, unknown> | undefined;
  const project = task ? projectRow(task.project_id as string) : undefined;
  if (!task || !project || !canViewTask(user, task, project)) return [];
  const vis = visibleNoteWhere(user, 'n');
  const rows = db.prepare(`SELECT n.* FROM notes n JOIN note_links l ON l.note_id=n.id
    WHERE l.task_id=? AND n.archived_at IS NULL AND ${vis.sql}
    ORDER BY n.updated_at DESC LIMIT 200`).all(taskId, ...vis.params) as NoteRow[];
  return mapNotes(rows, user);
}

export function listRevisions(user: AuthUser, noteId: string): NoteRevision[] {
  const note = getNote(user, noteId);
  if (!note) return [];
  const rows = db.prepare(`SELECT r.*, u.name AS saved_by_name FROM note_revisions r
    LEFT JOIN users u ON u.id=r.saved_by WHERE r.note_id=? ORDER BY r.created_at DESC LIMIT ?`).all(noteId, MAX_REVISIONS) as {
      id: string; note_id: string; title: string; content: string; saved_by: string; saved_by_name: string | null; created_at: string;
    }[];
  return rows.map((r) => ({
    id: r.id, noteId: r.note_id, title: r.title, content: r.content,
    savedBy: r.saved_by, savedByName: r.saved_by_name ?? undefined, createdAt: r.created_at,
  }));
}

export function restoreRevision(user: AuthUser, noteId: string, revisionId: string): Note | null {
  const note = getNote(user, noteId);
  if (!note) return null;
  if (!note.canEdit) throw new Error('无权编辑该笔记');
  const rev = db.prepare('SELECT title, content FROM note_revisions WHERE id=? AND note_id=?').get(revisionId, noteId) as { title: string; content: string } | undefined;
  if (!rev) throw new Error('历史版本不存在');
  const row = db.prepare('SELECT * FROM notes WHERE id=?').get(noteId) as NoteRow;
  db.transaction(() => {
    saveRevision(row, user.id, true);
    db.prepare('UPDATE notes SET title=?, content=?, updated_at=? WHERE id=?').run(rev.title, rev.content, now(), noteId);
  })();
  return getNote(user, noteId);
}

/** 笔记转任务：有项目则建项目任务，否则建个人空间任务 */
export function noteToTask(user: AuthUser, noteId: string, extra: { projectId?: string | null; assigneeId?: string | null; dueDate?: string | null } = {}) {
  const note = getNote(user, noteId);
  if (!note) throw new Error('笔记不存在');
  const ts = now();
  const targetProjectId = extra.projectId === undefined ? note.projectId : (extra.projectId || null);
  if (targetProjectId) {
    const p = projectRow(targetProjectId);
    if (!p || !canWriteProjectTasks(user, p)) throw new Error('无权在该项目下创建任务');
    const id = `t-${uid()}`;
    const created = db.transaction(() => {
      const { next_seq } = db.prepare('UPDATE projects SET next_seq=next_seq+1 WHERE id=? RETURNING next_seq').get(targetProjectId) as { next_seq: number };
      const code = `${p.code_prefix}-${next_seq}`;
      const maxOrder = (db.prepare('SELECT MAX(sort_order) AS m FROM tasks WHERE project_id=?').get(targetProjectId) as { m: number | null }).m ?? 0;
      db.prepare(`INSERT INTO tasks (id,code,project_id,title,description,status,assignee_id,due_date,sort_order,created_by,created_at,updated_at)
        VALUES (?,?,?,?,?,'TODO',?,?,?,?,?,?)`).run(
        id, code, targetProjectId, note.title, note.content, extra.assigneeId ?? user.id,
        extra.dueDate ?? null, maxOrder + 1, user.id, ts, ts,
      );
      db.prepare(`INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)`)
        .run(uid(), id, targetProjectId, user.id, 'TASK_CREATED', JSON.stringify({ code, title: note.title, fromNote: note.id }), ts);
      return db.prepare('SELECT id, code, title FROM tasks WHERE id=?').get(id) as { id: string; code: string; title: string };
    })();
    return { ...created, source: 'project' as const };
  }
  const id = `pt-${uid().slice(0, 12)}`;
  db.prepare(`INSERT INTO personal_tasks (id,user_id,title,description,status,due_date,sort_order,created_at,updated_at)
    VALUES (?,?,?,?,'TODO',?,0,?,?)`).run(id, user.id, note.title, note.content, extra.dueDate ?? null, ts, ts);
  return { id, code: '个人', title: note.title, source: 'personal' as const };
}

/** 企微文本速记：为绑定成员创建个人笔记 */
export function createNoteFromWeCom(wecomUserId: string, content: string): Note | null {
  const row = db.prepare('SELECT id, name, role, username, wecom_user_id FROM users WHERE wecom_user_id=?').get(wecomUserId) as
    | { id: string; name: string; role: 'admin' | 'member'; username?: string; wecom_user_id: string } | undefined;
  if (!row) return null;
  const user: AuthUser = row;
  const text = content.trim().slice(0, 4000);
  const title = text.split('\n')[0].slice(0, 60) || '企微速记';
  return createNote(user, { title, content: text });
}

/** 项目结项记录单「备忘」区附带的项目笔记摘要（仅可见笔记，最多 5 条） */
export function projectNoteSummary(user: AuthUser, projectId: string): { title: string; authorName: string; updatedAt: string }[] {
  if (!projectRow(projectId)) return [];
  return listNotes(user, { scope: 'project', projectId }).slice(0, 5)
    .map((n) => ({ title: n.title, authorName: n.authorName ?? '', updatedAt: n.updatedAt.slice(0, 16).replace('T', ' ') }));
}
