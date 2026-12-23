import { Router } from 'express';
import { db } from '../db.js';
import { actor as currentActor } from '../auth.js';
import { guardProjectView, guardProjectWrite, memberIdsOf, type ProjectRow } from '../visibility.js';
import type { ApiResponse, EventRecordPayload, ProjectRecord } from '@shared/types';

export const recordRoutes = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });
const day = (iso: string | null | undefined) => iso ? iso.slice(0, 10) : '—';
const time = (iso: string) => iso.replace('T', ' ').slice(0, 16);

const STATUS_LABEL: Record<string, string> = { TODO: '待开始', IN_PROGRESS: '进行中', DONE: '已完成' };

function userName(id: string | null | undefined): string {
  if (!id) return '—';
  return (db.prepare('SELECT name FROM users WHERE id=?').get(id) as { name: string } | undefined)?.name ?? id;
}

function describeAction(type: string, payload: Record<string, unknown>): string {
  switch (type) {
    case 'TASK_CREATED': return `创建任务 ${String(payload.code ?? '')}：${String(payload.title ?? '')}`;
    case 'STATUS_CHANGED': return `状态由 ${STATUS_LABEL[String(payload.from)] ?? String(payload.from)} 改为 ${STATUS_LABEL[String(payload.to)] ?? String(payload.to)}`;
    case 'ASSIGNEE_CHANGED': return `负责人由 ${userName(String(payload.from ?? '') || null)} 改为 ${userName(String(payload.to ?? '') || null)}`;
    case 'DUE_DATE_CHANGED': return `调整截止日期 ${String(payload.from ?? '—')} → ${String(payload.to ?? '—')}`;
    case 'COMMENT_ADDED': return `留言：${String(payload.content ?? '')}`;
    case 'ATTACHMENT_ADDED': return `上传附件 ${String(payload.fileName ?? '')}`;
    case 'PROJECT_CLOSED': return '项目结项并生成事件折叠记录单';
    default: return type;
  }
}

interface CloseBody {
  category?: string; location?: string; level?: string; source?: string; reporter?: string;
  closureStatus?: string; responseDuration?: string; closureDuration?: string; handlerSign?: string;
  archivist?: string; archiveDate?: string; confidentiality?: string; retention?: string;
  summary?: string; conclusion?: string; lessons?: string;
  seal?: { sealedBy?: string; sealedDate?: string; openedBy?: string; openedDate?: string };
}

function buildPayload(project: ProjectRow, version: number, meta: CloseBody, generatedBy: string): EventRecordPayload {
  const pid = project.id;
  const tasks = db.prepare('SELECT * FROM tasks WHERE project_id=? AND archived=0 ORDER BY created_at, sort_order').all(pid) as Record<string, unknown>[];
  const activities = db.prepare('SELECT * FROM activities WHERE project_id=? ORDER BY created_at, rowid').all(pid) as Record<string, unknown>[];
  const attachments = db.prepare(`SELECT a.* FROM attachments a JOIN tasks t ON t.id=a.task_id WHERE t.project_id=? ORDER BY a.created_at`).all(pid) as Record<string, unknown>[];
  const comments = db.prepare(`SELECT c.* FROM comments c JOIN tasks t ON t.id=c.task_id WHERE t.project_id=? ORDER BY c.created_at, c.rowid`).all(pid) as Record<string, unknown>[];

  const total = tasks.length;
  const done = tasks.filter((t) => t.status === 'DONE').length;
  const openTasks = tasks.filter((t) => t.status !== 'DONE');
  const today = day(now());
  const dueDate = (t: Record<string, unknown>) => String(t.due_date ?? '—');
  const overdue = openTasks.filter((t) => t.due_date && String(t.due_date) < today);

  // 正面① 事件处理过程：取前 5 条关键活动；全部活动进入背面时间轴
  const process = activities.slice(0, 5).map((a) => ({
    time: time(a.created_at as string),
    action: describeAction(a.type as string, JSON.parse((a.payload as string) || '{}')),
    executor: userName(a.actor_id as string),
    result: a.type === 'STATUS_CHANGED' ? '状态已更新' : '已记录',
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
      const p = JSON.parse((a.payload as string) || '{}') as Record<string, unknown>;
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
      text: `${userName(a.actor_id as string)}：${describeAction(a.type as string, JSON.parse((a.payload as string) || '{}'))}`,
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
    payload: JSON.parse(r.payload_json as string) as EventRecordPayload,
    generatedBy: r.generated_by as string, generatedAt: r.generated_at as string,
  };
}

// ---------- 记录单查询 ----------
recordRoutes.get('/projects/:id/records', (req, res) => {
  if (!guardProjectView(req, res, req.params.id)) return;
  const rows = db.prepare('SELECT * FROM project_records WHERE project_id=? ORDER BY version DESC').all(req.params.id) as Record<string, unknown>[];
  res.json(ok(rows.map(mapRecord)));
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
    const payload = buildPayload(project, version, meta, actorId);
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
