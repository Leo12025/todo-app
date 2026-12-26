import type { Request, Response } from 'express';
import { db } from './db.js';
import type { AuthUser } from './auth.js';
import type { ProjectPermission, ProjectPermissionRole, ProjectStatus, ProjectVisibility } from '@shared/types';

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
export const SENSITIVITIES = new Set(['normal', 'sensitive', 'confidential']);
export const NO_PERMISSION = '你没有权限查看该项目';
export const NO_COLLECTION_PERMISSION = '你没有权限访问该项目合集';

export function projectRow(id: string): ProjectRow | undefined {
  return db.prepare('SELECT * FROM projects WHERE id=?').get(id) as ProjectRow | undefined;
}

export function memberIdsOf(p: ProjectRow): string[] {
  try { return JSON.parse(p.member_ids || '[]') as string[]; } catch { return []; }
}

/** 用户是否为某项目所属合集的负责人（只在其负责的合集范围内生效） */
export function isCollectionOwnerOfProject(userId: string, projectId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM collection_projects cp
    JOIN project_collections c ON c.id=cp.collection_id
    WHERE cp.project_id=? AND c.owner_id=? LIMIT 1`).get(projectId, userId);
}

/** 负责人可见的合集内项目 SQL 片段（projectAlias 为 projects 表别名） */
const collectionOwnerSql = (projectAlias: string) =>
  `EXISTS (SELECT 1 FROM collection_projects cp JOIN project_collections c ON c.id=cp.collection_id
    WHERE cp.project_id=${projectAlias}.id AND c.owner_id=?)`;

/** 可见性：public 所有登录用户可见；private/member 仅所有者、项目成员、所属合集负责人与管理员可见 */
export function canViewProject(user: AuthUser, p: ProjectRow): boolean {
  if (user.role === 'admin') return true;
  if (p.visibility === 'public') return true;
  if (p.owner_id === user.id || memberIdsOf(p).includes(user.id)) return true;
  return isCollectionOwnerOfProject(user.id, p.id);
}

/** 项目级写权限：管理员或项目所有者可改项目设置/结项；结项后的项目只读 */
export function canWriteProject(user: AuthUser, p: ProjectRow): boolean {
  if (p.status === 'CLOSED') return false;
  return user.role === 'admin' || p.owner_id === user.id;
}

/**
 * 任务级写权限：管理员、项目负责人、项目成员，以及该项目所属任一合集的负责人。
 * 合集负责人仅在其负责合集内的项目上获得查看与任务操作权，不改项目设置或可见性；结项项目只读。
 */
export function canWriteProjectTasks(user: AuthUser, p: ProjectRow): boolean {
  if (p.status === 'CLOSED') return false;
  if (!canViewProject(user, p)) return false;
  return user.role === 'admin' || p.owner_id === user.id || memberIdsOf(p).includes(user.id)
    || isCollectionOwnerOfProject(user.id, p.id);
}

/**
 * 派生当前用户在某项目上的权限说明，供项目卡片与「我的权限」视图展示。
 * 只应对已通过 canViewProject 的项目调用；判定与 canWriteProject / canWriteProjectTasks 同源，
 * 前端仅用于展示与收敛按钮，真正的写权限仍以后端守卫为准。
 */
export function projectPermission(user: AuthUser, p: ProjectRow): ProjectPermission {
  const viaCollections = (db.prepare(`SELECT c.name FROM collection_projects cp
    JOIN project_collections c ON c.id=cp.collection_id
    WHERE cp.project_id=? AND c.owner_id=? ORDER BY c.sort_order, c.created_at`)
    .all(p.id, user.id) as { name: string }[]).map((r) => r.name);
  const isAdmin = user.role === 'admin';
  const isOwner = p.owner_id === user.id;
  const isMember = memberIdsOf(p).includes(user.id);
  const isCollectionOwner = viaCollections.length > 0;
  const role: ProjectPermissionRole = isAdmin ? 'admin'
    : isOwner ? 'owner'
      : isMember ? 'member'
        : isCollectionOwner ? 'collectionOwner' : 'viewer';
  const closed = p.status === 'CLOSED';
  const visible = canViewProject(user, p);
  return {
    role, viaCollections,
    canWriteTasks: visible && !closed && (isAdmin || isOwner || isMember || isCollectionOwner),
    canEditProject: visible && !closed && (isAdmin || isOwner),
    readOnlyReason: closed ? 'closed' : (role === 'viewer' ? 'public' : null),
  };
}

/** 生成项目可见性 SQL 条件（用于 JOIN projects p 的查询）
 *  owner/member 关系走 017 物化的 project_members（索引驱动），合集负责人仍用 EXISTS 子查询。 */
export function visibleProjectWhere(user: AuthUser, alias = 'p'): { sql: string; params: string[] } {
  if (user.role === 'admin') return { sql: '', params: [] };
  return {
    sql: ` AND (${alias}.visibility='public' OR ${alias}.owner_id=? OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=${alias}.id AND pm.user_id=?) OR ${collectionOwnerSql(alias)})`,
    params: [user.id, user.id, user.id],
  };
}

/** 项目 OR 任务表按可见项目过滤（用于直接查 tasks t 且无 JOIN projects 的场景） */
export function visibleTaskProjectWhere(user: AuthUser, taskAlias = 't'): { sql: string; params: string[] } {
  if (user.role === 'admin') return { sql: '', params: [] };
  return {
    sql: ` AND EXISTS (SELECT 1 FROM projects vp WHERE vp.id=${taskAlias}.project_id
      AND (vp.visibility='public' OR vp.owner_id=? OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=vp.id AND pm.user_id=?) OR ${collectionOwnerSql('vp')}))`,
    params: [user.id, user.id, user.id],
  };
}

/** 单条 SQL 取得可见项目 ID，取代「全表读取 + 每项目一次权限查询」的 N+1 */
export function visibleProjectIds(user: AuthUser): string[] {
  if (user.role === 'admin') {
    return (db.prepare('SELECT id FROM projects').all() as { id: string }[]).map((r) => r.id);
  }
  const rows = db.prepare(`SELECT p.id FROM projects p
    WHERE p.visibility='public' OR p.owner_id=?
      OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=?)
      OR EXISTS (SELECT 1 FROM collection_projects cp JOIN project_collections c ON c.id=cp.collection_id
        WHERE cp.project_id=p.id AND c.owner_id=?)`).all(user.id, user.id, user.id) as { id: string }[];
  return rows.map((r) => r.id);
}

/** 启动时对账一次物化关系，兼容触发器建立前的历史数据或外部直接改库 */
export function rebuildProjectMembers(): void {
  db.transaction(() => {
    db.prepare('DELETE FROM project_members').run();
    db.prepare(`INSERT OR IGNORE INTO project_members (user_id,project_id,source)
      SELECT owner_id, id, 'owner' FROM projects WHERE owner_id IS NOT NULL AND owner_id <> ''`).run();
    db.prepare(`INSERT OR IGNORE INTO project_members (user_id,project_id,source)
      SELECT je.value, p.id, 'member' FROM projects p,
        json_each(CASE WHEN json_valid(p.member_ids) THEN p.member_ids ELSE '[]' END) je
      WHERE typeof(je.value)='text' AND je.value <> ''`).run();
  })();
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

/** 统一的「任务级写入」守卫：建任务/改任务/留言/附件等，按 canWriteProjectTasks 判定 */
export function guardProjectTaskWrite(req: Request, res: Response, projectId: string): ProjectRow | null {
  const user = req.authUser;
  if (!user) { res.status(401).json({ code: 401, data: null, message: '请先登录' }); return null; }
  const p = projectRow(projectId);
  if (!p || !canViewProject(user, p)) {
    res.status(403).json({ code: 403, data: null, message: NO_PERMISSION });
    return null;
  }
  if (!canWriteProjectTasks(user, p)) {
    res.status(403).json({ code: 403, data: null, message: p.status === 'CLOSED' ? '项目已结项，仅可查看与导出记录单' : '你没有权限操作该项目内的任务' });
    return null;
  }
  return p;
}

/** 字段级权限：normal 项目可见即可；sensitive 额外限创建人/负责人/授权人；confidential 仅管理员、项目负责人与显式授权 */
export interface SensitivityTask {
  id?: string;
  sensitivity?: string | null;
  assignee_id?: string | null;
  created_by?: string | null;
}

export function canViewTask(user: AuthUser, task: SensitivityTask, project: ProjectRow): boolean {
  if (!canViewProject(user, project)) return false;
  const level = task.sensitivity || 'normal';
  if (level === 'normal') return true;
  if (user.role === 'admin' || project.owner_id === user.id) return true;
  if (task.id && db.prepare('SELECT 1 FROM task_viewers WHERE task_id=? AND user_id=?').get(task.id, user.id)) return true;
  if (level === 'sensitive' && (task.assignee_id === user.id || task.created_by === user.id)) return true;
  return false;
}

/** 字段级写权限：先满足项目任务写权限，再满足任务可见范围 */
export function canWriteTask(user: AuthUser, task: SensitivityTask, project: ProjectRow): boolean {
  return canWriteProjectTasks(user, project) && canViewTask(user, task, project);
}

/** 任务级字段可见性 SQL 片段（追加到含 tasks 别名的查询 WHERE 后；与 visibleTaskProjectWhere 叠加） */
export function visibleTaskWhere(user: AuthUser, alias = 't'): { sql: string; params: string[] } {
  if (user.role === 'admin') return { sql: '', params: [] };
  return {
    sql: ` AND (COALESCE(${alias}.sensitivity,'normal')='normal'
      OR EXISTS (SELECT 1 FROM projects sp WHERE sp.id=${alias}.project_id AND sp.owner_id=?)
      OR EXISTS (SELECT 1 FROM task_viewers tv WHERE tv.task_id=${alias}.id AND tv.user_id=?)
      OR (COALESCE(${alias}.sensitivity,'normal')='sensitive' AND (${alias}.assignee_id=? OR ${alias}.created_by=?)))`,
    params: [user.id, user.id, user.id, user.id],
  };
}

/** 由 taskId 反查项目并做可见性校验 */
export function guardTaskView(req: Request, res: Response, taskId: string): { task: Record<string, unknown>; project: ProjectRow } | null {
  const user = req.authUser;
  if (!user) { res.status(401).json({ code: 401, data: null, message: '请先登录' }); return null; }
  const task = db.prepare('SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL').get(taskId) as Record<string, unknown> | undefined;
  if (!task) { res.status(404).json({ code: 404, data: null, message: '任务不存在' }); return null; }
  const project = projectRow(task.project_id as string);
  if (!project || !canViewTask(user, task, project)) {
    res.status(403).json({ code: 403, data: null, message: NO_PERMISSION });
    return null;
  }
  return { task, project };
}

export function guardTaskWrite(req: Request, res: Response, taskId: string): { task: Record<string, unknown>; project: ProjectRow } | null {
  const found = guardTaskView(req, res, taskId);
  if (!found) return null;
  const user = req.authUser!;
  if (!canWriteTask(user, found.task, found.project)) {
    res.status(403).json({ code: 403, data: null, message: found.project.status === 'CLOSED' ? '项目已结项，仅可查看与导出记录单' : '你没有权限操作该任务' });
    return null;
  }
  return found;
}

// ---------- 项目合集 ----------
// 合集只做部门归档分组，不放大合集外项目的可见性：合集负责人仅对其负责合集内的项目
// 具备查看与任务操作权（canViewProject / canWriteProjectTasks），仍不改项目设置或可见性。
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

/** 合集内新建项目权限：管理员、部门负责人或合集成员；归档合集只读 */
export function canCreateProjectInCollection(user: AuthUser, c: CollectionRow): boolean {
  if (c.archived_at) return false;
  return user.role === 'admin' || c.owner_id === user.id || collectionMemberIds(c).includes(user.id);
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

export function guardCollectionCreateProject(req: Request, res: Response, id: string): CollectionRow | null {
  const user = req.authUser;
  if (!user) { res.status(401).json({ code: 401, data: null, message: '请先登录' }); return null; }
  const c = collectionRow(id);
  if (!c || !canCreateProjectInCollection(user, c)) {
    res.status(403).json({ code: 403, data: null, message: c?.archived_at ? '合集已归档，仅可查看' : NO_COLLECTION_PERMISSION });
    return null;
  }
  return c;
}

// ---------- 权限关联同步 ----------
// 成员↔项目的关联存了两处：projects.member_ids 是可见性判断的真相源，
// users.project_ids 只是成员管理页的展示字段。所有写操作必须双向同步，否则
// 会出现「成员页勾了项目却不生效」或「项目改了成员但成员页显示旧值」。

function parseIds(raw: unknown): string[] {
  try { return JSON.parse((raw as string) || '[]') as string[]; } catch { return []; }
}

/** 从 projects.member_ids 派生某成员所属项目（权限真相源；结项项目只读，不参与成员编辑） */
export function projectIdsOfUser(userId: string): string[] {
  const rows = db.prepare(`SELECT pm.project_id AS id FROM project_members pm
    JOIN projects p ON p.id=pm.project_id WHERE pm.user_id=? AND p.status<>'CLOSED'`).all(userId) as { id: string }[];
  return rows.map((r) => r.id);
}

/** 刷新 users.project_ids 冗余字段，使其与 projects.member_ids 一致 */
export function refreshUserProjectIds(userId: string): void {
  db.prepare('UPDATE users SET project_ids=? WHERE id=?').run(JSON.stringify(projectIdsOfUser(userId)), userId);
}

/** 刷新一批用户的 project_ids 冗余字段 */
export function refreshUsersProjectIds(userIds: Iterable<string>): void {
  for (const id of new Set(userIds)) refreshUserProjectIds(id);
}

/**
 * 按给定项目列表同步某成员的项目关联：直接改 projects.member_ids（权限真相源），并回写冗余字段。
 * 项目 owner 始终保留在成员列表中，避免误移除造成 owner 权限视图异常。
 */
export function setUserProjectMemberships(userId: string, projectIds: string[]): void {
  const wanted = new Set(projectIds);
  const rows = db.prepare("SELECT id, owner_id, member_ids FROM projects WHERE status<>'CLOSED'").all() as { id: string; owner_id: string; member_ids: string }[];
  const update = db.prepare('UPDATE projects SET member_ids=? WHERE id=?');
  for (const r of rows) {
    const members = parseIds(r.member_ids);
    const has = members.includes(userId);
    const should = wanted.has(r.id) || r.owner_id === userId;
    if (has === should) continue;
    const next = should ? [...members, userId] : members.filter((id) => id !== userId);
    update.run(JSON.stringify([...new Set(next)]), r.id);
  }
  refreshUserProjectIds(userId);
}

/** 项目成员变更后，回写变更前后的所有相关用户的 project_ids 冗余字段 */
export function syncProjectMembersToUsers(before: string[], after: string[]): void {
  refreshUsersProjectIds([...before, ...after]);
}

/** 查询某成员作为负责人的项目与合集，用于删除前的关联校验 */
export function ownerRelationsOf(userId: string): { projects: string[]; collections: string[] } {
  const projects = (db.prepare('SELECT name FROM projects WHERE owner_id=?').all(userId) as { name: string }[]).map((r) => r.name);
  const collections = (db.prepare('SELECT name FROM project_collections WHERE owner_id=?').all(userId) as { name: string }[]).map((r) => r.name);
  return { projects, collections };
}

/** 删除成员时，从所有项目/合集的成员列表移除该 ID（须在事务内调用） */
export function detachUserFromMemberLists(userId: string): void {
  const projects = db.prepare('SELECT id, member_ids FROM projects').all() as { id: string; member_ids: string }[];
  for (const p of projects) {
    const members = parseIds(p.member_ids);
    if (!members.includes(userId)) continue;
    db.prepare('UPDATE projects SET member_ids=? WHERE id=?')
      .run(JSON.stringify(members.filter((id) => id !== userId)), p.id);
  }
  const collections = db.prepare('SELECT id, member_ids FROM project_collections').all() as { id: string; member_ids: string }[];
  for (const c of collections) {
    const members = parseIds(c.member_ids);
    if (!members.includes(userId)) continue;
    db.prepare('UPDATE project_collections SET member_ids=? WHERE id=?')
      .run(JSON.stringify(members.filter((id) => id !== userId)), c.id);
  }
}

/** 项目成员列表补全 owner，保证 owner 永远在成员列表内 */
export function withOwner(memberIds: string[], ownerId: string): string[] {
  return [...new Set([ownerId, ...memberIds])];
}
