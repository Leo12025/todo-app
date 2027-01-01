import { Router } from 'express';
import { db } from '../db.js';
import { isActiveStatus, isDoneStatus } from '@shared/status';
import { actor as currentActor } from '../auth.js';
import { getConfig, normalizeHomeLayout, validateHomeLayout } from '../config.js';
import { businessToday } from '../env.js';
import { visibleProjectWhere, visibleTaskProjectWhere, visibleTaskWhere, visibleProjectIds, projectRow, canWriteProjectTasks } from '../visibility.js';
import { safeJson } from '../pagination.js';
import { computeUnread, dmInboxPayload, isConversationMember } from '../messageCenter.js';
import { validDate } from '../validation.js';
import { resolveTaskCreateDefaults, saveTaskCreateDefaults, validateTaskCreateDefaultsPatch } from '../taskDefaults.js';
import { chinaDayStartIso, chinaNextDayStartIso } from '../../shared/timezone.js';
import type { AuthUser } from '../auth.js';
import type { ApiResponse, HomeActivity, HomeData, HomeLayoutInfo, HomeNotice, HomeTask, Note, TaskStatus } from '@shared/types';

export const home = Router();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });

// 统一业务时区自然日，避免 SQLite date('now') 的 UTC 偏差
const localDay = (d: Date) => businessToday(d);

const STATUS_LABEL: Record<string, string> = { TODO: '待开始', IN_PROGRESS: '进行中', DONE: '已完成' };
function describe(type: string, payload: Record<string, unknown>) {
  switch (type) {
    case 'STATUS_CHANGED': {
      const to = String(payload.to ?? '');
      return `把状态改为 ${STATUS_LABEL[to] ?? to}`;
    }
    case 'ASSIGNEE_CHANGED': return `调整了负责人`;
    case 'COMMENT_ADDED': return `留言：${String(payload.content ?? '')}`;
    case 'TASK_CREATED': return `创建了任务 ${String(payload.code ?? '')}`;
    case 'TASK_DELETED': return `删除了任务 ${String(payload.code ?? '')}`;
    case 'ATTACHMENT_ADDED': return `上传了附件 ${String(payload.fileName ?? '')}`;
    case 'DUE_DATE_CHANGED': return '调整了截止日期';
    case 'PRIORITY_CHANGED': return '调整了优先级';
    case 'DEPENDENCY_CHANGED': return '调整了前置任务';
    case 'BATCH_CHANGED': return '批量修改了任务';
    case 'CONFIG_CHANGED': return '更新了系统配置';
    case 'CALENDAR_LINK_CHANGED': return `调整了日程「${String(payload.title ?? '')}」的关联`;
    default: return type;
  }
}

const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });

/** 有效布局 = 内置默认 ← app_config.home（管理员全局默认）← 当前用户偏好 */
export function resolveHomeLayout(userId: string): HomeLayoutInfo {
  const global = normalizeHomeLayout(getConfig().home);
  const row = db.prepare('SELECT layout_json FROM user_home_preferences WHERE user_id=?').get(userId) as { layout_json: string } | undefined;
  if (!row) return { layout: global, source: 'default' };
  try {
    const parsed = safeJson<unknown>(row.layout_json, null);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { layout: global, source: 'default' };
    return { layout: normalizeHomeLayout({ ...global, ...parsed }), source: 'custom' };
  } catch { return { layout: global, source: 'default' }; }
}

/** 首页最近笔记：在查询层限量，避免 listNotes 全量取回再 slice */
function recentNotesFor(user: AuthUser, limit = 5): Note[] {
  const visible = visibleProjectIds(user);
  const scope = visible.length ? visible.map(() => '?').join(',') : 'NULL';
  const rows = db.prepare(`SELECT n.* FROM notes n
    WHERE (n.author_id=? OR (n.project_id IS NOT NULL AND n.project_id IN (${scope})))
      AND n.archived_at IS NULL
    ORDER BY n.pinned DESC, n.updated_at DESC LIMIT ?`).all(user.id, ...visible, limit) as {
      id: string; author_id: string; project_id: string | null; title: string; content: string;
      pinned: number; archived_at: string | null; created_at: string; updated_at: string;
    }[];
  if (!rows.length) return [];
  const authorIds = [...new Set(rows.map((r) => r.author_id))];
  const projectIds = [...new Set(rows.map((r) => r.project_id).filter((id): id is string => !!id))];
  const names = (q: string, ids: string[]) => ids.length
    ? db.prepare(`SELECT id, name FROM ${q} WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as { id: string; name: string }[]
    : [];
  const nameById = new Map([...names('users', authorIds), ...names('projects', projectIds)].map((r) => [r.id, r.name]));
  const vt = visibleTaskWhere(user, 't');
  const links = db.prepare(`SELECT nl.note_id, nl.task_id FROM note_links nl JOIN tasks t ON t.id=nl.task_id
    WHERE nl.note_id IN (${rows.map(() => '?').join(',')})${vt.sql}`)
    .all(...rows.map((r) => r.id), ...vt.params) as { note_id: string; task_id: string }[];
  const linkMap = new Map<string, string[]>();
  for (const l of links) {
    const arr = linkMap.get(l.note_id) ?? [];
    arr.push(l.task_id);
    linkMap.set(l.note_id, arr);
  }
  return rows.map((r) => {
    const project = r.project_id ? projectRow(r.project_id) : null;
    return {
      id: r.id, authorId: r.author_id, authorName: nameById.get(r.author_id),
      projectId: r.project_id, projectName: r.project_id ? (nameById.get(r.project_id) ?? '已删除项目') : null,
      title: r.title, content: r.content, pinned: !!r.pinned, archivedAt: r.archived_at,
      createdAt: r.created_at, updatedAt: r.updated_at, taskIds: linkMap.get(r.id) ?? [],
      isMine: r.author_id === user.id,
      canEdit: project ? canWriteProjectTasks(user, project) : r.author_id === user.id,
    };
  });
}

// 工作台首页聚合：一次请求拿到「与我相关 + 跨项目 + 今天」的全部信息及当前有效布局
home.get('/home', (req, res) => {
  const me = currentActor(req);
  const layoutInfo = resolveHomeLayout(me);
  const layout = layoutInfo.layout;
  const now = new Date();
  const today = localDay(now);
  const inSoon = localDay(new Date(now.getTime() + layout.dueSoonDays * 86400000));
  const weekEnd = localDay(new Date(now.getTime() + 6 * 86400000));
  const schedule = queryMyCalendar(req.authUser!, today, weekEnd); // 今日起 7 天排期，不受 attentionLimit 截断

  const visP = visibleProjectWhere(req.authUser!, 'p');
  const visT = visibleTaskProjectWhere(req.authUser!, 't');
  const visField = visibleTaskWhere(req.authUser!, 't');
  const visFieldCond = visField.sql.replace(/^\s*AND\s+/, '');

  // 我的未完成任务（跨项目，未归档，仅可见项目与可见任务）
  const mine = db.prepare(`SELECT t.id, t.code, t.title, t.status, t.due_date, t.project_id, p.name AS project_name
    FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.archived = 0 AND t.deleted_at IS NULL AND t.assignee_id = ? AND status_is_active(t.status)=1${visP.sql}${visField.sql}
    LIMIT 500`).all(me, ...visP.params, ...visField.params) as {
      id: string; code: string; title: string; status: string; due_date: string | null; project_id: string; project_name: string;
    }[];

  // 个人空间任务：仅当前用户可见，与项目任务一起纳入「需要关注」与概览计数
  const personal = db.prepare(`SELECT id, title, status, due_date, completed_at FROM personal_tasks WHERE user_id=? LIMIT 500`)
    .all(me) as { id: string; title: string; status: string; due_date: string | null; completed_at: string | null }[];
  const statusOptions = getConfig().task.statuses;
  const personalOpen = personal.filter((t) => isActiveStatus(t.status, statusOptions));

  const toTask = (r: typeof mine[number]): HomeTask => ({
    id: r.id, code: r.code, title: r.title, status: r.status as TaskStatus,
    dueDate: r.due_date, projectId: r.project_id, projectName: r.project_name, source: 'project',
  });
  const overdue = (d: string | null) => !!d && d < today;
  const dueSoon = (d: string | null) => !!d && d >= today && d <= inSoon;
  const rank = (t: HomeTask) => overdue(t.dueDate) ? 0 : dueSoon(t.dueDate) ? 1 : t.status === 'IN_PROGRESS' ? 2 : 3;
  const personalAsHome: HomeTask[] = personalOpen.map((t) => ({
    id: t.id, code: '个人', title: t.title, status: t.status as TaskStatus,
    dueDate: t.due_date, projectId: '', projectName: '个人空间', source: 'personal',
  }));
  const attention = [...mine.map(toTask), ...personalAsHome].sort((a, b) =>
    rank(a) - rank(b) || (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || a.code.localeCompare(b.code)
  ).slice(0, layout.attentionLimit);

  const totals = db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN status_is_done(t.status)=1 THEN 1 ELSE 0 END) AS done
    FROM tasks t WHERE t.archived = 0 AND t.deleted_at IS NULL AND t.assignee_id = ?
      AND (status_is_active(t.status)=1 OR status_is_done(t.status)=1)${visT.sql}${visField.sql}`)
    .get(me, ...visT.params, ...visField.params) as { total: number; done: number | null };
  const dayStart = chinaDayStartIso(today);
  const dayEnd = chinaNextDayStartIso(today);
  const projectDoneToday = (db.prepare(`SELECT COUNT(*) AS n FROM tasks t
    WHERE t.archived = 0 AND t.deleted_at IS NULL AND t.assignee_id = ? AND status_is_done(t.status)=1 AND t.completed_at >= ? AND t.completed_at < ?${visT.sql}${visField.sql}`)
    .get(me, dayStart, dayEnd, ...visT.params, ...visField.params) as { n: number }).n;
  const personalDoneToday = personal.filter((t) => isDoneStatus(t.status, statusOptions) && !!t.completed_at && t.completed_at >= dayStart && t.completed_at < dayEnd).length;
  const doneToday = projectDoneToday + personalDoneToday;

  const noticeRows = db.prepare(`SELECT i.* FROM inbox i LEFT JOIN tasks t ON t.id=i.task_id
    WHERE i.user_id = ? AND i.is_read = 0
      AND (i.task_id IS NULL OR i.task_id='' OR (t.deleted_at IS NULL${visT.sql}${visField.sql}))
    ORDER BY i.created_at DESC LIMIT ?`).all(me, ...visT.params, ...visField.params, layout.noticeLimit + 5) as Record<string, unknown>[];
  // 一次性批量取会话内容，避免每条通知再查一次 messages / users
  const prepared = noticeRows.flatMap((r) => {
    const conversationId = (r.conversation_id as string) || undefined;
    if (conversationId && !isConversationMember(conversationId, me)) return [];
    const p = safeJson<Record<string, string>>(r.payload, {});
    const dm: Record<string, string> = conversationId ? dmInboxPayload(conversationId) : {};
    return [{ r, conversationId, p, dm }];
  });
  const senderIds = [...new Set(prepared.map((x) => x.dm.senderId).filter((id): id is string => !!id))];
  const senderNames = senderIds.length
    ? db.prepare(`SELECT id, name FROM users WHERE id IN (${senderIds.map(() => '?').join(',')})`)
      .all(...senderIds) as { id: string; name: string }[]
    : [];
  const nameOf = new Map(senderNames.map((u) => [u.id, u.name]));
  const notices: HomeNotice[] = prepared.map(({ r, conversationId, p, dm }) => {
    const senderName = dm.senderId ? nameOf.get(dm.senderId) : '';
    return {
      id: r.id as string, type: r.type as string, taskId: (r.task_id as string) ?? undefined,
      conversationId, senderId: dm.senderId,
      title: p.title ?? p.content ?? (dm.content ? (senderName ? `${senderName}：${dm.content}` : dm.content) : '任务动态'),
      code: p.code, createdAt: r.created_at as string,
    };
  }).slice(0, layout.noticeLimit);
  // 与顶栏、企微工作台共用同一口径：通知未读 + 会话未读
  const unread = computeUnread(me).total;

  const activityRows = db.prepare(`SELECT a.*, u.name AS actor_name, p.name AS project_name
    FROM activities a LEFT JOIN users u ON u.id = a.actor_id JOIN projects p ON p.id = a.project_id
    WHERE 1=1${visP.sql}
      AND (a.task_id IS NULL OR a.task_id='' OR EXISTS (SELECT 1 FROM tasks t
        WHERE t.id=a.task_id AND t.deleted_at IS NULL${visFieldCond ? ` AND (${visFieldCond})` : ''}))
    ORDER BY a.created_at DESC LIMIT ?`).all(...visP.params, ...visField.params, layout.recentLimit) as Record<string, unknown>[];
  const recent: HomeActivity[] = activityRows.map((r) => ({
    id: r.id as string,
    actorName: (r.actor_name as string) ?? '未知用户',
    projectName: (r.project_name as string) ?? '',
    taskId: (r.task_id as string) ?? undefined,
    description: describe(r.type as string, safeJson<Record<string, unknown>>(r.payload, {})),
    createdAt: r.created_at as string,
  }));

  const projectLoad = db.prepare(`SELECT p.id, p.name, p.code_prefix,
      (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.archived = 0 AND t.deleted_at IS NULL AND t.assignee_id = ?${visField.sql}) AS total,
      (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.archived = 0 AND t.deleted_at IS NULL AND t.assignee_id = ? AND status_is_active(t.status)=1${visField.sql}) AS open
    FROM projects p WHERE 1=1${visP.sql} ORDER BY open DESC, p.name LIMIT 100`).all(me, ...visField.params, me, ...visField.params, ...visP.params) as { id: string; name: string; code_prefix: string; total: number; open: number }[];

  const data: HomeData = {
    generatedAt: now.toISOString(),
    today,
    layout: layoutInfo,
    summary: {
      mine: mine.length + personalOpen.length,
      overdue: mine.filter((t) => overdue(t.due_date)).length + personalOpen.filter((t) => overdue(t.due_date)).length,
      dueSoon: mine.filter((t) => dueSoon(t.due_date)).length + personalOpen.filter((t) => dueSoon(t.due_date)).length,
      doneToday, unread,
      completionRate: totals.total ? Math.round(((totals.done ?? 0) / totals.total) * 100) : 0,
    },
    attention,
    schedule,
    recentNotes: recentNotesFor(req.authUser!, 5),
    notices,
    recent,
    projectLoad: projectLoad.map((p) => ({
      id: p.id, name: p.name, codePrefix: p.code_prefix, open: p.open, total: p.total,
    })),
  };
  res.json(ok(data));
});

// 读取当前用户的有效工作台布局（全局默认 + 个人覆盖）
home.get('/home/layout', (req, res) => {
  res.json(ok(resolveHomeLayout(req.authUser!.id)));
});

// 保存当前用户的工作台布局；user_id 始终取登录态，避免越权修改他人偏好
home.patch('/home/layout', (req, res) => {
  const err = validateHomeLayout(req.body);
  if (err) return res.status(400).json(fail(err, 400));
  const current = resolveHomeLayout(req.authUser!.id).layout;
  const next = normalizeHomeLayout({ ...current, ...(req.body as Record<string, unknown>) });
  db.prepare(`INSERT INTO user_home_preferences (user_id,layout_json,updated_at) VALUES (?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET layout_json=excluded.layout_json, updated_at=excluded.updated_at`)
    .run(req.authUser!.id, JSON.stringify(next), new Date().toISOString());
  res.json(ok({ layout: next, source: 'custom' } as HomeLayoutInfo, '工作台布局已保存'));
});

// 恢复为全局默认布局
home.post('/home/layout/reset', (req, res) => {
  db.prepare('DELETE FROM user_home_preferences WHERE user_id=?').run(req.authUser!.id);
  res.json(ok(resolveHomeLayout(req.authUser!.id), '已恢复默认布局'));
});

// 读取当前用户的新建任务默认值
home.get('/task-defaults', (req, res) => {
  res.json(ok(resolveTaskCreateDefaults(req.authUser!.id)));
});

// 保存当前用户的新建任务默认值；user_id 始终取登录态
home.patch('/task-defaults', (req, res) => {
  const err = validateTaskCreateDefaultsPatch(req.body);
  if (err) return res.status(400).json(fail(err, 400));
  const next = saveTaskCreateDefaults(req.authUser!.id, req.body as Record<string, unknown>);
  res.json(ok(next, '新建任务默认值已保存'));
});

/** 「我的日历」聚合：当前用户跨可见项目的任务 + 个人空间任务，按截止日期范围过滤 */
export function queryMyCalendar(user: AuthUser, from: string, to: string): HomeTask[] {
  const visP = visibleProjectWhere(user, 'p');
  const visField = visibleTaskWhere(user, 't');
  const rows = db.prepare(`SELECT t.id, t.code, t.title, t.status, t.due_date, t.project_id, p.name AS project_name, t.assignee_id
    FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.archived = 0 AND t.deleted_at IS NULL AND t.assignee_id = ? AND t.due_date IS NOT NULL AND t.due_date BETWEEN ? AND ?${visP.sql}${visField.sql}
    ORDER BY t.due_date, t.code`).all(user.id, from, to, ...visP.params, ...visField.params) as {
      id: string; code: string; title: string; status: string; due_date: string;
      project_id: string; project_name: string; assignee_id: string | null;
    }[];
  const personal = db.prepare(`SELECT id, title, status, due_date FROM personal_tasks
    WHERE user_id=? AND due_date IS NOT NULL AND due_date BETWEEN ? AND ? ORDER BY due_date, created_at`)
    .all(user.id, from, to) as { id: string; title: string; status: string; due_date: string }[];
  return [
    ...rows.map((r) => ({
      id: r.id, code: r.code, title: r.title, status: r.status as TaskStatus, dueDate: r.due_date,
      projectId: r.project_id, projectName: r.project_name, source: 'project' as const, assigneeId: r.assignee_id,
    })),
    ...personal.map((r) => ({
      id: r.id, code: '个人', title: r.title, status: r.status as TaskStatus, dueDate: r.due_date,
      projectId: '', projectName: '个人空间', source: 'personal' as const,
    })),
  ];
}

/** 业务时区自然日的月偏移（按日历月裁剪到月末），用于日历默认窗口 */
function shiftMonths(day: string, delta: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + delta, 1));
  const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(d, last));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

home.get('/calendar/my', (req, res) => {
  const q = req.query as { from?: string; to?: string };
  // 默认只取业务时区今天前后各 6 个月，避免 0000~9999 的全表扫描
  const today = businessToday();
  const from = q.from && validDate(q.from) ? q.from : shiftMonths(today, -6);
  const to = q.to && validDate(q.to) ? q.to : shiftMonths(today, 6);
  res.json(ok({ today, items: queryMyCalendar(req.authUser!, from, to) }));
});
