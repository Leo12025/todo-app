import { Router } from 'express';
import { db } from '../db.js';
import { actor as currentActor, requireAdmin } from '../auth.js';
import { getTaskTags, setTaskTags, recommendTags } from '../tags.js';
import { safeJson } from '../pagination.js';
import { guardProjectView, guardProjectWrite, guardTaskView, guardTaskWrite, projectRow, visibleTaskProjectWhere, visibleTaskWhere, VISIBILITIES } from '../visibility.js';
import type { AuthUser } from '../auth.js';
import type { ApiResponse, ProjectVisibility } from '@shared/types';

export const tagRoutes = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });

const HEX = /^#[0-9A-Fa-f]{6}$/;
const validColor = (c: unknown) => c === null || c === undefined || c === '' || (typeof c === 'string' && HEX.test(c));

function mapGroup(r: Record<string, unknown>) {
  return {
    id: r.id as string, code: r.code as string, name: r.name as string,
    color: (r.color as string) ?? null, sortOrder: (r.sort_order as number) ?? 0,
    isSystem: !!r.is_system, ownerId: (r.owner_id as string) ?? null,
    tagCount: (r.tag_count as number) ?? 0,
    createdAt: r.created_at as string, updatedAt: r.updated_at as string,
  };
}

// ---------- 标签组 ----------
tagRoutes.get('/tag-groups', (_req, res) => {
  const rows = db.prepare(`SELECT g.*, (SELECT COUNT(*) FROM tags t WHERE t.group_id=g.id) AS tag_count
    FROM tag_groups g ORDER BY g.sort_order, g.created_at LIMIT 200`).all() as Record<string, unknown>[];
  res.json(ok(rows.map(mapGroup)));
});

tagRoutes.post('/tag-groups', requireAdmin, (req, res) => {
  const { name, code, color = null, sortOrder = 100 } = req.body as {
    name?: string; code?: string; color?: string | null; sortOrder?: number;
  };
  if (!name?.trim() || !code?.trim()) return res.status(400).json(fail('标签组名称与编码必填'));
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,49}$/.test(code.trim())) return res.status(400).json(fail('编码仅支持字母开头、字母数字下划线或连字符'));
  if (!validColor(color)) return res.status(400).json(fail('颜色格式应为 #RRGGBB'));
  if (db.prepare('SELECT 1 FROM tag_groups WHERE code=?').get(code.trim())) return res.status(400).json(fail('标签组编码已存在'));
  const id = `tg-${uid().slice(0, 8)}`; const ts = now();
  db.prepare(`INSERT INTO tag_groups (id,code,name,color,sort_order,is_system,owner_id,created_at,updated_at)
    VALUES (?,?,?,?,?,0,?,?,?)`).run(id, code.trim(), name.trim(), color || null, Number(sortOrder) || 0, currentActor(req), ts, ts);
  res.json(ok(mapGroup(db.prepare('SELECT * FROM tag_groups WHERE id=?').get(id) as Record<string, unknown>)));
});

tagRoutes.put('/tag-groups/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM tag_groups WHERE id=?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json(fail('标签组不存在', 404));
  const { name, color, sortOrder } = req.body as { name?: string; color?: string | null; sortOrder?: number };
  const sets: string[] = []; const values: unknown[] = [];
  if (name !== undefined) { if (!name.trim()) return res.status(400).json(fail('名称不能为空')); sets.push('name=?'); values.push(name.trim()); }
  if (color !== undefined) { if (!validColor(color)) return res.status(400).json(fail('颜色格式应为 #RRGGBB')); sets.push('color=?'); values.push(color || null); }
  if (sortOrder !== undefined) { sets.push('sort_order=?'); values.push(Number(sortOrder) || 0); }
  if (!sets.length) return res.status(400).json(fail('无更新内容'));
  sets.push('updated_at=?'); values.push(now(), req.params.id);
  db.prepare(`UPDATE tag_groups SET ${sets.join(',')} WHERE id=?`).run(...values);
  res.json(ok(mapGroup(db.prepare('SELECT * FROM tag_groups WHERE id=?').get(req.params.id) as Record<string, unknown>)));
});

tagRoutes.delete('/tag-groups/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM tag_groups WHERE id=?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json(fail('标签组不存在', 404));
  if (row.is_system) return res.status(400).json(fail('系统内置标签组不可删除'));
  const tagCount = (db.prepare('SELECT COUNT(*) AS n FROM tags WHERE group_id=?').get(req.params.id) as { n: number }).n;
  if (tagCount > 0) return res.status(400).json(fail(`标签组内还有 ${tagCount} 个标签，请先清空后再删除`));
  db.prepare('DELETE FROM tag_groups WHERE id=?').run(req.params.id);
  res.json(ok({ id: req.params.id }));
});

// ---------- 标签 ----------
function mapTag(r: Record<string, unknown>) {
  return {
    id: r.id as string, groupId: r.group_id as string,
    groupName: (r.group_name as string) ?? '', groupCode: (r.group_code as string) ?? '',
    name: r.name as string, code: (r.code as string) ?? null, color: (r.color as string) ?? null,
    sortOrder: (r.sort_order as number) ?? 0, isSystem: !!r.is_system, ownerId: (r.owner_id as string) ?? null,
    taskCount: (r.task_count as number) ?? 0,
    createdAt: r.created_at as string, updatedAt: r.updated_at as string,
  };
}

/** 标签统计的任务数只计入当前用户可见的任务，避免通过标签计数探测敏感任务 */
function tagSelect(user: AuthUser): { sql: string; params: string[] } {
  const vp = visibleTaskProjectWhere(user, 't');
  const vt = visibleTaskWhere(user, 't');
  return {
    sql: `SELECT tg.*, g.name AS group_name, g.code AS group_code,
      (SELECT COUNT(*) FROM task_tags tt JOIN tasks t ON t.id=tt.task_id
        WHERE tt.tag_id=tg.id${vp.sql}${vt.sql}) AS task_count
      FROM tags tg JOIN tag_groups g ON g.id=tg.group_id`,
    params: [...vp.params, ...vt.params],
  };
}

// 根据标题/描述自动推荐标签，供新建任务弹窗点击选用
tagRoutes.get('/tags/recommend', (req, res) => {
  const title = String(req.query.title ?? '').slice(0, 200);
  const description = String(req.query.description ?? '').slice(0, 1000);
  const limit = Math.max(1, Math.min(10, Number(req.query.limit) || 6));
  res.json(ok(recommendTags(title, description, limit)));
});

tagRoutes.get('/tags', (req, res) => {
  const groupId = req.query.groupId as string | undefined;
  const q = (req.query.q as string | undefined)?.trim();
  const sel = tagSelect(req.authUser!);
  let sql = sel.sql; const params: unknown[] = [...sel.params];
  const where: string[] = [];
  if (groupId) { where.push('tg.group_id=?'); params.push(groupId); }
  if (q) { where.push('(tg.name LIKE ? OR g.name LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
  if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
  sql += ' ORDER BY g.sort_order, tg.sort_order, tg.name LIMIT 500';
  const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
  res.json(ok(rows.map(mapTag)));
});

tagRoutes.post('/tags', requireAdmin, (req, res) => {
  const { groupId, name, code = null, color = null, sortOrder = 100 } = req.body as {
    groupId?: string; name?: string; code?: string | null; color?: string | null; sortOrder?: number;
  };
  if (!groupId || !name?.trim()) return res.status(400).json(fail('标签组与标签名称必填'));
  const group = db.prepare('SELECT * FROM tag_groups WHERE id=?').get(groupId) as { color: string | null } | undefined;
  if (!group) return res.status(404).json(fail('标签组不存在', 404));
  if (!validColor(color)) return res.status(400).json(fail('颜色格式应为 #RRGGBB'));
  if (db.prepare('SELECT 1 FROM tags WHERE group_id=? AND name=?').get(groupId, name.trim())) {
    return res.status(400).json(fail('同组内标签名称已存在'));
  }
  const id = `tag-${uid().slice(0, 8)}`; const ts = now();
  db.prepare(`INSERT INTO tags (id,group_id,name,code,color,sort_order,is_system,owner_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,0,?,?,?)`).run(id, groupId, name.trim(), code || null, color || group.color || null, Number(sortOrder) || 0, currentActor(req), ts, ts);
  const sel = tagSelect(req.authUser!);
  res.json(ok(mapTag(db.prepare(`${sel.sql} WHERE tg.id=?`).get(...sel.params, id) as Record<string, unknown>)));
});

tagRoutes.put('/tags/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM tags WHERE id=?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json(fail('标签不存在', 404));
  const { name, color, sortOrder } = req.body as { name?: string; color?: string | null; sortOrder?: number };
  const sets: string[] = []; const values: unknown[] = [];
  if (name !== undefined) {
    if (!name.trim()) return res.status(400).json(fail('名称不能为空'));
    if (db.prepare('SELECT 1 FROM tags WHERE group_id=? AND name=? AND id<>?').get(row.group_id, name.trim(), req.params.id)) {
      return res.status(400).json(fail('同组内标签名称已存在'));
    }
    sets.push('name=?'); values.push(name.trim());
  }
  if (color !== undefined) { if (!validColor(color)) return res.status(400).json(fail('颜色格式应为 #RRGGBB')); sets.push('color=?'); values.push(color || null); }
  if (sortOrder !== undefined) { sets.push('sort_order=?'); values.push(Number(sortOrder) || 0); }
  if (!sets.length) return res.status(400).json(fail('无更新内容'));
  sets.push('updated_at=?'); values.push(now(), req.params.id);
  db.prepare(`UPDATE tags SET ${sets.join(',')} WHERE id=?`).run(...values);
  const sel = tagSelect(req.authUser!);
  res.json(ok(mapTag(db.prepare(`${sel.sql} WHERE tg.id=?`).get(...sel.params, req.params.id) as Record<string, unknown>)));
});

tagRoutes.delete('/tags/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM tags WHERE id=?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json(fail('标签不存在', 404));
  // 事务中先清理任务关联，再删除标签，并同步 tasks.tags 旧字段
  db.transaction(() => {
    const affected = db.prepare('SELECT task_id FROM task_tags WHERE tag_id=?').all(req.params.id) as { task_id: string }[];
    db.prepare('DELETE FROM task_tags WHERE tag_id=?').run(req.params.id);
    // 批量预取受影响任务的旧 tags 字段，替代循环内逐条 SELECT + UPDATE
    const ids = [...new Set(affected.map((a) => a.task_id))];
    const upd = db.prepare('UPDATE tasks SET tags=? WHERE id=?');
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const found = db.prepare(`SELECT id, tags FROM tasks WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as { id: string; tags: string }[];
      for (const t of found) {
          const arr = safeJson<string[]>(t.tags, []);
          if (!Array.isArray(arr)) continue;
          upd.run(JSON.stringify(arr.filter((n) => n !== row.name)), t.id);
      }
    }
    db.prepare('DELETE FROM tags WHERE id=?').run(req.params.id);
  })();
  res.json(ok({ id: req.params.id }));
});

// ---------- 任务标签 ----------
tagRoutes.get('/tasks/:id/tags', (req, res) => {
  if (!guardTaskView(req, res, req.params.id)) return;
  res.json(ok(getTaskTags(req.params.id)));
});

tagRoutes.put('/tasks/:id/tags', (req, res) => {
  if (!guardTaskWrite(req, res, req.params.id)) return;
  const { tagIds } = req.body as { tagIds?: string[] };
  if (!Array.isArray(tagIds)) return res.status(400).json(fail('tagIds 必须为数组，传空数组表示清空标签'));
  try {
    const tags = setTaskTags(req.params.id, tagIds.map(String), currentActor(req));
    res.json(ok({ taskId: req.params.id, tagIds: tags.map((t) => t.id), tags }));
  } catch (e) {
    res.status(400).json(fail(e instanceof Error ? e.message : '标签更新失败'));
  }
});

// ---------- 项目可见性 ----------
tagRoutes.put('/projects/:id/visibility', (req, res) => {
  const project = guardProjectWrite(req, res, req.params.id);
  if (!project) return;
  const { visibility } = req.body as { visibility?: ProjectVisibility };
  if (!visibility || !VISIBILITIES.has(visibility)) {
    return res.status(400).json(fail('visibility 只能是 public、private 或预留的 member'));
  }
  const ts = now(); const actor = currentActor(req);
  db.prepare('UPDATE projects SET visibility=?, visibility_updated_at=?, visibility_updated_by=? WHERE id=?')
    .run(visibility, ts, actor, req.params.id);
  const updated = projectRow(req.params.id)!;
  res.json(ok({
    id: updated.id, visibility: updated.visibility,
    visibilityUpdatedAt: updated.visibility_updated_at, visibilityUpdatedBy: updated.visibility_updated_by,
  }));
});
