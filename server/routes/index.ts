import { Router, type Request, type Response } from 'express';
import { db, DEFAULT_PASSWORD } from '../db.js';
import { actor as currentActor, requireAdmin, asyncRoute, type AuthUser } from '../auth.js';
import { businessToday } from '../env.js';
import { addCalendarDays } from '@shared/datePhrase';
import { chinaDayEndMs, chinaDayStartIso, chinaNextDayStartIso } from '../../shared/timezone.js';
import { hashPassword } from '../password.js';
import { depsOf, normalizeDeps, unfinishedDeps, validateDependencies } from '../taskRules.js';
import { validateTaskFields, userExists, type TaskPatch } from '../validation.js';
import { normalizeSubtasks, sameSubtasks, suggestSubtasksFromRules, subtaskStats } from '@shared/subtasks';
import { actualDurationMinutes, plannedDurationMinutes, validateTaskTimeFields } from '@shared/taskTime';
import { isActiveStatus, isDoneStatus } from '@shared/status';
import { normalizeProjectPrefix, validateProjectPrefix, isPrefixTaken, suggestProjectPrefixes } from '../projectPrefix.js';
import { getConfig, saveConfig, mergeConfig, validateConfig, maskSecrets, publicConfigFor } from '../config.js';
import { DM_INBOX_TYPES, DM_INBOX_TYPE_SQL, dmInboxPayload, isConversationMember, lastMessageOf, writeInboxReminder } from '../messageCenter.js';
import { getTaskTagIds, getTaskTags, getTaskTagsMap, setTaskTags, tagFilterSql } from '../tags.js';
import {
  clampLimit, cursorResult, decodeTaskCursor, HARD_LIMIT, listResult, MAX_LIMIT, paged, parsePaging,
  safeJson, selectRows, taskCursorCondition,
} from '../pagination.js';
import {
  canViewProject, guardProjectView, guardProjectWrite, guardProjectTaskWrite, guardTaskView, guardTaskWrite,
  projectIdsOfUser, projectRow, projectPermission, visibleCollectionWhere, visibleProjectIds, visibleProjectWhere,
  visibleTaskProjectWhere, visibleTaskWhere, SENSITIVITIES, VISIBILITIES, type ProjectRow,
  detachUserFromMemberLists, ownerRelationsOf, refreshUsersProjectIds, setUserProjectMemberships,
  syncProjectMembersToUsers, withOwner,
} from '../visibility.js';
import type { AppConfig, Subtask, Tag, Task, TaskStatus, Priority, ApiResponse, ProjectVisibility, TaskSensitivity, TaskVisibilityInfo } from '@shared/types';

export const api = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });

/** 软删除后 guardTaskView 仍能命中行，此处统一挡掉回收站中的任务 */
function guardLiveTask(req: Request, res: Response, id: string, write = false) {
  const found = write ? guardTaskWrite(req, res, id) : guardTaskView(req, res, id);
  if (found?.task.deleted_at) { res.status(404).json(fail('任务不存在', 404)); return null; }
  return found;
}

function activity(taskId: string, projectId: string, actorId: string, type: string, payload: object) {
  const actor = db.prepare('SELECT name FROM users WHERE id = ?').get(actorId) as { name: string } | undefined;
  db.prepare('INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(uid(), taskId, projectId, actorId, type, JSON.stringify({ ...payload, actorName: actor?.name }), now());
}

function inbox(userId: string, type: string, taskId: string, payload: object) {
  return writeInboxReminder(userId, type, taskId, payload);
}

function applyAutoRules(input: { title: string; description?: string; dueDate?: string | null }, config: AppConfig) {
  if (!config.task.priority.enabled) return { priority: null, source: 'manual' as const };
  const text = `${input.title} ${input.description ?? ''}`;
  for (const rule of config.task.priority.rules) {
    if (!rule.enabled) continue;
    if (rule.keyword.some((k) => text.includes(k))) return { priority: rule.value as Priority, source: 'auto' as const };
  }
  if (input.dueDate) {
    const days = (chinaDayEndMs(input.dueDate) - Date.now()) / 86400000;
    if (days >= 0 && days <= config.notification.remindBeforeDays) return { priority: 'HIGH' as Priority, source: 'auto' as const };
  }
  return { priority: null, source: 'manual' as const };
}

// ---------- 基础数据 ----------
// 凭据只对管理员脱敏展示，掩码 '******' 表示保存时不修改
api.get('/config', (req, res) => {
  res.json(ok(publicConfigFor(getConfig(), req.authUser?.role === 'admin')));
});
api.patch('/config', requireAdmin, (req, res) => {
  const current = getConfig();
  const next = mergeConfig(current, req.body);
  const body = (req.body as { notification?: Record<string, unknown> })?.notification;
  for (const key of ['wecomSecret', 'wecomCallbackToken', 'wecomCallbackAesKey', 'groupRobotWebhook'] as const) {
    if (body?.[key] === '******') {
      (next.notification as unknown as Record<string, unknown>)[key] = current.notification[key];
    }
  }
  const invalid = validateConfig(next);
  if (invalid) return res.status(400).json(fail(invalid));
  next.id = 'default'; next.updatedAt = now(); next.updatedBy = currentActor(req);
  saveConfig(next);
  activity('', '', currentActor(req), 'CONFIG_CHANGED', {});
  res.json(ok(maskSecrets(next)));
});

api.get('/users', (req, res) => {
  const isAdmin = req.authUser!.role === 'admin';
  const { rows, total, paging } = selectRows<Record<string, unknown>>(req, 'SELECT * FROM users ORDER BY rowid', []);
  const visible = visibleProjectIds(req.authUser!);
  const visibleSet = new Set(visible);
  const scope = visible.length ? visible.map(() => '?').join(',') : 'NULL';
  const vt = visibleTaskWhere(req.authUser!);
  const countStmt = db.prepare(`SELECT COUNT(*) AS n FROM tasks t WHERE t.assignee_id=? AND t.archived=0 AND t.deleted_at IS NULL AND t.project_id IN (${scope})${vt.sql}`);
  const list = rows.map((r) => {
    const u = mapUser(r);
    const taskCount = (countStmt.get(r.id, ...visible, ...vt.params) as { n: number }).n;
    // 非管理员只拿到展示所需的公开字段，账号名/企微 ID/不可见项目关联不下发
    if (!isAdmin) return {
      id: u.id, name: u.name, avatar: u.avatar, role: u.role, createdAt: u.createdAt,
      projectIds: u.projectIds.filter((id) => visibleSet.has(id)), taskCount,
    };
    return { ...u, taskCount };
  });
  res.json(ok(listResult(list, total, paging)));
});

function userRefCount(id: string): number {
  const asAssignee = (db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE assignee_id=? AND deleted_at IS NULL').get(id) as { n: number }).n;
  const asCreator = (db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE created_by=? AND deleted_at IS NULL').get(id) as { n: number }).n;
  const asAuthor = (db.prepare('SELECT COUNT(*) AS n FROM comments WHERE author_id=?').get(id) as { n: number }).n;
  return asAssignee + asCreator + asAuthor;
}

api.post('/users', requireAdmin, asyncRoute(async (req, res) => {
  const { name, role = 'member', projectIds = [], wecomUserId, username, password } = req.body as {
    name: string; role?: string; projectIds?: string[]; wecomUserId?: string; username?: string; password?: string;
  };
  if (!name?.trim()) return res.status(400).json(fail('成员姓名必填'));
  const loginName = username?.trim() || `user${Date.now().toString().slice(-6)}`;
  if (db.prepare('SELECT id FROM users WHERE username=?').get(loginName)) {
    return res.status(400).json(fail('登录用户名已存在'));
  }
  const id = `u-${uid().slice(0, 8)}`;
  const ts = now();
  const passwordHash = await hashPassword(password || DEFAULT_PASSWORD);
  db.transaction(() => {
    db.prepare('INSERT INTO users (id,name,role,project_ids,wecom_user_id,username,password_hash,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, name.trim(), role === 'admin' ? 'admin' : 'member', '[]',
        wecomUserId ?? null, loginName, passwordHash, ts);
    // 成员页勾选的所属项目必须落到权限真相源 projects.member_ids，否则勾选不生效
    setUserProjectMemberships(id, projectIds);
    db.prepare('UPDATE users SET project_ids=? WHERE id=?').run(JSON.stringify(projectIdsOfUser(id)), id);
  })();
  const row = db.prepare('SELECT * FROM users WHERE id=?').get(id) as Record<string, unknown>;
  res.json(ok(mapUser(row)));
}));

api.patch('/users/:id', requireAdmin, asyncRoute(async (req, res) => {
  const row = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json(fail('成员不存在', 404));
  const patch = req.body as { name?: string; role?: string; projectIds?: string[]; wecomUserId?: string | null; username?: string; password?: string };
  const sets: string[] = []; const values: unknown[] = [];
  if ('name' in patch) { sets.push('name=?'); values.push(patch.name?.trim() || row.name); }
  if ('role' in patch) { sets.push('role=?'); values.push(patch.role === 'admin' ? 'admin' : 'member'); }
  if ('projectIds' in patch) { sets.push('project_ids=?'); values.push('[]'); }
  if ('wecomUserId' in patch) { sets.push('wecom_user_id=?'); values.push(patch.wecomUserId || null); }
  if ('username' in patch) {
    const name = patch.username?.trim();
    if (!name) return res.status(400).json(fail('登录用户名不能为空'));
    const occupied = db.prepare('SELECT id FROM users WHERE username=? AND id<>?').get(name, req.params.id);
    if (occupied) return res.status(400).json(fail('登录用户名已存在'));
    sets.push('username=?'); values.push(name);
  }
  if ('password' in patch) {
    if (!patch.password || patch.password.length < 6) return res.status(400).json(fail('密码至少 6 位'));
    sets.push('password_hash=?'); values.push(await hashPassword(patch.password));
  }
  if (!sets.length) return res.status(400).json(fail('无更新内容'));
  db.transaction(() => {
    db.prepare(`UPDATE users SET ${sets.join(',')} WHERE id=?`).run(...values, req.params.id);
    // 成员页改「所属项目」时，同步落到项目的成员列表，权限即时生效
    if ('projectIds' in patch) {
      setUserProjectMemberships(req.params.id, patch.projectIds ?? []);
      db.prepare('UPDATE users SET project_ids=? WHERE id=?')
        .run(JSON.stringify(projectIdsOfUser(req.params.id)), req.params.id);
    }
  })();
  res.json(ok(mapUser(db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id) as Record<string, unknown>)));
}));

api.delete('/users/:id', requireAdmin, (req, res) => {
  const target = db.prepare('SELECT role FROM users WHERE id=?').get(req.params.id) as { role: string } | undefined;
  if (!target) return res.status(404).json(fail('成员不存在', 404));
  // 不绑定任何演示身份，只保证系统始终留有至少一名管理员
  if (target.role === 'admin' && (db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin'").get() as { n: number }).n <= 1) {
    return res.status(400).json(fail('至少保留一名管理员'));
  }
  const refs = userRefCount(req.params.id);
  if (refs > 0) return res.status(400).json(fail(`该成员关联 ${refs} 条任务/留言，请先转交后再删除`));
  // 负责人是权限链根节点，删除会留下悬空 owner（合集 owner_id 还有外键约束），必须先转交
  const owned = ownerRelationsOf(req.params.id);
  if (owned.projects.length || owned.collections.length) {
    const parts = [
      owned.projects.length ? `项目「${owned.projects.join('、')}」` : '',
      owned.collections.length ? `合集「${owned.collections.join('、')}」` : '',
    ].filter(Boolean);
    return res.status(400).json(fail(`该成员仍负责 ${parts.join('、')}，请先转交后再删除`));
  }
  db.transaction(() => {
    // 清理项目/合集成员列表与会话成员中的残留 ID，避免留下幽灵权限关联
    detachUserFromMemberLists(req.params.id);
    const convs = db.prepare('SELECT id, member_ids FROM conversations WHERE member_ids LIKE ?')
      .all(`%${req.params.id}%`) as { id: string; member_ids: string }[];
    for (const c of convs) {
      try {
        const members = safeJson<string[]>(c.member_ids, []);
        if (!Array.isArray(members) || !members.includes(req.params.id)) continue;
        db.prepare('UPDATE conversations SET member_ids=? WHERE id=?')
          .run(JSON.stringify(members.filter((m) => m !== req.params.id)), c.id);
      } catch (e) { console.error('[users] 清理会话成员失败', e); }
    }
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(req.params.id);
    db.prepare('DELETE FROM wecom_bind_tickets WHERE bound_user_id=?').run(req.params.id);
    db.prepare('DELETE FROM wecom_contacts WHERE bound_user_id=?').run(req.params.id);
    db.prepare('DELETE FROM conversation_reads WHERE user_id=?').run(req.params.id);
    db.prepare('DELETE FROM inbox WHERE user_id=?').run(req.params.id);
    db.prepare('DELETE FROM users WHERE id=?').run(req.params.id);
  })();
  res.json(ok({ id: req.params.id }));
});

function mapUser(r: Record<string, unknown>) {
  return {
    id: r.id, name: r.name, avatar: r.avatar, wecomUserId: r.wecom_user_id,
    username: (r.username as string) ?? '', role: r.role,
    projectIds: safeJson<string[]>(r.project_ids, []), createdAt: r.created_at,
  };
}

// ---------- 项目 ----------
/** 统一项目 DTO；合集入口复用同一映射，保证项目卡片字段一致 */
export function projectDto(r: Record<string, unknown>, user: AuthUser, badges: { id: string; name: string }[] = []) {
  const me = user.id;
  const today = businessToday();
  const vt = visibleTaskWhere(user);
  const s = db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN t.assignee_id=? AND status_is_active(t.status)=1 THEN 1 ELSE 0 END) AS my_open,
      SUM(CASE WHEN t.assignee_id=? AND status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS my_done,
      SUM(CASE WHEN t.assignee_id=? AND status_is_active(t.status)=1 AND t.due_date IS NOT NULL AND t.due_date < ? THEN 1 ELSE 0 END) AS my_overdue
    FROM tasks t WHERE t.archived=0 AND t.deleted_at IS NULL AND t.project_id=?${vt.sql}`).get(me, me, me, today, r.id, ...vt.params) as {
      total: number; my_open: number | null; my_done: number | null; my_overdue: number | null;
    };
  const memberIds = safeJson<string[]>(r.member_ids, []);
  return {
    id: r.id as string, name: r.name as string, codePrefix: r.code_prefix as string, nextSeq: r.next_seq as number,
    description: (r.description as string) ?? undefined, ownerId: r.owner_id as string,
    memberIds, createdAt: r.created_at as string,
    taskCount: s?.total ?? 0,
    myOpen: s?.my_open ?? 0, myDone: s?.my_done ?? 0, myOverdue: s?.my_overdue ?? 0,
    memberCount: memberIds.length,
    visibility: ((r.visibility as ProjectVisibility) ?? 'private'),
    visibilityUpdatedAt: (r.visibility_updated_at as string) ?? null,
    visibilityUpdatedBy: (r.visibility_updated_by as string) ?? null,
    status: (r.status as 'ACTIVE' | 'CLOSED') ?? 'ACTIVE',
    closedAt: (r.closed_at as string) ?? null,
    closedBy: (r.closed_by as string) ?? null,
    closureSummary: (r.closure_summary as string) ?? null,
    closureMeta: safeJson<Record<string, unknown>>((r.closure_meta as string) || '{}', {}),
    collections: badges,
    myPermission: projectPermission(user, r as unknown as ProjectRow),
  };
}

api.get('/projects', (req, res) => {
  const vis = visibleProjectWhere(req.authUser!);
  const vc = visibleCollectionWhere(req.authUser!, 'c');
  const { rows, total, paging } = selectRows<Record<string, unknown>>(
    req, `SELECT * FROM projects p WHERE 1=1${vis.sql} ORDER BY p.rowid`, [...vis.params]);
  const badgeRows = db.prepare(`SELECT cp.project_id, c.id, c.name FROM collection_projects cp
    JOIN project_collections c ON c.id=cp.collection_id
    WHERE c.archived_at IS NULL${vc.sql} ORDER BY c.sort_order, c.created_at`).all(...vc.params) as {
      project_id: string; id: string; name: string;
    }[];
  const badgeMap = new Map<string, { id: string; name: string }[]>();
  for (const b of badgeRows) {
    const arr = badgeMap.get(b.project_id) ?? [];
    arr.push({ id: b.id, name: b.name });
    badgeMap.set(b.project_id, arr);
  }
  res.json(ok(listResult(rows.map((r) => projectDto(r, req.authUser!, badgeMap.get(r.id as string) ?? [])), total, paging)));
});

// 根据项目名称推荐可用编号前缀（已占用/非法格式自动跳过）
api.get('/projects/suggest-prefix', (req, res) => {
  const name = String(req.query.name ?? '').slice(0, 100);
  const excludeId = typeof req.query.excludeId === 'string' ? req.query.excludeId : undefined;
  res.json(ok(suggestProjectPrefixes(name, excludeId)));
});

api.post('/projects', requireAdmin, (req, res) => {
  const { name, codePrefix, ownerId = currentActor(req), description, memberIds, visibility = 'private' } = req.body as {
    name: string; codePrefix: string; ownerId?: string; description?: string; memberIds?: string[]; visibility?: ProjectVisibility;
  };
  if (!name?.trim()) return res.status(400).json(fail('项目名称必填'));
  const prefixErr = validateProjectPrefix(codePrefix);
  if (prefixErr) return res.status(400).json(fail(prefixErr));
  if (!VISIBILITIES.has(visibility)) return res.status(400).json(fail('项目可见性无效'));
  const prefix = normalizeProjectPrefix(codePrefix);
  const id = `p-${uid().slice(0, 8)}`;
  const members = withOwner(memberIds ?? [], ownerId);
  try {
    db.transaction(() => {
      // 查重与写入同事务，消除并发间隙
      if (isPrefixTaken(prefix)) throw new Error('编号前缀已存在，请显式更换');
      db.prepare('INSERT INTO projects (id,name,code_prefix,next_seq,description,owner_id,member_ids,created_at,visibility) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, name.trim(), prefix, 1, description ?? null, ownerId, JSON.stringify(members), now(), visibility);
      refreshUsersProjectIds(members);
    })();
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (msg.includes('编号前缀已存在') || msg.includes('UNIQUE constraint failed: projects.code_prefix')) {
      return res.status(400).json(fail('编号前缀已存在，请显式更换'));
    }
    throw e;
  }
  res.json(ok({ id, name: name.trim(), codePrefix: prefix, nextSeq: 1, description, ownerId, memberIds: members, createdAt: now(), visibility, status: 'ACTIVE' }));
});

api.patch('/projects/:id', (req, res) => {
  const row = guardProjectWrite(req, res, req.params.id);
  if (!row) return;
  const patch = req.body as {
    name?: string; codePrefix?: string; description?: string; memberIds?: string[]; ownerId?: string; visibility?: ProjectVisibility;
  };
  const sets: string[] = []; const values: unknown[] = [];
  if ('name' in patch) { sets.push('name=?'); values.push(patch.name?.trim() || row.name); }
  // 编号前缀一经创建不可修改，避免历史任务编号与新前缀不一致
  if ('codePrefix' in patch && normalizeProjectPrefix(patch.codePrefix) !== row.code_prefix.toUpperCase()) {
    return res.status(400).json(fail('项目编号前缀不可修改'));
  }
  if ('description' in patch) { sets.push('description=?'); values.push(patch.description || null); }
  const canManage = req.authUser!.role === 'admin' || row.owner_id === req.authUser!.id;
  if (!canManage && ('ownerId' in patch || 'memberIds' in patch || 'visibility' in patch)) {
    return res.status(403).json(fail('仅管理员或项目负责人可修改负责人、成员与可见性', 403));
  }
  // owner 变更或成员变更都重算成员列表，保证 owner 永远在成员内
  const newOwner = 'ownerId' in patch ? (patch.ownerId || row.owner_id) : row.owner_id;
  if (newOwner !== row.owner_id && !userExists(newOwner)) return res.status(400).json(fail('负责人不存在'));
  const nextMembers = 'memberIds' in patch
    ? withOwner(patch.memberIds ?? [], newOwner)
    : withOwner(safeJson<string[]>(row.member_ids, []), newOwner);
  if ('memberIds' in patch || 'ownerId' in patch) { sets.push('member_ids=?'); values.push(JSON.stringify(nextMembers)); }
  if ('ownerId' in patch) { sets.push('owner_id=?'); values.push(newOwner); }
  if ('visibility' in patch) {
    if (!patch.visibility || !VISIBILITIES.has(patch.visibility)) return res.status(400).json(fail('项目可见性无效'));
    sets.push('visibility=?', 'visibility_updated_at=?', 'visibility_updated_by=?');
    values.push(patch.visibility, now(), currentActor(req));
  }
  if (!sets.length) return res.status(400).json(fail('无更新内容'));
  try {
    db.transaction(() => {
      db.prepare(`UPDATE projects SET ${sets.join(',')} WHERE id=?`).run(...values, req.params.id);
      if ('memberIds' in patch || 'ownerId' in patch) {
        syncProjectMembersToUsers(safeJson<string[]>(row.member_ids, []), nextMembers);
      }
    })();
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (msg.includes('编号前缀已存在') || msg.includes('UNIQUE constraint failed: projects.code_prefix')) {
      return res.status(400).json(fail('编号前缀已存在，请显式更换'));
    }
    throw e;
  }
  const updated = projectRow(req.params.id)!;
  res.json(ok({
    id: updated.id, name: updated.name, codePrefix: updated.code_prefix, nextSeq: updated.next_seq,
    description: updated.description, ownerId: updated.owner_id,
    memberIds: safeJson<string[]>(updated.member_ids, []), createdAt: updated.created_at,
    visibility: updated.visibility, visibilityUpdatedAt: updated.visibility_updated_at,
    visibilityUpdatedBy: updated.visibility_updated_by, status: updated.status,
  }));
});

api.delete('/projects/:id', requireAdmin, (req, res) => {
  if (projectRow(req.params.id)?.status === 'CLOSED') {
    return res.status(400).json(fail('项目已结项，仅可查看与导出记录单'));
  }
  const taskCount = (db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id=? AND deleted_at IS NULL').get(req.params.id) as { n: number }).n;
  if (taskCount > 0) return res.status(400).json(fail(`项目下还有 ${taskCount} 条任务，请先归档或转移后再删除`));
  const formerMembers = safeJson<string[]>(projectRow(req.params.id)?.member_ids ?? '[]', []);
  db.transaction(() => {
    db.prepare('DELETE FROM project_records WHERE project_id=?').run(req.params.id);
    db.prepare('DELETE FROM collection_projects WHERE project_id=?').run(req.params.id);
    db.prepare('DELETE FROM task_sets WHERE project_id=?').run(req.params.id);
    db.prepare("DELETE FROM activities WHERE project_id=?").run(req.params.id);
    db.prepare('DELETE FROM projects WHERE id=?').run(req.params.id);
    // 项目删除后成员页不应再显示该项目
    refreshUsersProjectIds(formerMembers);
  })();
  res.json(ok({ id: req.params.id }));
});

// ---------- 项目内任务分组（任务集：单归属） ----------
const taskSetSelect = (user: AuthUser) => {
  const vt = visibleTaskWhere(user, 't');
  return {
    sql: `SELECT s.*, (SELECT COUNT(*) FROM tasks t
      WHERE t.task_set_id=s.id AND t.archived=0 AND t.deleted_at IS NULL${vt.sql}) AS task_count
      FROM task_sets s`,
    params: vt.params,
  };
};

function mapTaskSet(r: Record<string, unknown>) {
  return {
    id: r.id as string, projectId: r.project_id as string, name: r.name as string,
    sortOrder: (r.sort_order as number) ?? 0, createdAt: r.created_at as string,
    taskCount: (r.task_count as number) ?? 0,
  };
}

/** 校验分组 ID 属于指定项目；返回 null 表示置为「未分组」，ok=false 表示非法归属 */
function parseTaskSetId(id: unknown, projectId: string): { ok: true; value: string | null } | { ok: false } {
  if (id === undefined || id === null || id === '') return { ok: true, value: null };
  if (typeof id !== 'string') return { ok: false };
  return db.prepare('SELECT 1 FROM task_sets WHERE id=? AND project_id=?').get(id, projectId)
    ? { ok: true, value: id } : { ok: false };
}

api.get('/projects/:id/tasksets', (req, res) => {
  if (!guardProjectView(req, res, req.params.id)) return;
  const sel = taskSetSelect(req.authUser!);
  const rows = db.prepare(`${sel.sql} WHERE s.project_id=? ORDER BY s.sort_order, s.created_at`)
    .all(...sel.params, req.params.id) as Record<string, unknown>[];
  res.json(ok(rows.map(mapTaskSet)));
});

api.post('/projects/:id/tasksets', (req, res) => {
  if (!guardProjectTaskWrite(req, res, req.params.id)) return;
  const { name, sortOrder } = req.body as { name?: string; sortOrder?: number };
  if (!name?.trim()) return res.status(400).json(fail('分组名称必填'));
  const clean = name.trim();
  if (db.prepare('SELECT 1 FROM task_sets WHERE project_id=? AND name=?').get(req.params.id, clean)) {
    return res.status(400).json(fail('分组名称已存在'));
  }
  const maxOrder = (db.prepare('SELECT COALESCE(MAX(sort_order),0) AS m FROM task_sets WHERE project_id=?')
    .get(req.params.id) as { m: number }).m;
  const order = sortOrder !== undefined && Number.isFinite(Number(sortOrder)) ? Number(sortOrder) : maxOrder + 1;
  const id = `ts-${uid().slice(0, 8)}`;
  const ts = now();
  db.prepare('INSERT INTO task_sets (id,project_id,name,sort_order,created_at) VALUES (?,?,?,?,?)')
    .run(id, req.params.id, clean, order, ts);
  res.json(ok({ id, projectId: req.params.id, name: clean, sortOrder: order, createdAt: ts, taskCount: 0 }));
});

api.patch('/tasksets/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM task_sets WHERE id=?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json(fail('任务分组不存在', 404));
  if (!guardProjectTaskWrite(req, res, row.project_id as string)) return;
  const patch = req.body as { name?: string; sortOrder?: number };
  const sets: string[] = []; const values: unknown[] = [];
  if (patch.name !== undefined) {
    const clean = patch.name.trim();
    if (!clean) return res.status(400).json(fail('分组名称不能为空'));
    if (db.prepare('SELECT 1 FROM task_sets WHERE project_id=? AND name=? AND id<>?')
      .get(row.project_id, clean, req.params.id)) {
      return res.status(400).json(fail('分组名称已存在'));
    }
    sets.push('name=?'); values.push(clean);
  }
  if (patch.sortOrder !== undefined) {
    if (!Number.isFinite(Number(patch.sortOrder))) return res.status(400).json(fail('排序值无效'));
    sets.push('sort_order=?'); values.push(Number(patch.sortOrder));
  }
  if (!sets.length) return res.status(400).json(fail('无更新内容'));
  db.prepare(`UPDATE task_sets SET ${sets.join(',')} WHERE id=?`).run(...values, req.params.id);
  const sel = taskSetSelect(req.authUser!);
  const updated = db.prepare(`${sel.sql} WHERE s.id=?`).get(...sel.params, req.params.id) as Record<string, unknown>;
  res.json(ok(mapTaskSet(updated)));
});

api.delete('/tasksets/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM task_sets WHERE id=?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json(fail('任务分组不存在', 404));
  if (!guardProjectTaskWrite(req, res, row.project_id as string)) return;
  const ts = now();
  const reassigned = db.transaction(() => {
    const r = db.prepare('UPDATE tasks SET task_set_id=NULL, updated_at=? WHERE task_set_id=? AND deleted_at IS NULL').run(ts, req.params.id);
    db.prepare('DELETE FROM task_sets WHERE id=?').run(req.params.id);
    return r.changes;
  })();
  res.json(ok({ id: req.params.id, reassigned }));
});

// ---------- 任务 ----------
function mapTask(r: Record<string, unknown>, tagMap?: Map<string, Tag[]>): Task & { version: number } {
  const id = r.id as string;
  const tagRefs = tagMap ? (tagMap.get(id) ?? []) : getTaskTags(id);
  return {
    id, code: r.code as string, projectId: r.project_id as string,
    taskSetId: (r.task_set_id as string) ?? undefined, title: r.title as string,
    description: r.description as string | undefined, status: r.status as TaskStatus,
    assigneeId: (r.assignee_id as string) ?? null, dueDate: (r.due_date as string) ?? null,
    plannedStartAt: (r.planned_start_at as string) ?? null,
    plannedEndAt: (r.planned_end_at as string) ?? null,
    plannedDurationMinutes: plannedDurationMinutes(r.planned_start_at as string | null, r.planned_end_at as string | null),
    actualStartAt: (r.actual_start_at as string) ?? null,
    actualDurationMinutes: actualDurationMinutes(r.actual_start_at as string | null, r.completed_at as string | null),
    order: r.sort_order as number,
    priority: (r.priority as Priority) ?? null,
    prioritySource: r.priority_source as 'manual' | 'auto',
    tags: safeJson<string[]>(r.tags, []), tagIds: tagRefs.map((t) => t.id),
    tagRefs, subtasks: safeJson<Subtask[]>(r.subtasks, []),
    dependsOn: safeJson<string[]>(r.depends_on ?? '[]', []),
    sensitivity: ((r.sensitivity as TaskSensitivity) ?? 'normal'),
    createdBy: r.created_by as string, createdAt: r.created_at as string,
    updatedAt: r.updated_at as string, completedAt: (r.completed_at as string) ?? null,
    assigneeName: (r.assignee_name as string) ?? null,
    version: (r.version as number) ?? 0,
  };
}

const TASK_SELECT = `SELECT t.*, u.name AS assignee_name FROM tasks t LEFT JOIN users u ON u.id=t.assignee_id`;

function parseTagIds(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
  return String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

type MyTaskFilter = 'open' | 'overdue' | 'dueSoon' | 'doneToday';
export type MyTaskItem = {
  id: string; code: string; title: string; status: TaskStatus; dueDate: string | null;
  projectId: string; projectName: string; assigneeId: string | null;
  source: 'project' | 'personal'; completedAt: string | null;
};

function myTaskCondition(filter: MyTaskFilter, alias: string, today: string, inSoon: string, doneStart: string, doneEnd: string): { sql: string; params: string[] } {
  switch (filter) {
    case 'overdue': return { sql: `status_is_active(${alias}.status)=1 AND ${alias}.due_date IS NOT NULL AND ${alias}.due_date < ?`, params: [today] };
    case 'dueSoon': return { sql: `status_is_active(${alias}.status)=1 AND ${alias}.due_date >= ? AND ${alias}.due_date <= ?`, params: [today, inSoon] };
    case 'doneToday': return { sql: `status_is_done(${alias}.status)=1 AND ${alias}.completed_at >= ? AND ${alias}.completed_at < ?`, params: [doneStart, doneEnd] };
    default: return { sql: `status_is_active(${alias}.status)=1`, params: [] };
  }
}

/** 「我的任务」聚合：与首页指标卡同口径，跨可见项目 + 个人空间，按筛选返回列表与四项计数 */
export function queryMyTasks(
  user: AuthUser, filter: MyTaskFilter, days = 3, at: Date = new Date(),
  paging?: { limit: number; offset: number },
) {
  const me = user.id;
  const today = businessToday(at);
  const inSoon = businessToday(new Date(at.getTime() + days * 86400000));
  const doneStart = chinaDayStartIso(today);
  const doneEnd = chinaNextDayStartIso(today);
  const vis = visibleTaskProjectWhere(user, 't');
  const vt = visibleTaskWhere(user, 't');
  const limit = paging ? clampLimit(paging.limit, MAX_LIMIT, getConfig().features?.pageSize ?? 100) : HARD_LIMIT;
  const offset = paging?.offset ?? 0;

  // 一条条件聚合同时算出四项计数：项目任务与个人空间 UNION ALL 后 SUM(CASE...)
  const countsRow = db.prepare(`SELECT
      SUM(CASE WHEN status_is_active(x.status)=1 THEN 1 ELSE 0 END) AS open,
      SUM(CASE WHEN status_is_active(x.status)=1 AND x.due_date IS NOT NULL AND x.due_date < ? THEN 1 ELSE 0 END) AS overdue,
      SUM(CASE WHEN status_is_active(x.status)=1 AND x.due_date >= ? AND x.due_date <= ? THEN 1 ELSE 0 END) AS due_soon,
      SUM(CASE WHEN status_is_done(x.status)=1 AND x.completed_at>=? AND x.completed_at<? THEN 1 ELSE 0 END) AS done_today
    FROM (
      SELECT t.status, t.due_date, t.completed_at FROM tasks t
        WHERE t.archived=0 AND t.deleted_at IS NULL AND t.assignee_id=?${vis.sql}${vt.sql}
      UNION ALL
      SELECT pt.status, pt.due_date, pt.completed_at FROM personal_tasks pt WHERE pt.user_id=?
    ) x`).get(today, today, inSoon, doneStart, doneEnd, me, ...vis.params, ...vt.params, me) as {
      open: number | null; overdue: number | null; due_soon: number | null; done_today: number | null;
    };
  const counts: Record<MyTaskFilter, number> = {
    open: countsRow.open ?? 0, overdue: countsRow.overdue ?? 0,
    dueSoon: countsRow.due_soon ?? 0, doneToday: countsRow.done_today ?? 0,
  };

  // 一条 UNION ALL 列表查询，服务端统一 LIMIT/OFFSET，避免两路全量 SQL 在内存拼接
  const pc = myTaskCondition(filter, 't', today, inSoon, doneStart, doneEnd);
  const sc = myTaskCondition(filter, 'pt', today, inSoon, doneStart, doneEnd);
  const order = filter === 'doneToday' ? 'x.completed_at DESC' : 'x.due_date IS NULL, x.due_date, x.code';
  const rows = db.prepare(`SELECT * FROM (
      SELECT t.id, t.code, t.title, t.status, t.due_date, t.project_id, p.name AS project_name,
        t.assignee_id, t.completed_at, 'project' AS source
      FROM tasks t JOIN projects p ON p.id=t.project_id
      WHERE t.archived=0 AND t.deleted_at IS NULL AND t.assignee_id=? AND ${pc.sql}${vis.sql}${vt.sql}
      UNION ALL
      SELECT pt.id, '个人' AS code, pt.title, pt.status, pt.due_date, '' AS project_id,
        '个人空间' AS project_name, ? AS assignee_id, pt.completed_at, 'personal' AS source
      FROM personal_tasks pt WHERE pt.user_id=? AND ${sc.sql}
    ) x ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(me, ...pc.params, ...vis.params, ...vt.params, me, me, ...sc.params, limit, offset) as {
      id: string; code: string; title: string; status: TaskStatus; due_date: string | null;
      project_id: string; project_name: string; assignee_id: string | null;
      completed_at: string | null; source: 'project' | 'personal';
    }[];
  const items: MyTaskItem[] = rows.map((r) => ({
    id: r.id, code: r.code, title: r.title, status: r.status, dueDate: r.due_date,
    projectId: r.project_id, projectName: r.project_name, assigneeId: r.assignee_id,
    source: r.source, completedAt: r.completed_at,
  }));
  return { items, counts, today, inSoon };
}

api.get('/tasks/my', (req, res) => {
  const q = req.query as { filter?: string; days?: string };
  const filter = q.filter ?? 'open';
  if (!['open', 'overdue', 'dueSoon', 'doneToday'].includes(filter)) return res.status(400).json(fail('筛选类型无效', 400));
  const days = Math.min(30, Math.max(1, Number(q.days) || 3));
  const paging = parsePaging(req);
  const key = filter as MyTaskFilter;
  const result = queryMyTasks(req.authUser!, key, days, new Date(), paging.enabled ? paging : undefined);
  // 传了分页参数时返回 Paged<T> 形状，同时保留 counts 等既有字段
  res.json(ok(paging.enabled
    ? { ...paged(result.items, result.counts[key], paging.limit, paging.offset), counts: result.counts, today: result.today, inSoon: result.inSoon }
    : result));
});

type CursorTaskRow = Record<string, unknown> & { id: string; due_date: string | null };

/** 游标模式：不跑 COUNT，严格按 (due_date IS NULL, due_date, id) 排序并多取一条判定 hasMore */
function cursorTaskPage(sql: string, params: unknown[], rawCursor: unknown, limit: number) {
  const cursor = decodeTaskCursor(rawCursor);
  if (!cursor) return null;
  const tc = taskCursorCondition(cursor, 't');
  const rows = db.prepare(`${sql}${tc.sql} ORDER BY t.due_date IS NULL, t.due_date, t.id LIMIT ?`)
    .all(...params, ...tc.params, limit + 1) as CursorTaskRow[];
  return cursorResult(rows, limit);
}

api.get('/projects/:id/tasks', (req, res) => {
  if (!guardProjectView(req, res, req.params.id)) return;
  const { status, assignee, q, sort, quick } = req.query as Record<string, string | undefined>;
  let sql = `${TASK_SELECT} WHERE t.project_id=? AND t.archived=0 AND t.deleted_at IS NULL`;
  const params: unknown[] = [req.params.id];
  if (status) { sql += ' AND t.status=?'; params.push(status); }
  if (assignee) { sql += ' AND t.assignee_id=?'; params.push(assignee); }
  if (q) { sql += ' AND (t.title LIKE ? OR t.code LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
  // 快捷筛选下推服务端，使分页的 total 与筛选口径一致
  if (quick === 'todo') sql += " AND status_is_active(t.status)=1";
  else if (quick === 'overdue') {
    sql += " AND status_is_active(t.status)=1 AND t.due_date IS NOT NULL AND t.due_date < ?";
    params.push(businessToday());
  } else if (quick === 'dueSoon') {
    const today = businessToday();
    sql += " AND status_is_active(t.status)=1 AND t.due_date IS NOT NULL AND t.due_date >= ? AND t.due_date <= ?";
    params.push(today, addCalendarDays(today, 3));
  }
  const tf = tagFilterSql(parseTagIds(req.query.tagIds), 't');
  sql += tf.sql; params.push(...tf.params);
  const vt = visibleTaskWhere(req.authUser!, 't');
  sql += vt.sql; params.push(...vt.params);
  if (req.query.cursor !== undefined) {
    const limit = parsePaging(req).limit;
    const result = cursorTaskPage(sql, params, req.query.cursor, limit);
    if (!result) return res.status(400).json(fail('分页游标无效', 400));
    const tagMap = getTaskTagsMap(result.items.map((r) => r.id));
    res.json(ok({ ...result, items: result.items.map((r) => mapTask(r, tagMap)) }));
    return;
  }
  sql += sort === 'dueDate' ? ' ORDER BY t.due_date IS NULL, t.due_date, t.sort_order' : ' ORDER BY t.sort_order, t.created_at';
  const { rows, total, paging } = selectRows<Record<string, unknown>>(req, sql, params);
  const tagMap = getTaskTagsMap(rows.map((r) => r.id as string));
  res.json(ok(listResult(rows.map((r) => mapTask(r, tagMap)), total, paging)));
});

// 全局任务列表：按标签跨项目聚合，必须叠加项目与字段级可见性条件
api.get('/global-tasks', (req, res) => {
  const vis = visibleTaskProjectWhere(req.authUser!, 't');
  const vt = visibleTaskWhere(req.authUser!, 't');
  const { status, assignee, q } = req.query as Record<string, string | undefined>;
  let sql = `SELECT t.*, u.name AS assignee_name, p.name AS project_name, p.visibility AS project_visibility
    FROM tasks t JOIN projects p ON p.id=t.project_id LEFT JOIN users u ON u.id=t.assignee_id
    WHERE t.archived=0 AND t.deleted_at IS NULL${vis.sql}${vt.sql}`;
  const params: unknown[] = [...vis.params, ...vt.params];
  if (status) { sql += ' AND t.status=?'; params.push(status); }
  if (assignee) { sql += ' AND t.assignee_id=?'; params.push(assignee); }
  if (q) { sql += ' AND (t.title LIKE ? OR t.code LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
  const tf = tagFilterSql(parseTagIds(req.query.tagIds), 't');
  sql += tf.sql; params.push(...tf.params);
  if (req.query.cursor !== undefined) {
    const limit = parsePaging(req).limit;
    const result = cursorTaskPage(sql, params, req.query.cursor, limit);
    if (!result) return res.status(400).json(fail('分页游标无效', 400));
    const tagMap = getTaskTagsMap(result.items.map((r) => r.id));
    res.json(ok({
      ...result,
      items: result.items.map((r) => ({
        ...mapTask(r, tagMap), projectName: r.project_name as string,
        projectVisibility: r.project_visibility as ProjectVisibility,
      })),
    }));
    return;
  }
  sql += ' ORDER BY t.due_date IS NULL, t.due_date, t.code';
  const { rows, total, paging } = selectRows<Record<string, unknown>>(req, sql, params, 200);
  const tagMap = getTaskTagsMap(rows.map((r) => r.id as string));
  const list = rows.map((r) => ({
    ...mapTask(r, tagMap), projectName: r.project_name as string, projectVisibility: r.project_visibility as ProjectVisibility,
  }));
  res.json(ok(listResult(list, total, paging)));
});

api.get('/tasks/:id', (req, res) => {
  if (!guardLiveTask(req, res, req.params.id)) return;
  const row = db.prepare(`${TASK_SELECT} WHERE t.id=? AND t.deleted_at IS NULL`).get(req.params.id) as Record<string, unknown>;
  res.json(ok(mapTask(row)));
});

/** 敏感任务可见范围查询；canManage 仅管理员、项目负责人与任务创建人 */
api.get('/tasks/:id/visibility', (req, res) => {
  const found = guardLiveTask(req, res, req.params.id);
  if (!found) return;
  const user = req.authUser!;
  const { task, project } = found;
  const viewerIds = (db.prepare('SELECT user_id FROM task_viewers WHERE task_id=? ORDER BY user_id')
    .all(req.params.id) as { user_id: string }[]).map((r) => r.user_id);
  const info: TaskVisibilityInfo = {
    sensitivity: (task.sensitivity as TaskSensitivity) ?? 'normal',
    viewerIds,
    canManage: user.role === 'admin' || project.owner_id === user.id || task.created_by === user.id,
  };
  res.json(ok(info));
});

api.put('/tasks/:id/visibility', (req, res) => {
  const found = guardLiveTask(req, res, req.params.id);
  if (!found) return;
  const user = req.authUser!;
  const { task, project } = found;
  const canManage = user.role === 'admin' || project.owner_id === user.id || task.created_by === user.id;
  if (!canManage) return res.status(403).json(fail('你没有权限修改该任务的可见范围', 403));
  const { sensitivity, viewerIds } = req.body as { sensitivity?: unknown; viewerIds?: unknown };
  if (typeof sensitivity !== 'string' || !SENSITIVITIES.has(sensitivity)) {
    return res.status(400).json(fail('任务敏感级别无效'));
  }
  if (sensitivity === 'confidential' && user.role !== 'admin' && project.owner_id !== user.id) {
    return res.status(403).json(fail('仅管理员或项目负责人可设为机密', 403));
  }
  const raw = viewerIds === undefined ? [] : viewerIds;
  if (!Array.isArray(raw)) return res.status(400).json(fail('可见成员格式无效'));
  const ids = [...new Set(raw.map(String))];
  for (const id of ids) if (!userExists(id)) return res.status(400).json(fail('可见成员不存在'));
  // 仅保留项目成员或管理员，避免给项目外用户授权形成越权通道
  const memberSet = new Set((db.prepare('SELECT user_id FROM project_members WHERE project_id=?')
    .all(project.id) as { user_id: string }[]).map((r) => r.user_id));
  const viewers = sensitivity === 'normal' ? [] : ids.filter((id) =>
    memberSet.has(id) || !!(db.prepare("SELECT 1 FROM users WHERE id=? AND role='admin'").get(id)));
  const actor = currentActor(req);
  const ts = now();
  db.transaction(() => {
    db.prepare('UPDATE tasks SET sensitivity=?, updated_at=?, version=version+1 WHERE id=? AND deleted_at IS NULL')
      .run(sensitivity, ts, req.params.id);
    db.prepare('DELETE FROM task_viewers WHERE task_id=?').run(req.params.id);
    if (sensitivity !== 'normal') {
      const ins = db.prepare('INSERT OR IGNORE INTO task_viewers (task_id,user_id,granted_by,created_at) VALUES (?,?,?,?)');
      for (const id of viewers) ins.run(req.params.id, id, actor, ts);
    }
    activity(req.params.id, project.id, actor, 'TASK_VISIBILITY_CHANGED', { sensitivity, viewerIds: viewers });
  })();
  res.json(ok({ sensitivity, viewerIds: viewers, canManage } as TaskVisibilityInfo));
});

api.post('/tasks', (req, res) => {
  const input = req.body as {
    projectId: string; title: string; assigneeId?: string; dueDate?: string;
    plannedStartAt?: string | null; plannedEndAt?: string | null; actualStartAt?: string | null;
    taskSetId?: string; description?: string; priority?: Priority; dependsOn?: string[]; tagIds?: string[];
    subtasks?: unknown; sensitivity?: TaskSensitivity;
  };
  if (!input.projectId || !input.title?.trim()) return res.status(400).json(fail('项目与任务标题必填'));
  const project = guardProjectTaskWrite(req, res, input.projectId);
  if (!project) return;
  const sensitivity = (input.sensitivity ?? 'normal') as TaskSensitivity;
  if (!SENSITIVITIES.has(sensitivity)) return res.status(400).json(fail('任务敏感级别无效'));
  if (sensitivity === 'confidential' && req.authUser!.role !== 'admin' && project.owner_id !== req.authUser!.id) {
    return res.status(403).json(fail('仅管理员或项目负责人可创建机密任务', 403));
  }
  const taskSet = parseTaskSetId(input.taskSetId, input.projectId);
  if (!taskSet.ok) return res.status(400).json(fail('任务分组不存在或不属于该项目'));
  const config = getConfig();
  const fieldErr = validateTaskFields(input as TaskPatch, config);
  if (fieldErr) return res.status(400).json(fail(fieldErr));
  const dependsOn = normalizeDeps(input.dependsOn);
  const depErr = validateDependencies(null, input.projectId, dependsOn, req.authUser!);
  if (depErr) return res.status(400).json(fail(depErr));
  const auto = applyAutoRules(input, config);
  const subtasks = normalizeSubtasks(input.subtasks);

  // 未显式指定负责人时默认指派给创建者；显式传 null / '' 仍可留空
  const assigneeId = input.assigneeId === undefined ? currentActor(req) : (input.assigneeId || null);
  const create = db.transaction(() => {
    const { next_seq } = db.prepare('UPDATE projects SET next_seq=next_seq+1 WHERE id=? RETURNING next_seq')
      .get(input.projectId) as { next_seq: number };
    const code = `${project.code_prefix}-${next_seq}`;
    const id = `t-${uid()}`;
    const ts = now();
    const maxOrder = (db.prepare('SELECT MAX(sort_order) AS m FROM tasks WHERE project_id=? AND deleted_at IS NULL').get(input.projectId) as { m: number | null }).m ?? 0;
    db.prepare(`INSERT INTO tasks (id,code,project_id,task_set_id,title,description,status,assignee_id,due_date,
      planned_start_at,planned_end_at,actual_start_at,
      sort_order,priority,priority_source,tags,subtasks,depends_on,created_by,created_at,updated_at,sensitivity)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, code, input.projectId, taskSet.value, input.title.trim(), input.description ?? null,
      'TODO', assigneeId, input.dueDate ?? null,
      input.plannedStartAt || null, input.plannedEndAt || null, input.actualStartAt || null,
      maxOrder + 1,
      input.priority ?? auto.priority, input.priority ? 'manual' : auto.source,
      '[]', JSON.stringify(subtasks), JSON.stringify(dependsOn), currentActor(req), ts, ts, sensitivity,
    );
    if (Array.isArray(input.tagIds)) {
      try { setTaskTags(id, input.tagIds.map(String), currentActor(req)); }
      catch (e) { console.error('[tasks] 新建任务写入标签失败', e); }
    }
    activity(id, input.projectId, currentActor(req), 'TASK_CREATED', { code, title: input.title });
    // 自己的操作不给自己发提醒
    if (assigneeId && assigneeId !== currentActor(req)) inbox(assigneeId, 'ASSIGNED', id, { title: input.title, code });
    return code;
  });
  const code = create();
  const row = db.prepare(`${TASK_SELECT} WHERE code=? AND t.deleted_at IS NULL`).get(code) as Record<string, unknown>;
  res.json(ok(mapTask(row)));
});

/** 多行批量新建：共享项目/负责人/截止日期等字段，逐行生成编号并写入审计，单次最多 100 条 */
api.post('/tasks/batch-create', (req, res) => {
  const input = req.body as {
    projectId: string; titles?: string[]; assigneeId?: string; dueDate?: string;
    plannedStartAt?: string | null; plannedEndAt?: string | null; actualStartAt?: string | null;
    taskSetId?: string; description?: string; priority?: Priority; tagIds?: string[];
    subtasks?: unknown; sensitivity?: TaskSensitivity;
  };
  if (!input.projectId || !Array.isArray(input.titles) || !input.titles.length) {
    return res.status(400).json(fail('项目与任务标题必填'));
  }
  if (input.titles.length > 100) return res.status(400).json(fail('单次最多批量创建 100 条任务'));
  const titles = input.titles.map((t) => typeof t === 'string' ? t.trim() : '').filter(Boolean);
  if (!titles.length) return res.status(400).json(fail('任务标题不能为空'));
  const project = guardProjectTaskWrite(req, res, input.projectId);
  if (!project) return;
  const sensitivity = (input.sensitivity ?? 'normal') as TaskSensitivity;
  if (!SENSITIVITIES.has(sensitivity)) return res.status(400).json(fail('任务敏感级别无效'));
  if (sensitivity === 'confidential' && req.authUser!.role !== 'admin' && project.owner_id !== req.authUser!.id) {
    return res.status(403).json(fail('仅管理员或项目负责人可创建机密任务', 403));
  }
  const taskSet = parseTaskSetId(input.taskSetId, input.projectId);
  if (!taskSet.ok) return res.status(400).json(fail('任务分组不存在或不属于该项目'));
  const config = getConfig();
  const shared = { ...input, projectId: input.projectId };
  for (let i = 0; i < input.titles.length; i++) {
    const title = typeof input.titles[i] === 'string' ? input.titles[i].trim() : '';
    if (!title) return res.status(400).json(fail(`第 ${i + 1} 行标题不能为空`));
    const err = validateTaskFields({ ...shared, title } as TaskPatch, config);
    if (err) return res.status(400).json(fail(`第 ${i + 1} 行无效：${err}`));
  }
  const assigneeId = input.assigneeId === undefined ? currentActor(req) : (input.assigneeId || null);
  const subtasks = normalizeSubtasks(input.subtasks);
  const actor = currentActor(req);
  const codes = db.transaction(() => {
    const seqStmt = db.prepare('UPDATE projects SET next_seq=next_seq+1 WHERE id=? RETURNING next_seq');
    const maxOrder = (db.prepare('SELECT MAX(sort_order) AS m FROM tasks WHERE project_id=? AND deleted_at IS NULL')
      .get(input.projectId) as { m: number | null }).m ?? 0;
    const insert = db.prepare(`INSERT INTO tasks (id,code,project_id,task_set_id,title,description,status,assignee_id,due_date,
      planned_start_at,planned_end_at,actual_start_at,
      sort_order,priority,priority_source,tags,subtasks,depends_on,created_by,created_at,updated_at,sensitivity)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const out: string[] = [];
    for (let i = 0; i < titles.length; i++) {
      const title = titles[i];
      const { next_seq } = seqStmt.get(input.projectId) as { next_seq: number };
      const code = `${project.code_prefix}-${next_seq}`;
      const id = `t-${uid()}`;
      const ts = now();
      const auto = applyAutoRules({ ...shared, title }, config);
      insert.run(id, code, input.projectId, taskSet.value, title, input.description ?? null,
        'TODO', assigneeId, input.dueDate ?? null,
        input.plannedStartAt || null, input.plannedEndAt || null, input.actualStartAt || null,
        maxOrder + i + 1,
        input.priority ?? auto.priority, input.priority ? 'manual' : auto.source,
        '[]', JSON.stringify(subtasks), '[]', actor, ts, ts, sensitivity);
      if (Array.isArray(input.tagIds)) {
        try { setTaskTags(id, input.tagIds.map(String), actor); }
        catch (e) { console.error('[tasks] 批量新建写入标签失败', e); }
      }
      activity(id, input.projectId, actor, 'TASK_CREATED', { code, title, batch: true });
      if (assigneeId && assigneeId !== actor) inbox(assigneeId, 'ASSIGNED', id, { title, code });
      out.push(code);
    }
    activity('', input.projectId, actor, 'TASK_BATCH_CREATED', { count: out.length });
    return out;
  })();
  res.json(ok({ count: codes.length, codes }));
});

/** 按配置中的子任务自动建议规则生成草稿，仅返回建议、不写库 */
api.post('/tasks/suggest-subtasks', (req, res) => {
  const { title, description, projectId, existing } = req.body as {
    title?: string; description?: string; projectId?: string; existing?: unknown;
  };
  if (!title?.trim()) return res.status(400).json(fail('请输入任务标题'));
  if (projectId && !guardProjectView(req, res, projectId)) return;
  const cfg = getConfig();
  if (!cfg.task.subtasks?.enabled || !cfg.task.subtasks?.autoSuggest) {
    return res.json(ok({ subtasks: [] }));
  }
  const draft = suggestSubtasksFromRules(
    { title: title.trim(), description },
    cfg.task.subtasks.rules ?? [],
    normalizeSubtasks(existing),
  );
  res.json(ok({ subtasks: draft }));
});

api.patch('/tasks/:id', (req, res) => {
  const found = guardLiveTask(req, res, req.params.id, true);
  if (!found) return;
  const current = found.task;
  const patch = req.body as Omit<Partial<Task>, 'taskSetId'> & {
    title?: string; tagIds?: string[]; taskSetId?: string | null; version?: number;
  };
  // 乐观锁：请求带上 version 时必须与库中一致，否则拒绝覆盖他人的更新
  if (patch.version !== undefined && patch.version !== null) {
    const expected = Number(patch.version);
    if (Number.isInteger(expected) && expected !== Number(current.version ?? 0)) {
      return res.status(409).json(fail('任务已被他人更新，请刷新后重试', 409));
    }
  }
  const config = getConfig();
  const fieldErr = validateTaskFields(patch as TaskPatch, config, { partial: true });
  if (fieldErr) return res.status(400).json(fail(fieldErr));
  if ('taskSetId' in patch) {
    const taskSet = parseTaskSetId(patch.taskSetId, current.project_id as string);
    if (!taskSet.ok) return res.status(400).json(fail('任务分组不存在或不属于该项目'));
    patch.taskSetId = taskSet.value;
  }
  // 依赖校验以本次请求生效后的值为准（禁止同请求改依赖并标记完成绕过）
  const effectiveDeps = 'dependsOn' in patch
    ? normalizeDeps(patch.dependsOn).filter((d) => d !== req.params.id)
    : depsOf(req.params.id);
  const depErr = validateDependencies(req.params.id, current.project_id as string, effectiveDeps, req.authUser!);
  if (depErr) return res.status(400).json(fail(depErr));
  if ('dependsOn' in patch) patch.dependsOn = effectiveDeps;
  const statuses = config.task.statuses;
  const toDone = 'status' in patch ? isDoneStatus(String(patch.status), statuses) : isDoneStatus(String(current.status), statuses);
  const fromDone = isDoneStatus(String(current.status), statuses);
  const ts = now();
  // 完成时刻由状态流转决定，实际开始不能晚于完成时刻
  const effectiveActualStart = 'actualStartAt' in patch
    ? (patch.actualStartAt || null) : (current.actual_start_at as string | null);
  const effectiveCompletedAt = toDone ? (current.completed_at ?? ts) : null;
  const timeErr = validateTaskTimeFields({
    plannedStartAt: 'plannedStartAt' in patch ? patch.plannedStartAt : current.planned_start_at,
    plannedEndAt: 'plannedEndAt' in patch ? patch.plannedEndAt : current.planned_end_at,
    actualStartAt: effectiveActualStart, completedAt: effectiveCompletedAt,
  });
  if (timeErr) return res.status(400).json(fail(timeErr, 400));
  if (toDone) {
    const blockers = unfinishedDeps(effectiveDeps, req.authUser!);
    if (blockers) return res.status(400).json(fail(`有 ${blockers} 条前置任务未完成`));
  }

  const allowed: Record<string, string> = {
    title: 'title', description: 'description', status: 'status', assigneeId: 'assignee_id',
    dueDate: 'due_date', plannedStartAt: 'planned_start_at', plannedEndAt: 'planned_end_at',
    actualStartAt: 'actual_start_at', order: 'sort_order', priority: 'priority', subtasks: 'subtasks',
    dependsOn: 'depends_on', taskSetId: 'task_set_id',
  };
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, col] of Object.entries(allowed)) {
    if (!(key in patch)) continue;
    let value = (patch as Record<string, unknown>)[key];
    if (key === 'subtasks') value = JSON.stringify(normalizeSubtasks(value));
    else if (key === 'dependsOn') value = JSON.stringify(value ?? []);
    sets.push(`${col}=?`);
    values.push(value ?? null);
  }

  // 自动判断（仅当未手工指定 priority）
  if (!('priority' in patch) && config.task.priority.enabled && (patch.title || patch.dueDate !== undefined)) {
    const auto = applyAutoRules({
      title: patch.title ?? (current.title as string),
      description: patch.description ?? (current.description as string),
      dueDate: 'dueDate' in patch ? patch.dueDate as string | null : current.due_date as string | null,
    }, config);
    if (auto.priority) {
      sets.push('priority=?', 'priority_source=?');
      values.push(auto.priority, auto.source);
    }
  }

  if ('status' in patch) {
    sets.push('completed_at=?');
    values.push(toDone ? (current.completed_at ?? ts) : null);
    // 实际开始随状态流转自动采集；重开视为新的执行区间，未经历进行中直接在完成时以创建时间兜底
    if (!('actualStartAt' in patch)) {
      const working = isActiveStatus(String(patch.status), statuses) && patch.status !== 'TODO';
      if (fromDone && !toDone) {
        sets.push('actual_start_at=?');
        values.push(working ? ts : null);
      } else if (toDone && !current.actual_start_at) {
        sets.push('actual_start_at=?');
        values.push(current.created_at as string);
      } else if (!toDone && working && !current.actual_start_at) {
        sets.push('actual_start_at=?');
        values.push(ts);
      }
    }
  }
  sets.push('updated_at=?');
  values.push(ts);
  sets.push('version=version+1');
  values.push(req.params.id);

  // 主更新、审计、通知、标签同事务，避免中间状态被其它请求读到
  const actor = currentActor(req);
  db.transaction(() => {
    db.prepare(`UPDATE tasks SET ${sets.join(',')} WHERE id=? AND deleted_at IS NULL`).run(...values);

    // 写审计与通知
    if (patch.status && patch.status !== current.status) {
      const rawReason = (patch as Record<string, unknown>).statusReason;
      const reason = typeof rawReason === 'string' && rawReason.trim()
        ? rawReason.trim().slice(0, 200) : undefined;
      activity(req.params.id, current.project_id as string, actor, 'STATUS_CHANGED', { from: current.status, to: patch.status, ...(reason ? { reason } : {}) });
      const assignee = current.assignee_id as string | null;
      if (assignee && assignee !== actor) inbox(assignee, 'STATUS_CHANGED', req.params.id, { title: current.title, to: patch.status, ...(reason ? { reason } : {}) });
    }
    if ('assigneeId' in patch && patch.assigneeId !== current.assignee_id) {
      activity(req.params.id, current.project_id as string, actor, 'ASSIGNEE_CHANGED', { from: current.assignee_id, to: patch.assigneeId });
      if (patch.assigneeId && patch.assigneeId !== actor) inbox(patch.assigneeId, 'ASSIGNED', req.params.id, { title: current.title, code: current.code });
    }
    if ('dueDate' in patch && patch.dueDate !== current.due_date) {
      activity(req.params.id, current.project_id as string, actor, 'DUE_DATE_CHANGED', { from: current.due_date, to: patch.dueDate });
    }
    if (['plannedStartAt', 'plannedEndAt', 'actualStartAt'].some((k) => k in patch)) {
      const changed = ['plannedStartAt', 'plannedEndAt', 'actualStartAt'].some((k) =>
        (patch as Record<string, unknown>)[k] !== null && (patch as Record<string, unknown>)[k] !== current[k === 'actualStartAt' ? 'actual_start_at' : k === 'plannedStartAt' ? 'planned_start_at' : 'planned_end_at']);
      if (changed) {
        activity(req.params.id, current.project_id as string, actor, 'TASK_TIME_CHANGED', {
          plannedStartAt: 'plannedStartAt' in patch ? patch.plannedStartAt ?? null : current.planned_start_at,
          plannedEndAt: 'plannedEndAt' in patch ? patch.plannedEndAt ?? null : current.planned_end_at,
          actualStartAt: 'actualStartAt' in patch ? patch.actualStartAt ?? null : current.actual_start_at,
        });
      }
    }
    if ('priority' in patch) {
      activity(req.params.id, current.project_id as string, actor, 'PRIORITY_CHANGED', { to: patch.priority });
    }
    if ('dependsOn' in patch) {
      activity(req.params.id, current.project_id as string, actor, 'DEPENDENCY_CHANGED', { dependsOn: patch.dependsOn });
    }
    if ('subtasks' in patch) {
      const before = safeJson<Subtask[]>(current.subtasks ?? '[]', []);
      const after = normalizeSubtasks(patch.subtasks);
      if (!sameSubtasks(before, after)) {
        activity(req.params.id, current.project_id as string, actor, 'SUBTASK_CHANGED', subtaskStats(after));
      }
    }
    if (Array.isArray(patch.tagIds)) {
      try { setTaskTags(req.params.id, patch.tagIds.map(String), actor); }
      catch (e) { console.error('[tasks] 更新任务标签失败', e); }
    }
  })();

  const row = db.prepare(`${TASK_SELECT} WHERE t.id=? AND t.deleted_at IS NULL`).get(req.params.id) as Record<string, unknown>;
  res.json(ok(mapTask(row)));
});

api.delete('/tasks/:id', (req, res) => {
  const found = guardLiveTask(req, res, req.params.id, true);
  if (!found) return;
  const current = found.task;
  const actor = currentActor(req);
  const ts = now();
  db.transaction(() => {
    // 软删除进回收站：保留任务行与附件/留言/动态，供后续恢复与定期清理
    db.prepare('UPDATE tasks SET deleted_at=?, deleted_by=?, updated_at=?, version=version+1 WHERE id=? AND deleted_at IS NULL')
      .run(ts, actor, ts, req.params.id);
    // 清理其他任务对此任务的依赖引用，避免悬挂依赖
    const referencing = db.prepare('SELECT id, depends_on FROM tasks WHERE deleted_at IS NULL AND depends_on LIKE ?')
      .all(`%"${req.params.id}"%`) as { id: string; depends_on: string }[];
    const updateDeps = db.prepare('UPDATE tasks SET depends_on=? WHERE id=?');
    for (const r of referencing) {
      const deps = safeJson<string[]>(r.depends_on ?? '[]', []);
      if (!Array.isArray(deps)) continue;
      updateDeps.run(JSON.stringify(deps.filter((d) => d !== req.params.id)), r.id);
    }
    activity('', current.project_id as string, actor, 'TASK_DELETED', { code: current.code, title: current.title });
  })();
  res.json(ok({ id: req.params.id }));
});

// ---------- 留言 / 附件 / 动态 ----------
api.get('/tasks/:id/comments', (req, res) => {
  if (!guardLiveTask(req, res, req.params.id)) return;
  const sql = `SELECT c.*, u.name AS author_name FROM comments c LEFT JOIN users u ON u.id=c.author_id
    WHERE c.task_id=? ORDER BY c.created_at, c.rowid`;
  const { rows, total, paging } = selectRows<Record<string, unknown>>(req, sql, [req.params.id]);
  const list = rows.map((r) => ({
    id: r.id, taskId: r.task_id, authorId: r.author_id,
    authorName: (r.author_name as string) ?? '未知', content: r.content, createdAt: r.created_at,
  }));
  res.json(ok(listResult(list, total, paging)));
});

api.post('/tasks/:id/comments', (req, res) => {
  const { content } = req.body as { content: string };
  const authorId = currentActor(req); // 留言作者以登录用户为准，不接受前端伪造
  if (!content?.trim()) return res.status(400).json(fail('留言内容不能为空'));
  const found = guardLiveTask(req, res, req.params.id, true);
  if (!found) return;
  const task = found.task;
  const id = uid();
  const ts = now();
  db.transaction(() => {
    db.prepare('INSERT INTO comments (id,task_id,author_id,content,created_at) VALUES (?,?,?,?,?)')
      .run(id, req.params.id, authorId, content.trim(), ts);
    activity(req.params.id, task.project_id as string, authorId, 'COMMENT_ADDED', { content: content.trim().slice(0, 40) });
    const assignee = task.assignee_id as string | null;
    if (assignee && assignee !== authorId) inbox(assignee, 'COMMENTED', req.params.id, { title: task.title, content: content.trim().slice(0, 40) });
  })();
  const author = db.prepare('SELECT name FROM users WHERE id=?').get(authorId) as { name: string };
  res.json(ok({ id, taskId: req.params.id, authorId, authorName: author.name, content: content.trim(), createdAt: ts }));
});

api.get('/tasks/:id/attachments', (req, res) => {
  if (!guardLiveTask(req, res, req.params.id)) return;
  const { rows, total, paging } = selectRows<Record<string, unknown>>(
    req, 'SELECT * FROM attachments WHERE task_id=? ORDER BY created_at', [req.params.id]);
  const list = rows.map((r) => ({
    id: r.id, taskId: r.task_id, fileName: r.file_name, url: r.url,
    mimeType: r.mime_type, size: r.size, uploadedBy: r.uploaded_by, createdAt: r.created_at,
  }));
  res.json(ok(listResult(list, total, paging)));
});

api.get('/tasks/:id/activities', (req, res) => {
  if (!guardLiveTask(req, res, req.params.id)) return;
  const { rows, total, paging } = selectRows<Record<string, unknown>>(
    req, 'SELECT * FROM activities WHERE task_id=? ORDER BY created_at DESC', [req.params.id]);
  const list = rows.map((r) => ({
    id: r.id, taskId: r.task_id, projectId: r.project_id, actorId: r.actor_id,
    type: r.type, payload: safeJson<Record<string, unknown>>(r.payload, {}), createdAt: r.created_at,
  }));
  res.json(ok(listResult(list, total, paging)));
});

// ---------- 收件箱 ----------
api.get('/inbox', (req, res) => {
  // 项目转私密、成员被移出或任务设为敏感后，历史通知不得继续泄露任务标题与编号
  const vis = visibleTaskProjectWhere(req.authUser!, 't');
  const vt = visibleTaskWhere(req.authUser!, 't');
  const visCond = `${vis.sql}${vt.sql}`.replace(/^\s*AND\s+/, '');
  // 管理员的可见性条件为空，不能拼出空的 OR () 子句
  const extra = visCond
    ? ` AND (i.task_id IS NULL OR i.task_id='' OR (t.deleted_at IS NULL AND (${visCond})))`
    : ` AND (i.task_id IS NULL OR i.task_id='' OR t.deleted_at IS NULL)`;
  const me = currentActor(req);
  const sql = `SELECT i.* FROM inbox i LEFT JOIN tasks t ON t.id=i.task_id
    WHERE i.user_id=?${extra}
    ORDER BY i.created_at DESC`;
  const { rows, total, paging } = selectRows<Record<string, unknown>>(req, sql, [me, ...vis.params, ...vt.params], 100);
  // 会话提醒：校验成员身份、返回会话指针，并从 messages 富化展示内容
  const list = rows
    .filter((r) => !r.conversation_id || isConversationMember(r.conversation_id as string, me))
    .map((r) => ({
      id: r.id, userId: r.user_id, type: r.type, taskId: r.task_id,
      conversationId: r.conversation_id ?? undefined,
      payload: r.conversation_id
        ? { ...safeJson<Record<string, unknown>>(r.payload, {}), ...dmInboxPayload(r.conversation_id as string) }
        : safeJson<Record<string, unknown>>(r.payload, {}),
      isRead: !!r.is_read, createdAt: r.created_at,
    }));
  res.json(ok(listResult(list, total, paging)));
});

api.post('/inbox/read-all', (req, res) => {
  // 私信提醒由会话已读状态驱动，一键全部已读不能制造「假已读」
  const result = db.prepare('UPDATE inbox SET is_read=1 WHERE user_id=? AND is_read=0 AND conversation_id IS NULL').run(currentActor(req));
  res.json(ok({ updated: result.changes }));
});

api.patch('/inbox/:id/read', (req, res) => {
  const me = currentActor(req);
  db.transaction(() => {
    const row = db.prepare('SELECT conversation_id FROM inbox WHERE id=? AND user_id=?').get(req.params.id, me) as { conversation_id: string | null } | undefined;
    db.prepare('UPDATE inbox SET is_read=1 WHERE id=? AND user_id=?').run(req.params.id, me);
    const convId = row?.conversation_id;
    if (!convId || !isConversationMember(convId, me)) return;
    // 从收件箱点开私信提醒等价于读完整个会话：推进水位线并清掉该会话的其它提醒
    const at = lastMessageOf(convId)?.created_at ?? now();
    db.prepare(`INSERT INTO conversation_reads (conversation_id,user_id,last_read_at) VALUES (?,?,?)
      ON CONFLICT(conversation_id,user_id) DO UPDATE SET
        last_read_at=CASE WHEN excluded.last_read_at>conversation_reads.last_read_at THEN excluded.last_read_at ELSE conversation_reads.last_read_at END`)
      .run(convId, me, at);
    db.prepare(`UPDATE inbox SET is_read=1 WHERE user_id=? AND conversation_id=? AND type IN (${DM_INBOX_TYPE_SQL})`)
      .run(me, convId, ...DM_INBOX_TYPES);
  })();
  res.json(ok({ id: req.params.id }));
});

api.get('/activities', (req, res) => {
  const projectId = req.query.projectId as string | undefined;
  if (projectId && !guardProjectView(req, res, projectId)) return;
  const vis = visibleProjectWhere(req.authUser!, 'p');
  // 软删除或不可见任务的动态不再出现在项目/全局动态流中
  const vt = visibleTaskWhere(req.authUser!, 't');
  const vtCond = vt.sql.replace(/^\s*AND\s+/, '');
  const live = ` AND (a.task_id IS NULL OR a.task_id='' OR EXISTS (SELECT 1 FROM tasks t WHERE t.id=a.task_id AND t.deleted_at IS NULL${vtCond ? ` AND (${vtCond})` : ''}))`;
  const sql = `SELECT a.* FROM activities a JOIN projects p ON p.id=a.project_id
    WHERE ${projectId ? 'a.project_id=?' : '1=1'}${vis.sql}${live} ORDER BY a.created_at DESC`;
  const params = projectId ? [projectId, ...vis.params, ...vt.params] : [...vis.params, ...vt.params];
  const { rows, total, paging } = selectRows<Record<string, unknown>>(req, sql, params, 200);
  const list = rows.map((r) => ({
    id: r.id, taskId: r.task_id, projectId: r.project_id, actorId: r.actor_id,
    type: r.type, payload: safeJson<Record<string, unknown>>(r.payload, {}), createdAt: r.created_at,
  }));
  res.json(ok(listResult(list, total, paging)));
});
