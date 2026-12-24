import crypto from 'node:crypto';
import { db } from './db.js';
import { getConfig } from './config.js';
import { PUBLIC_BASE_URL } from './env.js';
import { canViewProject, canWriteProjectTasks, projectRow } from './visibility.js';
import { depsOf, unfinishedDeps } from './taskRules.js';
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

export function buildTaskConfirmCard(config: AppConfig, task: Record<string, unknown>, wecomUserId: string): Record<string, unknown> {
  const taskId = String(task.id);
  const detailUrl = `${PUBLIC_BASE_URL}/?task=${encodeURIComponent(taskId)}`;
  const due = task.due_date ? `截止 ${String(task.due_date).slice(0, 10)}` : '未设截止日期';
  return {
    card_type: 'button_interaction',
    source: { desc: config.brand.name, desc_color: 0 },
    main_title: {
      title: clip(`${String(task.code ?? '任务')} ${String(task.title ?? '')}`, 26),
      desc: clip(due, 44),
    },
    sub_title_text: clip(`点「标记完成」即可在序点中把该任务置为已完成`, 112),
    button_list: [
      { text: '标记完成', style: 1, key: makeCardEventKey(config, wecomUserId, taskId) },
      { text: '查看详情', style: 2, type: 1, url: detailUrl },
    ],
    task_id: crypto.randomBytes(8).toString('hex'),
    card_action: { type: 1, url: detailUrl },
  };
}

/** 向任务负责人推送「标记完成」互动卡片 */
export async function sendTaskConfirmCard(taskId: string, actor: AuthUser, config: AppConfig = getConfig()) {
  const n = config.notification;
  if (!n.wecomEnabled || !n.wecomCorpId || !n.wecomAgentId || !n.wecomSecret || n.wecomSecret === '******') {
    return { ok: false, message: '企微应用未配置' };
  }
  if (n.wecomCardEnabled === false) return { ok: false, message: '企微卡片回调已关闭' };
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as Record<string, unknown> | undefined;
  if (!task) return { ok: false, message: '任务不存在' };
  const project = projectRow(task.project_id as string);
  if (!project || !canViewProject(actor, project) || !canWriteProjectTasks(actor, project)) {
    return { ok: false, message: '无权操作该任务' };
  }
  if (task.status === 'DONE') return { ok: false, message: '任务已完成，无需再次确认' };
  const assigneeId = task.assignee_id as string | null;
  const assignee = assigneeId
    ? db.prepare('SELECT wecom_user_id FROM users WHERE id=?').get(assigneeId) as { wecom_user_id: string | null } | undefined
    : undefined;
  const wecomUserId = assignee?.wecom_user_id;
  if (!wecomUserId) return { ok: false, message: '任务负责人未绑定企微，无法推送卡片' };

  const card = buildTaskConfirmCard(config, task, wecomUserId);
  const text = `${task.code ?? ''} ${task.title ?? ''}`;
  const result = await sendWeComAppMessage(config, wecomUserId, text, {
    msgType: 'template_card', title: `待确认：${String(task.title ?? '')}`, card,
  });
  logOutbound(wecomUserId, result.ok ? 'SUCCESS' : 'FAILED', result.ok ? undefined : result.errmsg);
  return result.ok
    ? { ok: true, toUser: wecomUserId, taskId }
    : { ok: false, message: result.errmsg || `企微推送失败（errcode ${result.errcode ?? '未知'}）` };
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
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as Record<string, unknown> | undefined;
  if (!task || task.archived) return { ok: false, error: '任务不存在或已归档', taskId };
  const project = projectRow(task.project_id as string);
  const actor: AuthUser = { id: user.id, name: user.name, role: user.role, wecomUserId: user.wecom_user_id };
  if (!project || !canViewProject(actor, project) || !canWriteProjectTasks(actor, project)) {
    return { ok: false, error: '无权操作该任务或项目已结项', taskId };
  }

  const alreadyDone = task.status === 'DONE';
  if (!alreadyDone) {
    const blockers = unfinishedDeps(depsOf(taskId));
    if (blockers) return { ok: false, error: `有 ${blockers} 条前置任务未完成`, taskId };
    const ts = now();
    db.transaction(() => {
      db.prepare(`UPDATE tasks SET status='DONE', completed_at=COALESCE(completed_at, ?), updated_at=? WHERE id=?`)
        .run(ts, ts, taskId);
      db.prepare(`INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)`)
        .run(uid(), taskId, task.project_id as string, user.id, 'STATUS_CHANGED',
          JSON.stringify({ from: task.status, to: 'DONE', actorName: user.name, via: 'wecom_card' }), ts);
      if (task.assignee_id) {
        db.prepare(`INSERT INTO inbox (id,user_id,type,task_id,payload,created_at) VALUES (?,?,?,?,?,?)`)
          .run(uid(), task.assignee_id as string, 'STATUS_CHANGED', taskId,
            JSON.stringify({ title: task.title, to: 'DONE', via: 'wecom_card' }), ts);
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
