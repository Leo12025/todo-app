import { Router } from 'express';
import { db } from '../db.js';
import { actor as currentActor } from '../auth.js';
import { guardProjectView, guardProjectWrite, memberIdsOf, visibleTaskProjectWhere, visibleTaskWhere, type ProjectRow } from '../visibility.js';
import { foldActivities, describeAction, userName } from '../eventFold.js';
import { projectNoteSummary } from '../notes.js';
import { writeInboxReminder } from '../messageCenter.js';
import { safeJson } from '../pagination.js';
import { getConfig } from '../config.js';
import { isActiveStatus, isDoneStatus } from '@shared/status';
import { businessToday } from '../env.js';
import { chinaDateOfIso, chinaDateTimeLabel } from '../../shared/timezone.js';
import type { AuthUser } from '../auth.js';
import type { ApiResponse, EventRecordPayload, ProjectRecord } from '@shared/types';

export const recordRoutes = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });
const day = (iso: string | null | undefined) => iso ? chinaDateOfIso(iso) : '—';
const time = (iso: string) => chinaDateTimeLabel(iso);

interface CloseBody {
  category?: string; location?: string; level?: string; source?: string; reporter?: string;
  closureStatus?: string; responseDuration?: string; closureDuration?: string; handlerSign?: string;
  archivist?: string; archiveDate?: string; confidentiality?: string; retention?: string;
  summary?: string; conclusion?: string; lessons?: string;
  seal?: { sealedBy?: string; sealedDate?: string; openedBy?: string; openedDate?: string };
}

export function buildPayload(project: ProjectRow, version: number, meta: CloseBody, generatedBy: string, actor?: AuthUser): EventRecordPayload {
  const pid = project.id;
  // 有调用者身份时按项目与字段级权限过滤，避免记录单/预览泄露敏感任务
  const vp = actor ? visibleTaskProjectWhere(actor, 't') : { sql: '', params: [] as string[] };
  const vt = actor ? visibleTaskWhere(actor, 't') : { sql: '', params: [] as string[] };
  const taskFilter = `${vp.sql}${vt.sql}`;
  const taskParams = [...vp.params, ...vt.params];
  const tasks = db.prepare(`SELECT t.* FROM tasks t WHERE t.project_id=? AND t.deleted_at IS NULL AND t.archived=0${taskFilter} ORDER BY t.created_at, t.sort_order LIMIT 2000`)
    .all(pid, ...taskParams) as Record<string, unknown>[];
  const activities = db.prepare(`SELECT a.* FROM activities a WHERE a.project_id=?
    AND (a.task_id IS NULL OR a.task_id='' OR EXISTS (SELECT 1 FROM tasks t WHERE t.id=a.task_id${taskFilter}))
    ORDER BY a.created_at, a.rowid LIMIT 2000`).all(pid, ...taskParams) as Record<string, unknown>[];
  const attachments = db.prepare(`SELECT a.* FROM attachments a JOIN tasks t ON t.id=a.task_id
    WHERE t.project_id=? AND t.deleted_at IS NULL${taskFilter} ORDER BY a.created_at LIMIT 1000`)
    .all(pid, ...taskParams) as Record<string, unknown>[];
  const comments = db.prepare(`SELECT c.* FROM comments c JOIN tasks t ON t.id=c.task_id
    WHERE t.project_id=? AND t.deleted_at IS NULL${taskFilter} ORDER BY c.created_at, c.rowid LIMIT 1000`)
    .all(pid, ...taskParams) as Record<string, unknown>[];

  const statuses = getConfig().task.statuses;
  const total = tasks.filter((t) => isActiveStatus(String(t.status), statuses) || isDoneStatus(String(t.status), statuses)).length;
  const done = tasks.filter((t) => isDoneStatus(String(t.status), statuses)).length;
  const openTasks = tasks.filter((t) => isActiveStatus(String(t.status), statuses));
  const today = businessToday();
  const dueDate = (t: Record<string, unknown>) => String(t.due_date ?? '—');
  const overdue = openTasks.filter((t) => t.due_date && String(t.due_date) < today);

  // 正面① 事件处理过程：折叠后的关键事件取前 5 条；全部活动进入背面时间轴
  const folded = foldActivities(activities);
  const process = folded.slice(0, 5).map((e) => ({
    time: e.day,
    action: e.action,
    executor: e.actors.join('、'),
    result: e.to,
  }));
  while (process.length < 5) process.push({ time: '', action: '', executor: '', result: '' });

  // 正面② 备忘
  const evidenceKinds = new Set<string>();
  for (const a of attachments) {
    const mt = String(a.mime_type ?? '');
    if (mt.startsWith('image/')) evidenceKinds.add('照片');
    else if (mt.includes('pdf')) evidenceKinds.add('记录');
    else evidenceKinds.add('其他');
  }
  if (comments.length) evidenceKinds.add('聊天');

  const leftover = openTasks.map((t) => ({
    taskId: String(t.id),
    problem: `${String(t.code)} ${String(t.title)}`,
    owner: userName(t.assignee_id as string | null),
    nextStep: '继续跟进并完成',
    deadline: dueDate(t),
  }));

  // 背1 流转签收：负责人变更与状态变更
  const handovers = activities
    .filter((a) => a.type === 'ASSIGNEE_CHANGED' || a.type === 'STATUS_CHANGED')
    .slice(0, 6)
    .map((a) => {
      const p = safeJson<Record<string, unknown>>(a.payload, {});
      return {
        time: time(a.created_at as string),
        from: a.type === 'ASSIGNEE_CHANGED' ? userName(String(p.from ?? '') || null) : userName(a.actor_id as string),
        to: a.type === 'ASSIGNEE_CHANGED' ? userName(String(p.to ?? '') || null) : String(p.to ?? ''),
        note: describeAction(a.type as string, p),
      };
    });

  const checklist = ['接报', '核实', '处置', '反馈', '归档'];
  const communications = comments.slice(0, 6).map((c) => ({
    time: time(c.created_at as string),
    target: userName(c.author_id as string),
    summary: String(c.content ?? ''),
    conclusion: '已记录',
  }));

  const eventNo = `${project.code_prefix}-${project.next_seq - 1 >= 0 ? project.next_seq - 1 : 0}`;
  const completionRate = total ? Math.round((done / total) * 100) : 0;
  const closureStatus = meta.closureStatus || (openTasks.length ? '待跟进' : '已闭环');

  return {
    projectId: pid,
    version,
    generatedAt: now(),
    generatedBy,
    index: {
      eventNo: `${project.code_prefix} / ${eventNo}`,
      projectName: project.name,
      occurredDate: day(project.created_at),
      category: meta.category || '项目任务',
      location: meta.location || '—',
      level: meta.level || '—',
      source: meta.source || '—',
      reporter: meta.reporter || userName(project.owner_id),
      closureStatus,
      responseDuration: meta.responseDuration || '—',
      closureDuration: meta.closureDuration || '—',
      handlerSign: meta.handlerSign || '',
      archivist: meta.archivist || userName(generatedBy),
      archiveDate: meta.archiveDate || today,
    },
    summary: meta.summary || project.description || `${project.name}：共 ${total} 条任务，完成 ${done} 条，完成率 ${completionRate}%。`,
    conclusion: meta.conclusion || `项目共 ${total} 条任务，已完成 ${done} 条，未完成 ${openTasks.length} 条${overdue.length ? `（其中逾期 ${overdue.length} 条）` : ''}；未完成任务已转入遗留问题跟踪。`,
    process,
    memo: {
      relatedPeople: memberIdsOf(project).map(userName).join('、'),
      relatedSource: meta.source || '—',
      todos: openTasks.map((t) => `${String(t.code)} ${String(t.title)}`),
      risks: overdue.map((t) => `${String(t.code)} 已逾期（截止 ${dueDate(t)}）`),
      evidenceKinds: [...evidenceKinds],
      handoverOut: meta.handlerSign || userName(generatedBy),
      handoverIn: meta.archivist || '',
      noteSummary: actor ? projectNoteSummary(actor, pid) : [],
    },
    handovers,
    attachments: attachments.map((a) => ({
      name: String(a.file_name),
      kind: String(a.mime_type).startsWith('image/') ? '照片' : String(a.mime_type).includes('pdf') ? '工单' : '其他',
      location: String(a.url),
    })),
    checklist,
    confidentiality: meta.confidentiality || '内部',
    retention: meta.retention || '长期',
    timeline: activities.map((a) => ({
      time: time(a.created_at as string),
      text: `${userName(a.actor_id as string)}：${describeAction(a.type as string, safeJson<Record<string, unknown>>(a.payload, {}))}`,
    })),
    leftover,
    communications,
    lessons: meta.lessons || '',
    seal: {
      sealedBy: meta.seal?.sealedBy || '', sealedDate: meta.seal?.sealedDate || '',
      openedBy: meta.seal?.openedBy || '', openedDate: meta.seal?.openedDate || '',
    },
    stats: { total, done, open: openTasks.length, overdue: overdue.length, completionRate },
  };
}

function mapRecord(r: Record<string, unknown>): ProjectRecord {
  return {
    id: r.id as string, projectId: r.project_id as string, version: r.version as number,
    payload: safeJson<EventRecordPayload>(r.payload_json, {} as EventRecordPayload),
    generatedBy: r.generated_by as string, generatedAt: r.generated_at as string,
  };
}

// ---------- 记录单查询 ----------
recordRoutes.get('/projects/:id/records', (req, res) => {
  if (!guardProjectView(req, res, req.params.id)) return;
  const rows = db.prepare('SELECT * FROM project_records WHERE project_id=? ORDER BY version DESC LIMIT 200').all(req.params.id) as Record<string, unknown>[];
  res.json(ok(rows.map(mapRecord)));
});

// 实时预览当前项目事件折叠记录单（不落库、不改项目状态）
recordRoutes.get('/projects/:id/records/preview', (req, res) => {
  const project = guardProjectView(req, res, req.params.id);
  if (!project) return;
  const payload = buildPayload(project, 0, {}, currentActor(req), req.authUser);
  res.json(ok({ projectId: project.id, version: 0, payload, generatedBy: currentActor(req), generatedAt: payload.generatedAt, preview: true }));
});

// 记录单版本对比：关键统计、结论、遗留问题与事件数变化
recordRoutes.get('/projects/:id/records/diff', (req, res) => {
  if (!guardProjectView(req, res, req.params.id)) return;
  const from = Number((req.query as { from?: string }).from);
  const to = Number((req.query as { to?: string }).to);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < 1) {
    return res.status(400).json(fail('请指定有效的对比版本号', 400));
  }
  const get = (v: number) => db.prepare('SELECT * FROM project_records WHERE project_id=? AND version=?')
    .get(req.params.id, v) as Record<string, unknown> | undefined;
  const a = get(from), b = get(to);
  if (!a || !b) return res.status(404).json(fail('记录单版本不存在', 404));
  const pa = mapRecord(a).payload, pb = mapRecord(b).payload;
  const key = (x: { taskId?: string; problem: string }) => x.taskId || x.problem;
  const setA = new Set(pa.leftover.map(key));
  const setB = new Set(pb.leftover.map(key));
  res.json(ok({
    from, to,
    stats: {
      total: pb.stats.total - pa.stats.total, done: pb.stats.done - pa.stats.done,
      open: pb.stats.open - pa.stats.open, overdue: pb.stats.overdue - pa.stats.overdue,
      completionRate: pb.stats.completionRate - pa.stats.completionRate,
    },
    summaryChanged: pa.summary !== pb.summary,
    conclusionChanged: pa.conclusion !== pb.conclusion,
    timelineDelta: pb.timeline.length - pa.timeline.length,
    processDelta: pb.process.length - pa.process.length,
    leftoverAdded: pb.leftover.filter((x) => !setA.has(key(x))).map((x) => x.problem),
    leftoverRemoved: pa.leftover.filter((x) => !setB.has(key(x))).map((x) => x.problem),
  }));
});

recordRoutes.get('/projects/:id/records/:version', (req, res) => {
  if (!guardProjectView(req, res, req.params.id)) return;
  const row = db.prepare('SELECT * FROM project_records WHERE project_id=? AND version=?')
    .get(req.params.id, Number(req.params.version)) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json(fail('记录单版本不存在', 404));
  res.json(ok(mapRecord(row)));
});

// ---------- 项目结项并生成记录单 ----------
recordRoutes.post('/projects/:id/close', (req, res) => {
  const project = guardProjectWrite(req, res, req.params.id);
  if (!project) return;
  if (project.status === 'CLOSED') return res.status(400).json(fail('项目已结项，请勿重复操作'));

  const meta = (req.body ?? {}) as CloseBody;
  const actorId = currentActor(req);
  const created = db.transaction(() => {
    const max = (db.prepare('SELECT MAX(version) AS v FROM project_records WHERE project_id=?')
      .get(project.id) as { v: number | null }).v ?? 0;
    const version = max + 1;
    const payload = buildPayload(project, version, meta, actorId, req.authUser);
    const id = uid(); const ts = now();
    db.prepare(`INSERT INTO project_records (id,project_id,version,payload_json,generated_by,generated_at)
      VALUES (?,?,?,?,?,?)`).run(id, project.id, version, JSON.stringify(payload), actorId, ts);
    db.prepare(`UPDATE projects SET status='CLOSED', closed_at=?, closed_by=?, closure_summary=?, closure_meta=? WHERE id=?`)
      .run(ts, actorId, payload.summary, JSON.stringify(meta), project.id);
    db.prepare('INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(uid(), '', project.id, actorId, 'PROJECT_CLOSED', JSON.stringify({ version, leftover: payload.leftover.length, eventNo: payload.index.eventNo }), ts);
    return { id, projectId: project.id, version, payload, generatedBy: actorId, generatedAt: ts } as ProjectRecord;
  })();
  res.json(ok(created));
});

// ---------- 重新开放项目（保留已生成记录单） ----------
recordRoutes.post('/projects/:id/reopen', (req, res) => {
  const project = db.prepare('SELECT * FROM projects WHERE id=?').get(req.params.id) as ProjectRow | undefined;
  if (!project) return res.status(404).json(fail('项目不存在', 404));
  if (req.authUser?.role !== 'admin' && project.owner_id !== req.authUser?.id) {
    return res.status(403).json(fail('仅管理员或项目负责人可重开项目', 403));
  }
  if (project.status !== 'CLOSED') return res.status(400).json(fail('项目未结项'));
  const actorId = currentActor(req); const ts = now();
  db.transaction(() => {
    db.prepare("UPDATE projects SET status='ACTIVE', closed_at=NULL, closed_by=NULL WHERE id=?").run(project.id);
    db.prepare('INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(uid(), '', project.id, actorId, 'PROJECT_REOPENED', JSON.stringify({}), ts);
  })();
  res.json(ok({ id: project.id, status: 'ACTIVE' }));
});

// 遗留问题一键转为新任务（沿用项目编号序列与任务创建审计）
recordRoutes.post('/projects/:id/leftover/:taskId/convert', (req, res) => {
  const project = guardProjectWrite(req, res, req.params.id);
  if (!project) return;
  const vp = visibleTaskProjectWhere(req.authUser!, 't');
  const vt = visibleTaskWhere(req.authUser!, 't');
  const origin = db.prepare(`SELECT t.* FROM tasks t WHERE t.id=? AND t.project_id=? AND t.deleted_at IS NULL${vp.sql}${vt.sql}`)
    .get(req.params.taskId, req.params.id, ...vp.params, ...vt.params) as Record<string, unknown> | undefined;
  if (!origin) return res.status(404).json(fail('原任务不存在或不属于该项目', 404));
  const actorId = currentActor(req); const ts = now();
  const targetAssignee = (origin.assignee_id as string | null) || actorId;
  const id = `t-${uid()}`;
  const created = db.transaction(() => {
    const { next_seq } = db.prepare('UPDATE projects SET next_seq=next_seq+1 WHERE id=? RETURNING next_seq').get(project.id) as { next_seq: number };
    const code = `${project.code_prefix}-${next_seq}`;
    const maxOrder = (db.prepare('SELECT MAX(sort_order) AS m FROM tasks WHERE project_id=? AND deleted_at IS NULL').get(project.id) as { m: number | null }).m ?? 0;
    db.prepare(`INSERT INTO tasks (id,code,project_id,title,description,status,assignee_id,due_date,sort_order,created_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, code, project.id, `遗留跟进：${String(origin.title)}`,
      `由结项记录单遗留问题「${String(origin.code)} ${String(origin.title)}」转出`,
      'TODO', targetAssignee, origin.due_date ?? null, maxOrder + 1, actorId, ts, ts,
    );
    db.prepare(`INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(uid(), id, project.id, actorId, 'TASK_CREATED', JSON.stringify({ code, title: `遗留跟进：${String(origin.title)}`, fromLeftover: String(origin.id) }), ts);
    if (targetAssignee !== actorId) {
      writeInboxReminder(targetAssignee, 'ASSIGNED', id, { title: `遗留跟进：${String(origin.title)}`, code });
    }
    return db.prepare('SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL').get(id) as Record<string, unknown>;
  })();
  res.json(ok({ id: created.id, code: created.code, title: created.title }, '已转为新任务'));
});
