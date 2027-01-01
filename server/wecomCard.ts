import crypto from 'node:crypto';
import { db } from './db.js';
import { getConfig } from './config.js';
import { PUBLIC_BASE_URL, businessToday } from './env.js';
import { canViewProject, canViewTask, canWriteProjectTasks, projectRow, visibleTaskWhere } from './visibility.js';
import { writeInboxReminder } from './messageCenter.js';
import { depsOf, unfinishedDeps } from './taskRules.js';
import { doneStatusKeys, isActiveStatus, isDoneStatus } from '@shared/status';
import { actualDurationMinutes, formatDurationMinutes, isValidIsoTimestamp, plannedDurationMinutes } from '@shared/taskTime';
import { chinaDateTimeLabel } from '@shared/timezone';
import { sendWeComAppMessage, updateTemplateCard } from './wecomApi.js';
import { syncWorkbenchForUser } from './wecomWorkbench.js';
import type { AuthUser } from './auth.js';
import type { AppConfig } from '@shared/types';

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function cardSecret(config: AppConfig): string {
  const n = config.notification;
  return crypto.createHash('sha256')
    .update(`${n.wecomSecret}|${n.wecomCallbackToken ?? ''}|${n.wecomCorpId}`)
    .digest('hex');
}

/** 按钮 key 绑定企微成员与任务，防止卡片转发或伪造回调 */
export function makeCardEventKey(config: AppConfig, wecomUserId: string, taskId: string): string {
  const sig = crypto.createHmac('sha256', cardSecret(config))
    .update(`${wecomUserId}:${taskId}`).digest('hex').slice(0, 16);
  return `done:${taskId}:${sig}`;
}

export function parseCardEventKey(config: AppConfig, wecomUserId: string, key: string): { taskId: string } | null {
  const m = /^done:([A-Za-z0-9_-]+):([0-9a-f]{16})$/.exec(key ?? '');
  if (!m || !wecomUserId) return null;
  const expected = makeCardEventKey(config, wecomUserId, m[1]).split(':')[2];
  const a = Buffer.from(m[2], 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { taskId: m[1] };
}

function logCard(targetId: string, status: string, error?: string) {
  try {
    db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
      VALUES (?,?,?,?,?,?,0,?)`).run(uid(), 'CARD', targetId, 'INBOUND', status, error ?? null, now());
  } catch (e) { console.error('[wecom-card] log failed:', e); }
}

function logOutbound(targetId: string, status: string, error?: string) {
  try {
    db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
      VALUES (?,?,?,?,?,?,0,?)`).run(uid(), 'CARD', targetId, 'OUTBOUND', status, error ?? null, now());
  } catch (e) { console.error('[wecom-card] log failed:', e); }
}

/** 任务若关联了未来日程，确认卡片附一条日程提示与直达按钮 */
function linkedCalendarOf(taskId: string) {
  return db.prepare(`SELECT e.title, e.date, e.start_minute FROM calendar_event_links l
    JOIN calendar_events e ON e.id=l.event_id
    WHERE l.kind='task' AND l.ref_id=? AND e.date>=?
    ORDER BY e.date, e.start_minute LIMIT 1`).get(taskId, businessToday()) as
    { title: string; date: string; start_minute: number } | undefined;
}

/** 卡片时间行：未完成展示计划时段与预计用时，已完成展示实际区间与耗时 */
function timeLabelOf(task: Record<string, unknown>): string {
  const start = isValidIsoTimestamp(task.planned_start_at) ? chinaDateTimeLabel(task.planned_start_at as string) : '';
  const end = isValidIsoTimestamp(task.planned_end_at) ? chinaDateTimeLabel(task.planned_end_at as string) : '';
  const actualStart = isValidIsoTimestamp(task.actual_start_at) ? chinaDateTimeLabel(task.actual_start_at as string) : '';
  const completed = isValidIsoTimestamp(task.completed_at) ? chinaDateTimeLabel(task.completed_at as string) : '';
  const range = (from: string, to: string) => `${from.slice(5)}–${to.slice(0, 10) === from.slice(0, 10) ? to.slice(11) : to.slice(5)}`;
  if (actualStart && completed) {
    const dur = actualDurationMinutes(task.actual_start_at as string, task.completed_at as string);
    return `实际 ${range(actualStart, completed)}${dur !== null ? ` · 耗时 ${formatDurationMinutes(dur)}` : ''}`;
  }
  if (start) {
    const estimate = plannedDurationMinutes(task.planned_start_at as string, task.planned_end_at as string);
    return `计划 ${end ? range(start, end) : `${start.slice(5)} 开始`}${estimate !== null ? `（预计 ${formatDurationMinutes(estimate)}）` : ''}`;
  }
  return '';
}

export function buildTaskConfirmCard(config: AppConfig, task: Record<string, unknown>, wecomUserId: string): Record<string, unknown> {
  const taskId = String(task.id);
  const detailUrl = `${PUBLIC_BASE_URL}/?task=${encodeURIComponent(taskId)}`;
  const dueDate = task.due_date ? String(task.due_date).slice(0, 10) : '';
  const overdue = !!dueDate && dueDate < businessToday();
  const projectName = (db.prepare('SELECT name FROM projects WHERE id=?').get(task.project_id as string) as { name: string } | undefined)?.name;
  const due = dueDate ? `截止 ${dueDate}${overdue ? '（已逾期）' : ''}` : '未设截止日期';
  const timeLine = timeLabelOf(task);
  const linked = linkedCalendarOf(taskId);
  const clock = linked ? `${String(Math.floor(linked.start_minute / 60)).padStart(2, '0')}:${String(linked.start_minute % 60).padStart(2, '0')}` : '';
  const sub = [projectName ? `项目：${projectName}` : '', due, timeLine,
    linked ? `关联日程：${linked.date} ${clock} ${linked.title}` : '',
    '点「标记完成」即可在序点中把该任务置为已完成']
    .filter(Boolean).join(' · ');
  return {
    card_type: 'button_interaction',
    source: { desc: config.brand.name, desc_color: 0 },
    main_title: {
      title: clip(`${String(task.code ?? '任务')} ${String(task.title ?? '')}`, 26),
      desc: clip(due, 44),
    },
    sub_title_text: clip(sub, 112),
    button_list: [
      { text: '标记完成', style: 1, key: makeCardEventKey(config, wecomUserId, taskId) },
      { text: '查看详情', style: 2, type: 1, url: detailUrl },
      ...(linked ? [{ text: '查看日程', style: 2, type: 1, url: `${PUBLIC_BASE_URL}/calendar?view=calendar&date=${linked.date}` }] : []),
    ],
    task_id: crypto.randomBytes(8).toString('hex'),
    card_action: { type: 1, url: detailUrl },
  };
}

function weComAppReady(config: AppConfig): boolean {
  const n = config.notification;
  return !!(n.wecomEnabled && n.wecomCorpId && n.wecomAgentId && n.wecomSecret && n.wecomSecret !== '******');
}

async function deliverTaskCard(config: AppConfig, task: Record<string, unknown>, wecomUserId: string, logId: string) {
  const card = buildTaskConfirmCard(config, task, wecomUserId);
  const text = `${task.code ?? ''} ${task.title ?? ''}`;
  const result = await sendWeComAppMessage(config, wecomUserId, text, {
    msgType: 'template_card', title: `待确认：${String(task.title ?? '')}`, card,
  });
  logOutbound(logId, result.ok ? 'SUCCESS' : 'FAILED', result.ok ? undefined : result.errmsg);
  return result.ok
    ? { ok: true, toUser: wecomUserId, taskId: String(task.id) }
    : { ok: false, message: result.errmsg || `企微推送失败（errcode ${result.errcode ?? '未知'}）` };
}

/** 用户手动推送/补发「标记完成」互动卡片 */
export async function sendTaskConfirmCard(taskId: string, actor: AuthUser, config: AppConfig = getConfig()) {
  const n = config.notification;
  if (!weComAppReady(config)) return { ok: false, message: '企微应用未配置' };
  if (n.wecomCardEnabled === false) return { ok: false, message: '企微卡片回调已关闭' };
  const vt = visibleTaskWhere(actor, 't');
  const task = db.prepare(`SELECT t.* FROM tasks t WHERE t.id=? AND t.deleted_at IS NULL${vt.sql}`)
    .get(taskId, ...vt.params) as Record<string, unknown> | undefined;
  if (!task) return { ok: false, message: '任务不存在' };
  const project = projectRow(task.project_id as string);
  if (!project || !canViewProject(actor, project) || !canWriteProjectTasks(actor, project) || !canViewTask(actor, task, project)) {
    return { ok: false, message: '无权操作该任务' };
  }
  if (!isActiveStatus(String(task.status), config.task.statuses)) return { ok: false, message: '任务已完成或已暂缓/放弃，无需再次确认' };
  const assigneeId = task.assignee_id as string | null;
  const assignee = assigneeId
    ? db.prepare('SELECT wecom_user_id FROM users WHERE id=?').get(assigneeId) as { wecom_user_id: string | null } | undefined
    : undefined;
  const wecomUserId = assignee?.wecom_user_id;
  if (!wecomUserId) return { ok: false, message: '任务负责人未绑定企微，无法推送卡片' };
  return deliverTaskCard(config, task, wecomUserId, wecomUserId);
}

/** 定时提醒自动推送：系统触发，跳过操作人权限但校验企微配置、任务状态与前置依赖 */
export async function sendAutoTaskCard(task: Record<string, unknown>, wecomUserId: string, config: AppConfig = getConfig()) {
  const n = config.notification;
  if (!weComAppReady(config)) return { ok: false, message: '企微应用未配置' };
  if (n.wecomCardEnabled === false || n.wecomCardAutoPush === false) return { ok: false, message: '企微卡片自动推送未启用' };
  if (!isActiveStatus(String(task.status), config.task.statuses) || task.archived) return { ok: false, message: '任务不可提醒或已归档' };
  const taskId = String(task.id);
  if (unfinishedDeps(depsOf(taskId))) return { ok: false, message: '有前置任务未完成，暂不推送确认卡片' };
  const result = await deliverTaskCard(config, task, wecomUserId, `auto:${taskId}`);
  if (result.ok) {
    try {
      db.prepare(`INSERT INTO wecom_sync_logs (id,target,target_id,direction,status,error,retry_count,created_at)
        VALUES (?,?,?,?,?,?,0,?)`).run(uid(), 'CARD_USER', wecomUserId, 'OUTBOUND', 'SUCCESS', null, now());
    } catch (e) { console.error('[wecom-card] user log failed:', e); }
  }
  return result;
}

export interface TemplateCardEventInput {
  wecomUserId: string;
  eventKey: string;
  responseCode?: string;
  config: AppConfig;
}

/** 处理 template_card_event：验签 → 权限/依赖校验 → 完成任务 → 异步更新卡片与工作台 */
export async function handleTemplateCardEvent(input: TemplateCardEventInput): Promise<{ ok: boolean; error?: string; taskId?: string; alreadyDone?: boolean }> {
  const { wecomUserId, eventKey, responseCode, config } = input;
  if (config.notification.wecomCardEnabled === false) {
    return { ok: false, error: '企微卡片回调未启用' };
  }
  const parsed = parseCardEventKey(config, wecomUserId, eventKey);
  if (!parsed) return { ok: false, error: '卡片按钮签名无效或不属于当前成员' };
  const taskId = parsed.taskId;
  const user = db.prepare('SELECT id, name, role, wecom_user_id FROM users WHERE wecom_user_id=?').get(wecomUserId) as
    | { id: string; name: string; role: 'admin' | 'member'; wecom_user_id: string } | undefined;
  if (!user) return { ok: false, error: '企微成员未绑定内部账号', taskId };
  const actor: AuthUser = { id: user.id, name: user.name, role: user.role, wecomUserId: user.wecom_user_id };
  const vt = visibleTaskWhere(actor, 't');
  const task = db.prepare(`SELECT t.* FROM tasks t WHERE t.id=? AND t.deleted_at IS NULL${vt.sql}`)
    .get(taskId, ...vt.params) as Record<string, unknown> | undefined;
  if (!task || task.archived) return { ok: false, error: '任务不存在或已归档', taskId };
  const project = projectRow(task.project_id as string);
  if (!project || !canViewProject(actor, project) || !canWriteProjectTasks(actor, project) || !canViewTask(actor, task, project)) {
    return { ok: false, error: '无权操作该任务或项目已结项', taskId };
  }

  const alreadyDone = isDoneStatus(String(task.status), config.task.statuses);
  if (!alreadyDone && !isActiveStatus(String(task.status), config.task.statuses)) {
    return { ok: false, error: '任务已暂缓或放弃，请先恢复后再完成', taskId };
  }
  if (!alreadyDone) {
    const blockers = unfinishedDeps(depsOf(taskId), actor);
    if (blockers) return { ok: false, error: `有 ${blockers} 条前置任务未完成`, taskId };
    const ts = now();
    const doneKey = doneStatusKeys(config.task.statuses)[0] ?? 'DONE';
    db.transaction(() => {
      // 卡片直接点完成时未经过「进行中」，实际开始以创建时间兜底，保证耗时可算
      db.prepare(`UPDATE tasks SET status=?, completed_at=COALESCE(completed_at, ?),
        actual_start_at=COALESCE(actual_start_at, created_at), updated_at=? WHERE id=?`)
        .run(doneKey, ts, ts, taskId);
      db.prepare(`INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)`)
        .run(uid(), taskId, task.project_id as string, user.id, 'STATUS_CHANGED',
          JSON.stringify({ from: task.status, to: doneKey, actorName: user.name, via: 'wecom_card' }), ts);
      if (task.assignee_id && task.assignee_id !== user.id) {
        writeInboxReminder(task.assignee_id as string, 'STATUS_CHANGED', taskId,
          { title: task.title, to: doneKey, via: 'wecom_card' });
      }
    })();
    // 回调须 5 秒内响应，更新卡片与工作台数据异步执行且不阻塞主流程
    void syncWorkbenchForUser(user.id, config, true).catch((e) => console.warn('[wecom-card] workbench sync failed:', e));
  }
  if (responseCode) {
    void updateTemplateCard(config, responseCode, wecomUserId, alreadyDone ? '已完成' : '已标记完成')
      .catch((e) => console.warn('[wecom-card] update card failed:', e));
  }
  logCard(taskId, 'SUCCESS', alreadyDone ? '重复点击，任务已完成' : undefined);
  return { ok: true, taskId, alreadyDone };
}
