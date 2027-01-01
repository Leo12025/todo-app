import { Router, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { db, UPLOAD_DIR } from '../db.js';
import { actor as currentActor, requireAdmin } from '../auth.js';
import { unfinishedDeps, depsOf } from '../taskRules.js';
import { getConfig } from '../config.js';
import { canWriteTask, guardProjectView, guardProjectTaskWrite, guardTaskView, guardTaskWrite, projectRow, visibleTaskProjectWhere, visibleTaskWhere } from '../visibility.js';
import { validateTaskFields, type TaskPatch } from '../validation.js';
import { writeInboxReminder } from '../messageCenter.js';
import { listResult, safeJson, selectRows } from '../pagination.js';
import type { ApiResponse } from '@shared/types';
import { MAX_ANNOTATION_BYTES } from '@shared/attachments';
import { businessToday } from '../env.js';
import { isDoneStatus } from '@shared/status';

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T): ApiResponse<T> => ({ code: 0, data, message: 'ok' });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const extensions = Router();

const taskIdOfAttachment = (id: string): string | undefined =>
  (db.prepare('SELECT task_id FROM attachments WHERE id=?').get(id) as { task_id: string } | undefined)?.task_id;

/** 软删除进回收站的任务不再允许查看/操作其附件与版本 */
function guardLiveTask(req: Request, res: Response, taskId: string, write = false) {
  const found = write ? guardTaskWrite(req, res, taskId) : guardTaskView(req, res, taskId);
  if (found?.task.deleted_at) { res.status(404).json(fail('任务不存在', 404)); return null; }
  return found;
}

// ---------- 附件版本 ----------
extensions.get('/attachments/:id/versions', (req, res) => {
  const taskId = taskIdOfAttachment(req.params.id);
  if (!taskId || !guardLiveTask(req, res, taskId)) return;
  const rows = db.prepare('SELECT * FROM attachment_versions WHERE attachment_id=? ORDER BY version').all(req.params.id) as Record<string, unknown>[];
  res.json(ok(rows.map((r) => ({
    id: r.id, attachmentId: r.attachment_id, version: r.version, url: r.url,
    annotated: !!r.annotated, note: r.note, size: r.size ?? 0, mimeType: r.mime_type ?? 'image/png',
    createdBy: r.created_by, createdAt: r.created_at,
  }))));
});

// 主图切换后回收不再被任何记录引用的旧文件
function cleanupUnreferencedUpload(url?: string) {
  if (!url) return;
  const usedByVersion = db.prepare('SELECT 1 FROM attachment_versions WHERE url=?').get(url);
  const usedByAttachment = db.prepare('SELECT 1 FROM attachments WHERE url=?').get(url);
  if (usedByVersion || usedByAttachment) return;
  try {
    const file = path.join(UPLOAD_DIR, path.basename(url));
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch { /* 文件清理失败不影响主流程 */ }
}

// 保存标注（接收 PNG dataURL），生成新版本
extensions.post('/attachments/:id/annotate', (req, res) => {
  const taskId = taskIdOfAttachment(req.params.id);
  if (!taskId || !guardLiveTask(req, res, taskId, true)) return;
  const att = db.prepare('SELECT * FROM attachments WHERE id=?').get(req.params.id) as
    { id: string; file_name: string; url: string; size: number; mime_type: string; uploaded_by: string; created_at: string } | undefined;
  if (!att) return res.status(404).json(fail('附件不存在', 404));
  const { dataUrl, note } = req.body as { dataUrl: string; note?: string };
  if (!dataUrl?.startsWith('data:image/png;base64,')) return res.status(400).json(fail('标注图片格式错误'));
  const base64 = dataUrl.split(',')[1] ?? '';
  if (base64.length > MAX_ANNOTATION_BYTES / 3 * 4 + 100) return res.status(400).json(fail('标注图片过大（上限 8MB）'));
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length > MAX_ANNOTATION_BYTES || buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    return res.status(400).json(fail('标注内容不是有效的 PNG 图片或超过 8MB 上限'));
  }
  const fileName = `annotated-${uid()}.png`;
  const filePath = path.join(UPLOAD_DIR, fileName);
  try {
    fs.writeFileSync(filePath, buffer);
    const id = uid(); const ts = now();
    const version = db.transaction(() => {
      // 首次标注前把原图补录为 v1，避免保存新版本时原图被回收、无法恢复
      const count = (db.prepare('SELECT COUNT(*) AS c FROM attachment_versions WHERE attachment_id=?').get(req.params.id) as { c: number }).c;
      if (count === 0) {
        db.prepare(`INSERT INTO attachment_versions (id,attachment_id,version,url,annotated,note,size,mime_type,created_by,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`).run(uid(), req.params.id, 1, att.url, 0, '原始文件', att.size, att.mime_type, att.uploaded_by, att.created_at);
      }
      const max = (db.prepare('SELECT MAX(version) AS v FROM attachment_versions WHERE attachment_id=?').get(req.params.id) as { v: number | null }).v ?? 0;
      const next = max + 1;
      db.prepare(`INSERT INTO attachment_versions (id,attachment_id,version,url,annotated,note,size,mime_type,created_by,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, req.params.id, next, `/uploads/${fileName}`, 1, note ?? '标注版本', buffer.length, 'image/png', currentActor(req), ts);
      // 主附件指向最新版本，并同步 size/mime_type，避免列表展示与当前文件不符
      db.prepare('UPDATE attachments SET url=?, size=?, mime_type=? WHERE id=?').run(`/uploads/${fileName}`, buffer.length, 'image/png', req.params.id);
      cleanupUnreferencedUpload(att.url);
      return next;
    })();
    res.json(ok({ id, attachmentId: req.params.id, version, url: `/uploads/${fileName}`, annotated: true,
      note: note ?? '标注版本', size: buffer.length, mimeType: 'image/png', createdBy: currentActor(req), createdAt: ts }));
  } catch (e) {
    try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch { /* ignore */ }
    throw e;
  }
});

// 恢复某个历史版本为主图
extensions.post('/attachments/:id/versions/:version/restore', (req, res) => {
  const taskId = taskIdOfAttachment(req.params.id);
  if (!taskId || !guardLiveTask(req, res, taskId, true)) return;
  const row = db.prepare('SELECT url, size, mime_type FROM attachment_versions WHERE attachment_id=? AND version=?')
    .get(req.params.id, Number(req.params.version)) as { url: string; size: number; mime_type: string } | undefined;
  if (!row) return res.status(404).json(fail('版本不存在', 404));
  const prev = db.prepare('SELECT url FROM attachments WHERE id=?').get(req.params.id) as { url: string } | undefined;
  db.transaction(() => {
    db.prepare('UPDATE attachments SET url=?, size=?, mime_type=? WHERE id=?')
      .run(row.url, row.size, row.mime_type, req.params.id);
    cleanupUnreferencedUpload(prev?.url);
  })();
  res.json(ok({ url: row.url, size: row.size, mimeType: row.mime_type }));
});

// ---------- 任务模板 ----------
extensions.get('/templates', (req, res) => {
  const { rows, total, paging } = selectRows<Record<string, unknown>>(
    req, 'SELECT * FROM task_templates ORDER BY created_at DESC', []);
  const list = rows.map((r) => ({
    id: r.id, name: r.name, description: r.description,
    items: safeJson<unknown[]>(r.items, []), createdBy: r.created_by, createdAt: r.created_at,
  }));
  res.json(ok(listResult(list, total, paging)));
});

extensions.post('/templates', (req, res) => {
  const { name, description, items } = req.body as { name?: string; description?: string; items?: unknown[] };
  if (!name?.trim()) return res.status(400).json(fail('模板名称必填'));
  if (!Array.isArray(items) || items.length > 100) return res.status(400).json(fail('模板条目应为数组且不超过 100 条'));
  for (const item of items) {
    if (!item || typeof item !== 'object' || typeof (item as { title?: unknown }).title !== 'string'
      || !(item as { title: string }).title.trim()) return res.status(400).json(fail('模板条目缺少任务标题'));
  }
  const id = uid(); const ts = now();
  db.prepare('INSERT INTO task_templates (id,name,description,items,created_by,created_at) VALUES (?,?,?,?,?,?)')
    .run(id, name.trim(), description ?? null, JSON.stringify(items), currentActor(req), ts);
  res.json(ok({ id, name: name.trim(), description, items, createdBy: currentActor(req), createdAt: ts }));
});

extensions.delete('/templates/:id', (req, res) => {
  const me = currentActor(req);
  const isAdmin = req.authUser?.role === 'admin';
  const result = db.prepare('DELETE FROM task_templates WHERE id=? AND (created_by=? OR ?=1)')
    .run(req.params.id, me, isAdmin ? 1 : 0);
  if (!result.changes) return res.status(404).json(fail('模板不存在或无权删除', 404));
  res.json(ok({ id: req.params.id }));
});

// 用模板批量创建任务（事务 + 编号自增）
extensions.post('/projects/:id/tasks/from-template', (req, res) => {
  const project = guardProjectTaskWrite(req, res, req.params.id);
  if (!project) return;
  const { templateId, taskSetId } = req.body as { templateId: string; taskSetId?: string | null };
  const tpl = db.prepare('SELECT * FROM task_templates WHERE id=?').get(templateId) as { items: string; name: string } | undefined;
  if (!tpl) return res.status(404).json(fail('模板不存在', 404));
  if (taskSetId && (typeof taskSetId !== 'string' || !db.prepare('SELECT 1 FROM task_sets WHERE id=? AND project_id=?').get(taskSetId, req.params.id))) {
    return res.status(400).json(fail('任务分组不存在或不属于该项目'));
  }
  let items: { title: string; assigneeId?: string; dueOffsetDays?: number; priority?: string }[];
  items = safeJson<typeof items>(tpl.items, []);
  if (!Array.isArray(items) || items.length > 100) return res.status(400).json(fail('模板任务数量不能超过 100 条'));
  const config = getConfig();
  for (const item of items) {
    const err = validateTaskFields({ title: item.title, assigneeId: item.assigneeId, priority: item.priority }, config);
    if (err) return res.status(400).json(fail(err));
  }
  const created = db.transaction(() => {
    const codes: string[] = [];
    // 只在循环外取一次基准排序值，后续按序号递增
    let maxOrder = (db.prepare('SELECT MAX(sort_order) AS m FROM tasks WHERE project_id=? AND deleted_at IS NULL')
      .get(req.params.id) as { m: number | null }).m ?? 0;
    for (const item of items) {
      const { next_seq } = db.prepare('UPDATE projects SET next_seq=next_seq+1 WHERE id=? RETURNING next_seq').get(req.params.id) as { next_seq: number };
      const code = `${project.code_prefix}-${next_seq}`;
      const due = item.dueOffsetDays !== undefined
        ? businessToday(new Date(Date.now() + item.dueOffsetDays * 86400000)) : null;
      const id = `t-${uid()}`; const ts = now();
      maxOrder += 1;
      db.prepare(`INSERT INTO tasks (id,code,project_id,task_set_id,title,status,assignee_id,due_date,sort_order,priority,priority_source,created_by,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, code, req.params.id, taskSetId || null, item.title, 'TODO', item.assigneeId ?? currentActor(req), due, maxOrder,
        item.priority ?? null, 'manual', currentActor(req), ts, ts,
      );
      db.prepare('INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(uid(), id, req.params.id, currentActor(req), 'TASK_CREATED', JSON.stringify({ code, title: item.title, fromTemplate: tpl.name }), ts);
      codes.push(code);
    }
    return codes;
  })();
  res.json(ok({ count: created.length, codes: created }));
});

// ---------- 归档 ----------
extensions.get('/projects/:id/archived', (req, res) => {
  if (!guardProjectView(req, res, req.params.id)) return;
  const vt = visibleTaskWhere(req.authUser!, 't');
  const { rows, total, paging } = selectRows<Record<string, unknown>>(
    req, `SELECT t.* FROM tasks t WHERE t.project_id=? AND t.archived=1 AND t.deleted_at IS NULL${vt.sql} ORDER BY t.updated_at DESC`,
    [req.params.id, ...vt.params]);
  const list = rows.map((r) => ({ id: r.id, code: r.code, title: r.title, updatedAt: r.updated_at }));
  res.json(ok(listResult(list, total, paging)));
});

extensions.post('/tasks/:id/archive', (req, res) => {
  if (!guardLiveTask(req, res, req.params.id, true)) return;
  db.prepare('UPDATE tasks SET archived=1, updated_at=? WHERE id=? AND deleted_at IS NULL').run(now(), req.params.id);
  res.json(ok({ id: req.params.id }));
});

extensions.post('/tasks/:id/unarchive', (req, res) => {
  if (!guardLiveTask(req, res, req.params.id, true)) return;
  db.prepare('UPDATE tasks SET archived=0, updated_at=? WHERE id=? AND deleted_at IS NULL').run(now(), req.params.id);
  res.json(ok({ id: req.params.id }));
});

// ---------- 全局搜索（含留言） ----------
extensions.get('/search', (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (!q) return res.json(ok([]));
  const like = `%${q}%`;
  const vis = visibleTaskProjectWhere(req.authUser!, 't');
  const vt = visibleTaskWhere(req.authUser!, 't');
  const tasks = db.prepare(`SELECT t.id, t.code, t.title, t.project_id, t.status FROM tasks t
    WHERE t.archived=0 AND t.deleted_at IS NULL AND (t.title LIKE ? OR t.code LIKE ? OR t.description LIKE ?)${vis.sql}${vt.sql} LIMIT 30`)
    .all(like, like, like, ...vis.params, ...vt.params) as Record<string, unknown>[];
  const comments = db.prepare(`SELECT c.task_id, c.content, c.created_at, t.code, t.title
    FROM comments c JOIN tasks t ON t.id=c.task_id WHERE t.archived=0 AND t.deleted_at IS NULL AND c.content LIKE ?${vis.sql}${vt.sql} LIMIT 30`)
    .all(like, ...vis.params, ...vt.params) as Record<string, unknown>[];
  const attachments = db.prepare(`SELECT a.file_name, t.id AS task_id, t.code, t.title
    FROM attachments a JOIN tasks t ON t.id=a.task_id
    WHERE t.archived=0 AND t.deleted_at IS NULL AND a.file_name LIKE ?${vis.sql}${vt.sql} LIMIT 30`)
    .all(like, ...vis.params, ...vt.params) as Record<string, unknown>[];
  res.json(ok({
    tasks: tasks.map((t) => ({ id: t.id, code: t.code, title: t.title, projectId: t.project_id, status: t.status })),
    comments: comments.map((c) => ({ taskId: c.task_id, code: c.code, title: c.title, content: c.content, createdAt: c.created_at })),
    attachments: attachments.map((a) => ({ taskId: a.task_id, code: a.code, title: a.title, fileName: a.file_name })),
  }));
});

// ---------- 批量操作 ----------
extensions.post('/tasks/batch', (req, res) => {
  const { ids, patch } = req.body as { ids: string[]; patch: {
    status?: string; assigneeId?: string; dueDate?: string; archive?: boolean; taskSetId?: string | null;
    plannedStartAt?: string | null; plannedEndAt?: string | null; actualStartAt?: string | null;
  } };
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json(fail('未选择任务'));
  if (ids.length > 100) return res.status(400).json(fail('单次最多批量操作 100 条任务'));
  if (ids.some((id) => typeof id !== 'string' || !id.trim())) return res.status(400).json(fail('任务 ID 无效'));
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return res.status(400).json(fail('更新内容无效'));
  const fieldErr = validateTaskFields(patch as TaskPatch, getConfig(), { partial: true });
  if (fieldErr) return res.status(400).json(fail(fieldErr));
  const uniqueIds = [...new Set(ids)];
  const vis = visibleTaskProjectWhere(req.authUser!, 't');
  const vt = visibleTaskWhere(req.authUser!, 't');
  const rows = db.prepare(`SELECT t.id, t.code, t.title, t.status, t.assignee_id, t.project_id, t.sensitivity, t.created_by
    FROM tasks t WHERE t.deleted_at IS NULL AND t.id IN (${uniqueIds.map(() => '?').join(',')})${vis.sql}${vt.sql}`)
    .all(...uniqueIds, ...vis.params, ...vt.params) as {
      id: string; code: string; title: string; status: string; assignee_id: string | null;
      project_id: string; sensitivity: string; created_by: string;
    }[];
  if (rows.length !== uniqueIds.length) return res.status(404).json(fail('部分任务不存在', 404));
  // 逐行校验字段级写权限，避免通过批量接口改敏感/机密任务
  for (const r of rows) {
    const p = projectRow(r.project_id);
    if (!p || !canWriteTask(req.authUser!, r, p)) {
      return res.status(403).json(fail('你没有权限操作部分任务', 403));
    }
  }
  if ('taskSetId' in patch) {
    const target = patch.taskSetId;
    if (target && (typeof target !== 'string' || rows.some((r) => !db.prepare('SELECT 1 FROM task_sets WHERE id=? AND project_id=?').get(target, r.project_id)))) {
      return res.status(400).json(fail('任务分组不存在或不属于该项目'));
    }
    patch.taskSetId = typeof target === 'string' && target ? target : null;
  }
  const config = getConfig();
  // 与单条更新一致：前置任务未完成时禁止标记完成
  if (patch.status && isDoneStatus(patch.status, config.task.statuses)) {
    for (const r of rows) {
      if (unfinishedDeps(depsOf(r.id), req.authUser!)) return res.status(400).json(fail(`${r.code} 的前置任务未完成`));
    }
  }
  const allowed: Record<string, string> = {
    status: 'status', assigneeId: 'assignee_id', dueDate: 'due_date', taskSetId: 'task_set_id',
    plannedStartAt: 'planned_start_at', plannedEndAt: 'planned_end_at', actualStartAt: 'actual_start_at',
  };
  const sets: string[] = []; const values: unknown[] = [];
  for (const [key, col] of Object.entries(allowed)) {
    if (key in patch) { sets.push(`${col}=?`); values.push((patch as Record<string, unknown>)[key] ?? null); }
  }
  if (patch.archive) sets.push('archived=1');
  if (!sets.length) return res.status(400).json(fail('无更新内容'));
  const ts = now();
  if ('status' in patch) {
    sets.push(`completed_at=CASE WHEN status_is_done(?) THEN COALESCE(completed_at, ?) ELSE NULL END`);
    values.push(patch.status, ts);
    // 实际开始随状态流转采集；重开清空并视目标状态重新开始计时，完成且缺失时以创建时间兜底
    if (!('actualStartAt' in patch)) {
      sets.push(`actual_start_at=CASE
        WHEN status_is_done(status)=1 AND status_is_done(?)=0 THEN CASE WHEN status_is_active(?) = 1 AND ? <> 'TODO' THEN ? ELSE NULL END
        WHEN status_is_done(?) = 1 THEN COALESCE(actual_start_at, created_at)
        WHEN status_is_active(?) = 1 AND ? <> 'TODO' THEN COALESCE(actual_start_at, ?)
        ELSE actual_start_at END`);
      values.push(patch.status, patch.status, patch.status, ts, patch.status, patch.status, patch.status, ts);
    }
  }
  sets.push('updated_at=?'); values.push(ts);
  sets.push('version=version+1');
  const me = currentActor(req);
  const placeholders = uniqueIds.map(() => '?').join(',');
  db.transaction(() => {
    db.prepare(`UPDATE tasks SET ${sets.join(',')} WHERE deleted_at IS NULL AND id IN (${placeholders})`).run(...values, ...uniqueIds);
    const log = db.prepare('INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)');
    for (const r of rows) {
      log.run(uid(), r.id, r.project_id, me, 'BATCH_CHANGED', JSON.stringify({ patch }), now());
      if (patch.status && patch.status !== r.status && r.assignee_id && r.assignee_id !== me) {
        writeInboxReminder(r.assignee_id, 'STATUS_CHANGED', r.id, { title: r.title, to: patch.status });
      }
      if (patch.assigneeId && patch.assigneeId !== r.assignee_id && patch.assigneeId !== me) {
        writeInboxReminder(patch.assigneeId, 'ASSIGNED', r.id, { title: r.title, code: r.code });
      }
    }
  })();
  res.json(ok({ updated: uniqueIds.length }));
});

// ---------- 企微通讯录同步（框架） ----------
// 扫码登录统一由 /api/auth/wecom/* 处理，此处只保留通讯录同步
extensions.post('/wecom/sync-contacts', requireAdmin, (_req, res) => {
  const config = getConfig();
  if (!config.notification.wecomEnabled || !config.notification.wecomSecret) {
    return res.status(400).json(fail('请先在设置中启用企业微信并填写 Secret'));
  }
  // 框架：真实环境下调用企微通讯录 API 获取成员并 upsert
  const users = db.prepare('SELECT id, name FROM users').all() as { id: string; name: string }[];
  const ts = now();
  for (const u of users) {
    db.prepare(`INSERT INTO wecom_contacts (wecom_user_id,name,synced_at,bound_user_id) VALUES (?,?,?,?)
      ON CONFLICT(wecom_user_id) DO UPDATE SET name=excluded.name, synced_at=excluded.synced_at`)
      .run(`mock-${u.id}`, u.name, ts, u.id);
  }
  db.prepare('INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,retry_count,created_at) VALUES (?,?,?,?,?,0,?)')
    .run(uid(), 'USER', 'contacts', 'INBOUND', 'SUCCESS', ts);
  res.json(ok({ synced: users.length, note: '演示模式：使用本地用户模拟企微通讯录' }));
});

extensions.get('/wecom/contacts', requireAdmin, (_req, res) => {
  const rows = db.prepare('SELECT * FROM wecom_contacts ORDER BY synced_at DESC').all() as Record<string, unknown>[];
  res.json(ok(rows.map((r) => ({
    wecomUserId: r.wecom_user_id, name: r.name, department: r.department,
    syncedAt: r.synced_at, boundUserId: r.bound_user_id,
  }))));
});
