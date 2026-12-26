import { Router } from 'express';
import { asyncRoute } from '../auth.js';
import {
  listNotes, getNote, createNote, updateNote, pinNote, deleteNote,
  setNoteLinks, notesByTask, listRevisions, restoreRevision, noteToTask,
} from '../notes.js';
import { clampLimit } from '../pagination.js';
import type { ApiResponse } from '@shared/types';

export const noteRoutes = Router();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });
const errMsg = (e: unknown, fallback: string) => e instanceof Error ? e.message : fallback;

noteRoutes.get('/notes', (req, res) => {
  const q = req.query as { scope?: string; projectId?: string; q?: string; pinned?: string; includeArchived?: string; limit?: string; offset?: string };
  res.json(ok(listNotes(req.authUser!, {
    scope: q.scope, projectId: q.projectId, q: q.q,
    pinned: q.pinned === '1', includeArchived: q.includeArchived === '1',
    limit: q.limit === undefined ? undefined : clampLimit(q.limit, 500, 200),
    offset: q.offset === undefined ? undefined : Math.max(0, Math.trunc(Number(q.offset) || 0)),
  })));
});

noteRoutes.get('/notes/by-task/:taskId', (req, res) => {
  res.json(ok(notesByTask(req.authUser!, req.params.taskId)));
});

// 当前项目可见笔记的关联计数（用于任务行「笔记 N」徽标）
noteRoutes.get('/notes/counts', (req, res) => {
  const projectId = String((req.query as { projectId?: string }).projectId ?? '');
  const list = listNotes(req.authUser!, { scope: 'project', projectId, limit: 500 });
  const counts: Record<string, number> = {};
  for (const n of list) for (const id of n.taskIds ?? []) counts[id] = (counts[id] ?? 0) + 1;
  res.json(ok({ counts, noteCount: list.length }));
});

noteRoutes.get('/notes/:id', (req, res) => {
  const note = getNote(req.authUser!, req.params.id);
  if (!note) return res.status(404).json(fail('笔记不存在或无权访问', 404));
  res.json(ok(note));
});

noteRoutes.get('/notes/:id/revisions', (req, res) => {
  res.json(ok(listRevisions(req.authUser!, req.params.id)));
});

noteRoutes.post('/notes', asyncRoute(async (req, res) => {
  try {
    const body = (req.body ?? {}) as { title?: string; content?: string; projectId?: string | null; taskIds?: string[] };
    res.json(ok(createNote(req.authUser!, body), '笔记已创建'));
  } catch (e) { res.status(400).json(fail(errMsg(e, '创建失败'), 400)); }
}));

noteRoutes.patch('/notes/:id', asyncRoute(async (req, res) => {
  try {
    const body = (req.body ?? {}) as { title?: string; content?: string; pinned?: boolean; archived?: boolean; taskIds?: string[] };
    const note = updateNote(req.authUser!, req.params.id, body);
    if (!note) return res.status(404).json(fail('笔记不存在或无权访问', 404));
    res.json(ok(note, '已保存'));
  } catch (e) { res.status(400).json(fail(errMsg(e, '保存失败'), 400)); }
}));

noteRoutes.post('/notes/:id/pin', asyncRoute(async (req, res) => {
  try {
    const note = pinNote(req.authUser!, req.params.id, !!(req.body as { pinned?: boolean })?.pinned);
    if (!note) return res.status(404).json(fail('笔记不存在或无权访问', 404));
    res.json(ok(note));
  } catch (e) { res.status(403).json(fail(errMsg(e, '操作失败'), 403)); }
}));

noteRoutes.post('/notes/:id/links', asyncRoute(async (req, res) => {
  try {
    const note = getNote(req.authUser!, req.params.id);
    if (!note) return res.status(404).json(fail('笔记不存在或无权访问', 404));
    if (!note.canEdit) return res.status(403).json(fail('无权编辑该笔记', 403));
    const taskIds = (req.body as { taskIds?: string[] })?.taskIds ?? [];
    setNoteLinks(req.authUser!, req.params.id, Array.isArray(taskIds) ? taskIds : []);
    res.json(ok(getNote(req.authUser!, req.params.id)));
  } catch (e) { res.status(400).json(fail(errMsg(e, '关联失败'), 400)); }
}));

noteRoutes.post('/notes/:id/restore', asyncRoute(async (req, res) => {
  try {
    const revisionId = String((req.body as { revisionId?: string })?.revisionId ?? '');
    const note = restoreRevision(req.authUser!, req.params.id, revisionId);
    if (!note) return res.status(404).json(fail('笔记不存在或无权访问', 404));
    res.json(ok(note, '已恢复该历史版本'));
  } catch (e) { res.status(400).json(fail(errMsg(e, '恢复失败'), 400)); }
}));

noteRoutes.post('/notes/:id/to-task', asyncRoute(async (req, res) => {
  try {
    const body = (req.body ?? {}) as { projectId?: string | null; assigneeId?: string | null; dueDate?: string | null };
    res.json(ok(noteToTask(req.authUser!, req.params.id, body), '已转为任务'));
  } catch (e) { res.status(400).json(fail(errMsg(e, '转任务失败'), 400)); }
}));

noteRoutes.get('/notes/:id/export', (req, res) => {
  const note = getNote(req.authUser!, req.params.id);
  if (!note) return res.status(404).json(fail('笔记不存在或无权访问', 404));
  const format = (req.query as { format?: string }).format;
  if (format === 'json') {
    res.setHeader('Content-Disposition', `attachment; filename="note-${note.id}.json"`);
    return res.type('application/json').send(JSON.stringify(note, null, 2));
  }
  const body = `# ${note.title}\n\n${note.content}\n\n---\n作者：${note.authorName ?? ''} · 更新于 ${note.updatedAt.replace('T', ' ').slice(0, 19)}`;
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${note.title}.md`)}`);
  res.type('text/markdown; charset=utf-8').send(body);
});

noteRoutes.delete('/notes/:id', (req, res) => {
  const okDel = deleteNote(req.authUser!, req.params.id);
  if (!okDel) return res.status(404).json(fail('笔记不存在或无权删除', 404));
  res.json(ok({ id: req.params.id }, '已删除'));
});
