import { Router } from 'express';
import { db } from '../db.js';
import { normalizeProjectPrefix, validateProjectPrefix, isPrefixTaken } from '../projectPrefix.js';
import { actor as currentActor, requireAdmin, type AuthUser } from '../auth.js';
import {
  canCreateProjectInCollection, canManageCollection, canViewProject, guardCollectionCreateProject,
  guardCollectionManage, guardCollectionView,
  collectionMemberIds, projectRow, refreshUsersProjectIds, visibleCollectionWhere,
  visibleProjectWhere, VISIBILITIES, withOwner,
  type CollectionRow,
} from '../visibility.js';
import { projectDto } from './index.js';
import type { ApiResponse, ProjectVisibility } from '@shared/types';

export const collectionRoutes = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });
const HEX = /^#[0-9A-Fa-f]{6}$/;
const validColor = (c: unknown) => c === null || c === undefined || c === '' || (typeof c === 'string' && HEX.test(c));

function buildCollection(c: CollectionRow, user: AuthUser) {
  const vis = visibleProjectWhere(user, 'p');
  const projectRows = db.prepare(`SELECT p.* FROM collection_projects cp
    JOIN projects p ON p.id=cp.project_id
    WHERE cp.collection_id=?${vis.sql} ORDER BY cp.sort_order, p.rowid`).all(c.id, ...vis.params) as Record<string, unknown>[];
  const projects = projectRows.map((p) => projectDto(p, user.id));
  const ids = projects.map((p) => p.id);
  let recordCount = 0;
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    recordCount = (db.prepare(`SELECT COUNT(*) AS n FROM project_records WHERE project_id IN (${ph})`).all(...ids) as { n: number }[])[0]?.n ?? 0;
  }
  let memberIds: string[] = [];
  try { memberIds = JSON.parse(c.member_ids || '[]') as string[]; } catch { /* ignore */ }
  return {
    id: c.id, name: c.name, code: c.code, description: c.description,
    ownerId: c.owner_id, memberIds, visibility: c.visibility, color: c.color,
    sortOrder: c.sort_order, archivedAt: c.archived_at,
    createdBy: c.created_by, updatedBy: c.updated_by,
    createdAt: c.created_at, updatedAt: c.updated_at,
    canManage: canManageCollection(user, c),
    canCreateProject: canCreateProjectInCollection(user, c),
    projects,
    summary: {
      projectCount: projects.length,
      activeCount: projects.filter((p) => p.status !== 'CLOSED').length,
      closedCount: projects.filter((p) => p.status === 'CLOSED').length,
      myOpen: projects.reduce((n, p) => n + (p.myOpen ?? 0), 0),
      myOverdue: projects.reduce((n, p) => n + (p.myOverdue ?? 0), 0),
      recordCount,
    },
  };
}

// ---------- 合集列表与详情 ----------
collectionRoutes.get('/collections', (req, res) => {
  const user = req.authUser!;
  const vc = visibleCollectionWhere(user, 'c');
  const rows = db.prepare(`SELECT c.* FROM project_collections c
    WHERE c.archived_at IS NULL${vc.sql} ORDER BY c.sort_order, c.created_at`).all(...vc.params) as CollectionRow[];
  res.json(ok(rows.map((c) => buildCollection(c, user))));
});

collectionRoutes.get('/collections/:id', (req, res) => {
  const c = guardCollectionView(req, res, req.params.id);
  if (!c) return;
  const user = req.authUser!;
  res.json(ok(buildCollection(c, user)));
});

// ---------- 仅管理员可建合集并指派负责人 ----------
collectionRoutes.post('/collections', requireAdmin, (req, res) => {
  const { name, code = null, description, ownerId, memberIds = [], visibility = 'private', color = null, sortOrder = 100 } = req.body as {
    name?: string; code?: string | null; description?: string; ownerId?: string;
    memberIds?: string[]; visibility?: ProjectVisibility; color?: string | null; sortOrder?: number;
  };
  if (!name?.trim()) return res.status(400).json(fail('合集名称必填'));
  if (!ownerId) return res.status(400).json(fail('请指派部门负责人'));
  if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(ownerId)) return res.status(400).json(fail('部门负责人不存在'));
  if (!VISIBILITIES.has(visibility)) return res.status(400).json(fail('合集可见性无效'));
  if (!validColor(color)) return res.status(400).json(fail('颜色格式应为 #RRGGBB'));
  const cleanCode = code?.trim() || null;
  if (cleanCode && db.prepare('SELECT 1 FROM project_collections WHERE code=?').get(cleanCode)) {
    return res.status(400).json(fail('合集编码已存在'));
  }
  const id = `col-${uid().slice(0, 8)}`; const ts = now(); const actor = currentActor(req);
  const members = [...new Set([ownerId, ...(Array.isArray(memberIds) ? memberIds : []).map(String)])];
  db.prepare(`INSERT INTO project_collections
    (id,name,code,description,owner_id,member_ids,visibility,color,sort_order,archived_at,created_by,updated_by,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,NULL,?,?,?,?)`)
    .run(id, name.trim(), cleanCode, description || null, ownerId, JSON.stringify(members),
      visibility, color || null, Number(sortOrder) || 0, actor, actor, ts, ts);
  const created = db.prepare('SELECT * FROM project_collections WHERE id=?').get(id) as CollectionRow;
  res.json(ok(buildCollection(created, req.authUser!)));
});

collectionRoutes.patch('/collections/:id', (req, res) => {
  const c = guardCollectionManage(req, res, req.params.id);
  if (!c) return;
  const user = req.authUser!;
  const isAdmin = user.role === 'admin';
  const patch = req.body as {
    name?: string; code?: string | null; description?: string; ownerId?: string;
    memberIds?: string[]; visibility?: ProjectVisibility; color?: string | null;
    sortOrder?: number; archivedAt?: string | null;
  };
  const adminOnly = ['ownerId', 'visibility', 'archivedAt'] as const;
  if (!isAdmin && adminOnly.some((k) => k in patch)) {
    return res.status(403).json(fail('仅管理员可调整负责人、可见范围或归档状态'));
  }
  const sets: string[] = []; const values: unknown[] = [];
  if (patch.name !== undefined) {
    if (!patch.name.trim()) return res.status(400).json(fail('合集名称不能为空'));
    sets.push('name=?'); values.push(patch.name.trim());
  }
  if (patch.code !== undefined) {
    const code = patch.code?.trim() || null;
    if (code && db.prepare('SELECT 1 FROM project_collections WHERE code=? AND id<>?').get(code, c.id)) {
      return res.status(400).json(fail('合集编码已存在'));
    }
    sets.push('code=?'); values.push(code);
  }
  if (patch.description !== undefined) { sets.push('description=?'); values.push(patch.description || null); }
  if (patch.ownerId !== undefined) {
    if (!patch.ownerId || !db.prepare('SELECT 1 FROM users WHERE id=?').get(patch.ownerId)) return res.status(400).json(fail('部门负责人不存在'));
    sets.push('owner_id=?'); values.push(patch.ownerId);
  }
  if (patch.ownerId !== undefined || patch.memberIds !== undefined) {
    const owner = patch.ownerId || c.owner_id;
    const base = patch.memberIds !== undefined
      ? (Array.isArray(patch.memberIds) ? patch.memberIds : []).map(String)
      : collectionMemberIds(c);
    let next = withOwner(base, owner);
    // 换负责人时移除旧负责人的成员身份，避免其继续保留查看/维护入口
    if (patch.ownerId !== undefined && patch.ownerId !== c.owner_id) {
      next = next.filter((id) => id !== c.owner_id);
    }
    sets.push('member_ids=?'); values.push(JSON.stringify(next));
  }
  if (patch.visibility !== undefined) {
    if (!VISIBILITIES.has(patch.visibility)) return res.status(400).json(fail('合集可见性无效'));
    sets.push('visibility=?'); values.push(patch.visibility);
  }
  if (patch.color !== undefined) {
    if (!validColor(patch.color)) return res.status(400).json(fail('颜色格式应为 #RRGGBB'));
    sets.push('color=?'); values.push(patch.color || null);
  }
  if (patch.sortOrder !== undefined) { sets.push('sort_order=?'); values.push(Number(patch.sortOrder) || 0); }
  if (patch.archivedAt !== undefined) { sets.push('archived_at=?'); values.push(patch.archivedAt || null); }
  if (!sets.length) return res.status(400).json(fail('无更新内容'));
  sets.push('updated_by=?', 'updated_at=?'); values.push(user.id, now(), c.id);
  db.prepare(`UPDATE project_collections SET ${sets.join(',')} WHERE id=?`).run(...values);
  const updated = db.prepare('SELECT * FROM project_collections WHERE id=?').get(c.id) as CollectionRow;
  res.json(ok(buildCollection(updated, user)));
});

collectionRoutes.delete('/collections/:id', requireAdmin, (req, res) => {
  const c = db.prepare('SELECT id FROM project_collections WHERE id=?').get(req.params.id);
  if (!c) return res.status(404).json(fail('合集不存在', 404));
  db.transaction(() => {
    db.prepare('DELETE FROM collection_projects WHERE collection_id=?').run(req.params.id);
    db.prepare('DELETE FROM project_collections WHERE id=?').run(req.params.id);
  })();
  res.json(ok({ id: req.params.id }));
});

// ---------- 合集内归属维护：拉入已有项目，或在合集上下文内新建项目 ----------
collectionRoutes.post('/collections/:id/projects', (req, res) => {
  const body = req.body as {
    projectId?: string; create?: boolean; name?: string; codePrefix?: string;
    description?: string; visibility?: ProjectVisibility; memberIds?: string[];
  };
  // 新建项目放开到合集成员；拉入/移出已有项目仍由负责人或管理员维护
  const c = body.create
    ? guardCollectionCreateProject(req, res, req.params.id)
    : guardCollectionManage(req, res, req.params.id);
  if (!c) return;
  const user = req.authUser!;

  if (body.create) {
    const { name, codePrefix, description, visibility = 'private', memberIds = [] } = body;
    if (!name?.trim()) return res.status(400).json(fail('项目名称必填'));
    const prefixErr = validateProjectPrefix(codePrefix);
    if (prefixErr) return res.status(400).json(fail(prefixErr));
    const prefix = normalizeProjectPrefix(codePrefix);
    if (!VISIBILITIES.has(visibility)) return res.status(400).json(fail('项目可见性无效'));
    const id = `p-${uid().slice(0, 8)}`; const ts = now();
    const members = withOwner((Array.isArray(memberIds) ? memberIds : []).map(String), user.id);
    try {
      db.transaction(() => {
        if (isPrefixTaken(prefix)) throw new Error('编号前缀已存在，请显式更换');
        db.prepare('INSERT INTO projects (id,name,code_prefix,next_seq,description,owner_id,member_ids,created_at,visibility) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(id, name.trim(), prefix, 1, description || null, user.id, JSON.stringify(members), ts, visibility);
        db.prepare('INSERT INTO collection_projects (collection_id,project_id,sort_order,added_by,added_at) VALUES (?,?,?,?,?)')
          .run(c.id, id, 0, user.id, ts);
        refreshUsersProjectIds(members);
      })();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      if (msg.includes('编号前缀已存在') || msg.includes('UNIQUE constraint failed: projects.code_prefix')) {
        return res.status(400).json(fail('编号前缀已存在，请显式更换'));
      }
      throw e;
    }
    const created = db.prepare('SELECT * FROM project_collections WHERE id=?').get(c.id) as CollectionRow;
    res.json(ok({ projectId: id, collection: buildCollection(created, user) }));
    return;
  }

  const projectId = String(body.projectId || '').trim();
  if (!projectId) return res.status(400).json(fail('请选择要拉入的项目'));
  const p = projectRow(projectId);
  // 不能通过合集探测或引用自己无权查看的项目
  if (!p || !canViewProject(user, p)) return res.status(403).json(fail('项目不存在或无权访问'));
  if (db.prepare('SELECT 1 FROM collection_projects WHERE collection_id=? AND project_id=?').get(c.id, projectId)) {
    return res.status(400).json(fail('该项目已在合集中'));
  }
  const maxOrder = (db.prepare('SELECT COALESCE(MAX(sort_order),0) AS n FROM collection_projects WHERE collection_id=?').get(c.id) as { n: number }).n;
  db.prepare('INSERT INTO collection_projects (collection_id,project_id,sort_order,added_by,added_at) VALUES (?,?,?,?,?)')
    .run(c.id, projectId, maxOrder + 1, user.id, now());
  const updated = db.prepare('SELECT * FROM project_collections WHERE id=?').get(c.id) as CollectionRow;
  res.json(ok(buildCollection(updated, user)));
});

collectionRoutes.delete('/collections/:id/projects/:projectId', (req, res) => {
  const c = guardCollectionManage(req, res, req.params.id);
  if (!c) return;
  db.prepare('DELETE FROM collection_projects WHERE collection_id=? AND project_id=?').run(c.id, req.params.projectId);
  const updated = db.prepare('SELECT * FROM project_collections WHERE id=?').get(c.id) as CollectionRow;
  const user = req.authUser!;
  res.json(ok(buildCollection(updated, user)));
});
