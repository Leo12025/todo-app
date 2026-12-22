import { Router } from 'express';
import { db } from '../db.js';
import { actor as currentActor } from '../auth.js';
import { visibleProjectWhere, visibleTaskProjectWhere } from '../visibility.js';
import type { ApiResponse, HomeActivity, HomeData, HomeNotice, HomeTask, TaskStatus } from '@shared/types';

export const home = Router();
const ok = <T>(data: T): ApiResponse<T> => ({ code: 0, data, message: 'ok' });

// 用本地日历日，避免 SQLite date('now') 的 UTC 偏差
const localDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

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

// 工作台首页聚合：一次请求拿到「与我相关 + 跨项目 + 今天」的全部信息
home.get('/home', (req, res) => {
  const me = currentActor(req);
  const now = new Date();
  const today = localDay(now);
  const in3days = localDay(new Date(now.getTime() + 3 * 86400000));

  const visP = visibleProjectWhere(req.authUser!, 'p');
  const visT = visibleTaskProjectWhere(req.authUser!, 't');

  // 我的未完成任务（跨项目，未归档，仅可见项目）
  const mine = db.prepare(`SELECT t.id, t.code, t.title, t.status, t.due_date, t.project_id, p.name AS project_name
    FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.archived = 0 AND t.assignee_id = ? AND t.status <> 'DONE'${visP.sql}`).all(me, ...visP.params) as {
      id: string; code: string; title: string; status: string; due_date: string | null; project_id: string; project_name: string;
    }[];

  const toTask = (r: typeof mine[number]): HomeTask => ({
    id: r.id, code: r.code, title: r.title, status: r.status as TaskStatus,
    dueDate: r.due_date, projectId: r.project_id, projectName: r.project_name,
  });
  const overdue = (d: string | null) => !!d && d < today;
  const dueSoon = (d: string | null) => !!d && d >= today && d <= in3days;
  const rank = (t: HomeTask) => overdue(t.dueDate) ? 0 : dueSoon(t.dueDate) ? 1 : t.status === 'IN_PROGRESS' ? 2 : 3;
  const attention = mine.map(toTask).sort((a, b) =>
    rank(a) - rank(b) || (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || a.code.localeCompare(b.code)
  ).slice(0, 8);

  const totals = db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN t.status = 'DONE' THEN 1 ELSE 0 END) AS done
    FROM tasks t WHERE t.archived = 0 AND t.assignee_id = ?${visT.sql}`).get(me, ...visT.params) as { total: number; done: number | null };
  const doneToday = (db.prepare(`SELECT COUNT(*) AS n FROM tasks t
    WHERE t.archived = 0 AND t.assignee_id = ? AND t.status = 'DONE' AND substr(t.completed_at, 1, 10) = ?${visT.sql}`)
    .get(me, today, ...visT.params) as { n: number }).n;

  const noticeRows = db.prepare(`SELECT * FROM inbox WHERE user_id = ? AND is_read = 0
    ORDER BY created_at DESC LIMIT 5`).all(me) as Record<string, unknown>[];
  const notices: HomeNotice[] = noticeRows.map((r) => {
    const p = JSON.parse(r.payload as string) as Record<string, string>;
    return {
      id: r.id as string, type: r.type as string, taskId: (r.task_id as string) ?? undefined,
      title: p.title ?? p.content ?? '任务动态', code: p.code, createdAt: r.created_at as string,
    };
  });
  const unread = (db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE user_id = ? AND is_read = 0').get(me) as { n: number }).n;

  const activityRows = db.prepare(`SELECT a.*, u.name AS actor_name, p.name AS project_name
    FROM activities a LEFT JOIN users u ON u.id = a.actor_id JOIN projects p ON p.id = a.project_id
    WHERE 1=1${visP.sql} ORDER BY a.created_at DESC LIMIT 6`).all(...visP.params) as Record<string, unknown>[];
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
    summary: {
      mine: mine.length,
      overdue: mine.filter((t) => overdue(t.due_date)).length,
      dueSoon: mine.filter((t) => dueSoon(t.due_date)).length,
      doneToday, unread,
      completionRate: totals.total ? Math.round(((totals.done ?? 0) / totals.total) * 100) : 0,
    },
    attention,
    notices,
    recent,
    projectLoad: projectLoad.map((p) => ({
      id: p.id, name: p.name, codePrefix: p.code_prefix, open: p.open, total: p.total,
    })),
  };
  res.json(ok(data));
});
