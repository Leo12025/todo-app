import { Router } from 'express';
import { db } from '../db.js';
import { actor as currentActor } from '../auth.js';
import { getConfig, normalizeHomeLayout, validateHomeLayout } from '../config.js';
import { businessToday } from '../env.js';
import { visibleProjectWhere, visibleTaskProjectWhere } from '../visibility.js';
import { computeUnread, dmInboxPayload, isConversationMember } from '../messageCenter.js';
import { validDate } from '../validation.js';
import { listNotes } from '../notes.js';
import type { AuthUser } from '../auth.js';
import type { ApiResponse, HomeActivity, HomeData, HomeLayoutInfo, HomeNotice, HomeTask, TaskStatus } from '@shared/types';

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
    const parsed = JSON.parse(row.layout_json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { layout: global, source: 'default' };
    return { layout: normalizeHomeLayout({ ...global, ...parsed }), source: 'custom' };
  } catch { return { layout: global, source: 'default' }; }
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

  // 我的未完成任务（跨项目，未归档，仅可见项目）
  const mine = db.prepare(`SELECT t.id, t.code, t.title, t.status, t.due_date, t.project_id, p.name AS project_name
    FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.archived = 0 AND t.assignee_id = ? AND t.status <> 'DONE'${visP.sql}`).all(me, ...visP.params) as {
      id: string; code: string; title: string; status: string; due_date: string | null; project_id: string; project_name: string;
    }[];

  // 个人空间任务：仅当前用户可见，与项目任务一起纳入「需要关注」与概览计数
  const personal = db.prepare(`SELECT id, title, status, due_date, completed_at FROM personal_tasks WHERE user_id=?`)
    .all(me) as { id: string; title: string; status: string; due_date: string | null; completed_at: string | null }[];
  const personalOpen = personal.filter((t) => t.status !== 'DONE');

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
      SUM(CASE WHEN t.status = 'DONE' THEN 1 ELSE 0 END) AS done
    FROM tasks t WHERE t.archived = 0 AND t.assignee_id = ?${visT.sql}`).get(me, ...visT.params) as { total: number; done: number | null };
  const projectDoneToday = (db.prepare(`SELECT COUNT(*) AS n FROM tasks t
    WHERE t.archived = 0 AND t.assignee_id = ? AND t.status = 'DONE' AND substr(t.completed_at, 1, 10) = ?${visT.sql}`)
    .get(me, today, ...visT.params) as { n: number }).n;
  const personalDoneToday = personal.filter((t) => t.status === 'DONE' && t.completed_at?.slice(0, 10) === today).length;
  const doneToday = projectDoneToday + personalDoneToday;

  const noticeRows = db.prepare(`SELECT * FROM inbox WHERE user_id = ? AND is_read = 0
    ORDER BY created_at DESC LIMIT ?`).all(me, layout.noticeLimit + 5) as Record<string, unknown>[];
  const notices: HomeNotice[] = noticeRows.flatMap((r) => {
    const conversationId = (r.conversation_id as string) || undefined;
    if (conversationId && !isConversationMember(conversationId, me)) return [];
    const p = JSON.parse(r.payload as string) as Record<string, string>;
    const dm = conversationId ? dmInboxPayload(conversationId) : {};
    const senderName = dm.senderId
      ? (db.prepare('SELECT name FROM users WHERE id=?').get(dm.senderId) as { name: string } | undefined)?.name
      : '';
    return [{
      id: r.id as string, type: r.type as string, taskId: (r.task_id as string) ?? undefined,
      conversationId, senderId: dm.senderId,
      title: p.title ?? p.content ?? (dm.content ? (senderName ? `${senderName}：${dm.content}` : dm.content) : '任务动态'),
      code: p.code, createdAt: r.created_at as string,
    }];
  }).slice(0, layout.noticeLimit);
  // 与顶栏、企微工作台共用同一口径：通知未读 + 会话未读
  const unread = computeUnread(me).total;

  const activityRows = db.prepare(`SELECT a.*, u.name AS actor_name, p.name AS project_name
    FROM activities a LEFT JOIN users u ON u.id = a.actor_id JOIN projects p ON p.id = a.project_id
    WHERE 1=1${visP.sql} ORDER BY a.created_at DESC LIMIT ?`).all(...visP.params, layout.recentLimit) as Record<string, unknown>[];
  const recent: HomeActivity[] = activityRows.map((r) => ({
    id: r.id as string,
    actorName: (r.actor_name as string) ?? '未知用户',
    projectName: (r.project_name as string) ?? '',
    taskId: (r.task_id as string) ?? undefined,
    description: describe(r.type as string, JSON.parse(r.payload as string) as Record<string, unknown>),
    createdAt: r.created_at as string,
  }));

  const projectLoad = db.prepare(`SELECT p.id, p.name, p.code_prefix,
      (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.archived = 0 AND t.assignee_id = ?) AS total,
      (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.archived = 0 AND t.assignee_id = ? AND t.status <> 'DONE') AS open
    FROM projects p WHERE 1=1${visP.sql} ORDER BY open DESC, p.name`).all(me, me, ...visP.params) as { id: string; name: string; code_prefix: string; total: number; open: number }[];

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
    recentNotes: listNotes(req.authUser!, {}).slice(0, 5),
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

/** 「我的日历」聚合：当前用户跨可见项目的任务 + 个人空间任务，按截止日期范围过滤 */
export function queryMyCalendar(user: AuthUser, from: string, to: string): HomeTask[] {
  const visP = visibleProjectWhere(user, 'p');
  const rows = db.prepare(`SELECT t.id, t.code, t.title, t.status, t.due_date, t.project_id, p.name AS project_name, t.assignee_id
    FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.archived = 0 AND t.assignee_id = ? AND t.due_date IS NOT NULL AND t.due_date BETWEEN ? AND ?${visP.sql}
    ORDER BY t.due_date, t.code`).all(user.id, from, to, ...visP.params) as {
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

home.get('/calendar/my', (req, res) => {
  const q = req.query as { from?: string; to?: string };
  const from = q.from && validDate(q.from) ? q.from : '0000-01-01';
  const to = q.to && validDate(q.to) ? q.to : '9999-12-31';
  res.json(ok({ today: businessToday(), items: queryMyCalendar(req.authUser!, from, to) }));
});
