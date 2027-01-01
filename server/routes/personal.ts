import { Router } from 'express';
import { db } from '../db.js';
import { getConfig } from '../config.js';
import { listResult, selectRows } from '../pagination.js';
import { isDoneStatus, knownStatusKeys } from '@shared/status';
import type { ApiResponse, TaskStatus } from '@shared/types';

// 个人空间：独立于正式项目与编号体系，只按 user_id 隔离，不进入任何项目/统计/搜索链路
export const personalRoutes = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });

type PersonalStatus = TaskStatus;
type PersonalRow = {
  id: string; user_id: string; title: string; description: string | null;
  status: PersonalStatus; due_date: string | null; sort_order: number;
  created_at: string; updated_at: string; completed_at: string | null;
};
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function dto(r: PersonalRow) {
  return {
    id: r.id, title: r.title, description: r.description, status: r.status,
    dueDate: r.due_date, createdAt: r.created_at, updatedAt: r.updated_at, completedAt: r.completed_at,
  };
}

function validDueDate(v: unknown): string | null | undefined {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || !DATE_RE.test(v)) return undefined;
  return v;
}

personalRoutes.get('/personal/tasks', (req, res) => {
  const userId = req.authUser!.id;
  const { rows, total, paging } = selectRows<PersonalRow>(req, `SELECT * FROM personal_tasks WHERE user_id=?
    ORDER BY status_is_done(status), due_date IS NULL, due_date, created_at DESC`, [userId]);
  res.json(ok(listResult(rows.map(dto), total, paging)));
});

personalRoutes.post('/personal/tasks', (req, res) => {
  const userId = req.authUser!.id;
  const { title, description, dueDate } = req.body as { title?: string; description?: string; dueDate?: string | null };
  if (!title?.trim()) return res.status(400).json(fail('任务标题必填'));
  const due = validDueDate(dueDate);
  if (due === undefined) return res.status(400).json(fail('截止日期格式应为 YYYY-MM-DD'));
  const id = `pt-${uid().slice(0, 12)}`;
  const ts = now();
  db.prepare(`INSERT INTO personal_tasks (id,user_id,title,description,status,due_date,sort_order,created_at,updated_at,completed_at)
    VALUES (?,?,?,?,?,?,?,?,?,NULL)`)
    .run(id, userId, title.trim(), description?.trim() || null, 'TODO', due, 0, ts, ts);
  const created = db.prepare('SELECT * FROM personal_tasks WHERE id=? AND user_id=?').get(id, userId) as PersonalRow;
  res.json(ok(dto(created)));
});

personalRoutes.patch('/personal/tasks/:id', (req, res) => {
  const userId = req.authUser!.id;
  const row = db.prepare('SELECT * FROM personal_tasks WHERE id=? AND user_id=?').get(req.params.id, userId) as PersonalRow | undefined;
  if (!row) return res.status(404).json(fail('个人任务不存在', 404));
  const patch = req.body as { title?: string; description?: string; status?: PersonalStatus; dueDate?: string | null };
  const sets: string[] = []; const values: unknown[] = [];
  if ('title' in patch) {
    if (!patch.title?.trim()) return res.status(400).json(fail('任务标题不能为空'));
    sets.push('title=?'); values.push(patch.title.trim());
  }
  if ('description' in patch) { sets.push('description=?'); values.push(patch.description?.trim() || null); }
  if ('dueDate' in patch) {
    const due = validDueDate(patch.dueDate);
    if (due === undefined) return res.status(400).json(fail('截止日期格式应为 YYYY-MM-DD'));
    sets.push('due_date=?'); values.push(due);
  }
  if ('status' in patch) {
    const statuses = getConfig().task.statuses;
    if (!patch.status || !knownStatusKeys(statuses).includes(patch.status)) return res.status(400).json(fail('状态无效'));
    sets.push('status=?', 'completed_at=?');
    values.push(patch.status, isDoneStatus(patch.status, statuses) ? now() : null);
  }
  if (!sets.length) return res.status(400).json(fail('无更新内容'));
  sets.push('updated_at=?'); values.push(now());
  db.prepare(`UPDATE personal_tasks SET ${sets.join(',')} WHERE id=? AND user_id=?`).run(...values, req.params.id, userId);
  const updated = db.prepare('SELECT * FROM personal_tasks WHERE id=? AND user_id=?').get(req.params.id, userId) as PersonalRow;
  res.json(ok(dto(updated)));
});

personalRoutes.delete('/personal/tasks/:id', (req, res) => {
  const userId = req.authUser!.id;
  const result = db.prepare('DELETE FROM personal_tasks WHERE id=? AND user_id=?').run(req.params.id, userId);
  if (!result.changes) return res.status(404).json(fail('个人任务不存在', 404));
  res.json(ok({ id: req.params.id }));
});
