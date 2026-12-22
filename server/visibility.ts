import type { Request, Response } from 'express';
import { db } from './db.js';
import type { AuthUser } from './auth.js';
import type { ProjectStatus, ProjectVisibility } from '@shared/types';

export interface ProjectRow {
  id: string;
  name: string;
  code_prefix: string;
  next_seq: number;
  description: string | null;
  owner_id: string;
  member_ids: string;
  created_at: string;
  visibility: ProjectVisibility;
  visibility_updated_at: string | null;
  visibility_updated_by: string | null;
  status: ProjectStatus;
  closed_at: string | null;
  closed_by: string | null;
  closure_summary: string | null;
  closure_meta: string;
}

export interface CollectionRow {
  id: string;
  name: string;
  code: string | null;
  description: string | null;
  owner_id: string;
  member_ids: string;
  visibility: ProjectVisibility;
  color: string | null;
  sort_order: number;
  archived_at: string | null;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export const VISIBILITIES = new Set<ProjectVisibility>(['public', 'private', 'member']);
export const NO_PERMISSION = '你没有权限查看该项目';
export const NO_COLLECTION_PERMISSION = '你没有权限访问该项目合集';

export function projectRow(id: string): ProjectRow | undefined {
  return db.prepare('SELECT * FROM projects WHERE id=?').get(id) as ProjectRow | undefined;
}

export function memberIdsOf(p: ProjectRow): string[] {
  try { return JSON.parse(p.member_ids || '[]') as string[]; } catch { return []; }
}

/** 可见性：public 所有登录用户可见；private/member 仅所有者、项目成员与管理员可见 */
export function canViewProject(user: AuthUser, p: ProjectRow): boolean {
  if (user.role === 'admin') return true;
  if (p.visibility === 'public') return true;
  return p.owner_id === user.id || memberIdsOf(p).includes(user.id);
}

/** 写权限：管理员或项目所有者可写；结项后的项目只读，不能修改业务数据 */
export function canWriteProject(user: AuthUser, p: ProjectRow): boolean {
  if (p.status === 'CLOSED') return false;
  return user.role === 'admin' || p.owner_id === user.id;
}

/** 生成项目可见性 SQL 条件（用于 JOIN projects p 的查询） */
export function visibleProjectWhere(user: AuthUser, alias = 'p'): { sql: string; params: string[] } {
  if (user.role === 'admin') return { sql: '', params: [] };
  return {
    sql: ` AND (${alias}.visibility='public' OR ${alias}.owner_id=? OR EXISTS (SELECT 1 FROM json_each(${alias}.member_ids) je WHERE je.value=?))`,
    params: [user.id, user.id],
  };
}

/** 项目 OR 任务表按可见项目过滤（用于直接查 tasks t 且无 JOIN projects 的场景） */
export function visibleTaskProjectWhere(user: AuthUser, taskAlias = 't'): { sql: string; params: string[] } {
  if (user.role === 'admin') return { sql: '', params: [] };
  return {
    sql: ` AND EXISTS (SELECT 1 FROM projects vp WHERE vp.id=${taskAlias}.project_id
      AND (vp.visibility='public' OR vp.owner_id=? OR EXISTS (SELECT 1 FROM json_each(vp.member_ids) je WHERE je.value=?)))`,
    params: [user.id, user.id],
  };
}

export function visibleProjectIds(user: AuthUser): string[] {
  const rows = db.prepare('SELECT * FROM projects').all() as ProjectRow[];
  return rows.filter((p) => canViewProject(user, p)).map((p) => p.id);
}

/** 统一的项目可见性守卫：无权限时返回 null 并已发送 403（不泄露项目是否存在） */
export function guardProjectView(req: Request, res: Response, projectId: string): ProjectRow | null {
  const user = req.authUser;
  if (!user) { res.status(401).json({ code: 401, data: null, message: '请先登录' }); return null; }
  const p = projectRow(projectId);
  if (!p || !canViewProject(user, p)) {
    res.status(403).json({ code: 403, data: null, message: NO_PERMISSION });
    return null;
  }
  return p;
}

/** 统一的项目写入守卫：无权限返回 403；已结项项目返回 400 */
export function guardProjectWrite(req: Request, res: Response, projectId: string): ProjectRow | null {
  const user = req.authUser;
  if (!user) { res.status(401).json({ code: 401, data: null, message: '请先登录' }); return null; }
  const p = projectRow(projectId);
  if (!p || !canViewProject(user, p)) {
    res.status(403).json({ code: 403, data: null, message: NO_PERMISSION });
    return null;
  }
  if (!canWriteProject(user, p)) {
    res.status(403).json({ code: 403, data: null, message: p.status === 'CLOSED' ? '项目已结项，仅可查看与导出记录单' : '你没有权限修改该项目' });
    return null;
  }
  return p;
}

/** 由 taskId 反查项目并做可见性校验 */
export function guardTaskView(req: Request, res: Response, taskId: string): { task: Record<string, unknown>; project: ProjectRow } | null {
  const user = req.authUser;
  if (!user) { res.status(401).json({ code: 401, data: null, message: '请先登录' }); return null; }
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as Record<string, unknown> | undefined;
  if (!task) { res.status(404).json({ code: 404, data: null, message: '任务不存在' }); return null; }
  const project = projectRow(task.project_id as string);
  if (!project || !canViewProject(user, project)) {
    res.status(403).json({ code: 403, data: null, message: NO_PERMISSION });
    return null;
  }
  return { task, project };
}

export function guardTaskWrite(req: Request, res: Response, taskId: string): { task: Record<string, unknown>; project: ProjectRow } | null {
  const found = guardTaskView(req, res, taskId);
  if (!found) return null;
  const user = req.authUser!;
  if (!canWriteProject(user, found.project)) {
    res.status(403).json({ code: 403, data: null, message: found.project.status === 'CLOSED' ? '项目已结项，仅可查看与导出记录单' : '你没有权限修改该任务' });
    return null;
  }
  return found;
}

// ---------- 项目合集 ----------
// 合集只做部门归档分组，权限独立于项目；任何合集入口里的项目仍必须经过 canViewProject / visibleProjectWhere
export function collectionRow(id: string): CollectionRow | undefined {
  return db.prepare('SELECT * FROM project_collections WHERE id=?').get(id) as CollectionRow | undefined;
}

export function collectionMemberIds(c: CollectionRow): string[] {
  try { return JSON.parse(c.member_ids || '[]') as string[]; } catch { return []; }
}

export function canViewCollection(user: AuthUser, c: CollectionRow): boolean {
  if (user.role === 'admin') return true;
  if (c.visibility === 'public') return true;
  return c.owner_id === user.id || collectionMemberIds(c).includes(user.id);
}

/** 合集维护权限：管理员或管理员指派的部门负责人；归档合集只读 */
export function canManageCollection(user: AuthUser, c: CollectionRow): boolean {
  if (c.archived_at) return false;
  return user.role === 'admin' || c.owner_id === user.id;
}

export function visibleCollectionWhere(user: AuthUser, alias = 'c'): { sql: string; params: string[] } {
  if (user.role === 'admin') return { sql: '', params: [] };
  return {
    sql: ` AND (${alias}.visibility='public' OR ${alias}.owner_id=? OR EXISTS (SELECT 1 FROM json_each(${alias}.member_ids) je WHERE je.value=?))`,
    params: [user.id, user.id],
  };
}

export function guardCollectionView(req: Request, res: Response, id: string): CollectionRow | null {
  const user = req.authUser;
  if (!user) { res.status(401).json({ code: 401, data: null, message: '请先登录' }); return null; }
  const c = collectionRow(id);
  if (!c || !canViewCollection(user, c)) {
    res.status(403).json({ code: 403, data: null, message: NO_COLLECTION_PERMISSION });
    return null;
  }
  return c;
}

export function guardCollectionManage(req: Request, res: Response, id: string): CollectionRow | null {
  const user = req.authUser;
  if (!user) { res.status(401).json({ code: 401, data: null, message: '请先登录' }); return null; }
  const c = collectionRow(id);
  if (!c || !canManageCollection(user, c)) {
    res.status(403).json({ code: 403, data: null, message: c?.archived_at ? '合集已归档，仅可查看' : NO_COLLECTION_PERMISSION });
    return null;
  }
  return c;
}
