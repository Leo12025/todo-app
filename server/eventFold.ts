import { db } from './db.js';
import { businessToday } from './env.js';
import type { FoldedEvent } from '@shared/types';

const STATUS_LABEL: Record<string, string> = { TODO: '待开始', IN_PROGRESS: '进行中', DONE: '已完成', ON_HOLD: '暂缓', ABANDONED: '已放弃' };
const FOLDABLE = new Set(['TASK_CREATED', 'STATUS_CHANGED', 'ASSIGNEE_CHANGED']);

export type UserNameMap = Map<string, string> | Record<string, string>;

function lookupName(map: UserNameMap | undefined, id: string): string | undefined {
  if (!map) return undefined;
  return map instanceof Map ? map.get(id) : map[id];
}

/** 批量预取用户名映射，避免逐活动查库 */
export function userNameMap(ids: Iterable<string | null | undefined>): Map<string, string> {
  const list = [...new Set([...ids].filter((id): id is string => !!id))];
  const map = new Map<string, string>();
  for (let i = 0; i < list.length; i += 50) {
    const chunk = list.slice(i, i + 50);
    const rows = db.prepare(`SELECT id, name FROM users WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as { id: string; name: string }[];
    for (const r of rows) map.set(r.id, r.name);
  }
  return map;
}

export function userName(id: string | null | undefined): string;
export function userName(id: string | null | undefined, userNames: UserNameMap | undefined): string;
export function userName(id: string | null | undefined, userNames?: UserNameMap): string {
  if (!id) return '—';
  const hit = lookupName(userNames, id);
  if (hit !== undefined) return hit;
  return (db.prepare('SELECT name FROM users WHERE id=?').get(id) as { name: string } | undefined)?.name ?? id;
}

/** 活动描述：报告折叠与记录单共用，避免口径分叉 */
export function describeAction(type: string, payload: Record<string, unknown>, userNames?: UserNameMap): string {
  switch (type) {
    case 'TASK_CREATED': return `创建任务 ${String(payload.code ?? '')}：${String(payload.title ?? '')}`;
    case 'STATUS_CHANGED': return `状态由 ${STATUS_LABEL[String(payload.from)] ?? String(payload.from)} 改为 ${STATUS_LABEL[String(payload.to)] ?? String(payload.to)}`;
    case 'ASSIGNEE_CHANGED': return `负责人由 ${userName(String(payload.from ?? '') || null, userNames)} 改为 ${userName(String(payload.to ?? '') || null, userNames)}`;
    case 'DUE_DATE_CHANGED': return `调整截止日期 ${String(payload.from ?? '—')} → ${String(payload.to ?? '—')}`;
    case 'COMMENT_ADDED': return `留言：${String(payload.content ?? '')}`;
    case 'ATTACHMENT_ADDED': return `上传附件 ${String(payload.fileName ?? '')}`;
    case 'PROJECT_CLOSED': return '项目结项并生成事件折叠记录单';
    case 'PROJECT_REOPENED': return '项目重新开放';
    case 'PRIORITY_CHANGED': return `调整优先级为 ${String(payload.to ?? '')}`;
    case 'DEPENDENCY_CHANGED': return '调整前置依赖';
    case 'BATCH_CHANGED': return '批量修改任务';
    case 'CONFIG_CHANGED': return '更新系统配置';
    default: return type;
  }
}

/**
 * 事件折叠：同一任务 + 同一业务自然日内的连续「创建/状态/负责人」变更合并为一条事件，
 * 其余活动按条保留；记录单与日/周/月报共用此结果。
 */
export function foldActivities(activities: Record<string, unknown>[], userNames?: UserNameMap): FoldedEvent[] {
  // 预取映射优先，未命中时回查库并按 id 缓存，避免同一活动流重复查同一用户
  const names = new Map<string, string>(userNames instanceof Map ? userNames : Object.entries(userNames ?? {}));
  const nameOf = (id: string | null | undefined): string => {
    if (!id) return '—';
    let name = names.get(id);
    if (name === undefined) {
      name = userName(id);
      names.set(id, name);
    }
    return name;
  };
  const taskIds = [...new Set(activities.map((a) => String(a.task_id ?? '')).filter(Boolean))];
  const taskMap = new Map<string, { code: string; title: string }>();
  for (let i = 0; i < taskIds.length; i += 50) {
    const chunk = taskIds.slice(i, i + 50);
    const rows = db.prepare(`SELECT id, code, title FROM tasks WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as { id: string; code: string; title: string }[];
    for (const r of rows) taskMap.set(r.id, r);
  }
  const ordered = [...activities].sort((a, b) =>
    String(a.created_at).localeCompare(String(b.created_at)) || Number(a.rowid ?? 0) - Number(b.rowid ?? 0));
  const out: FoldedEvent[] = [];
  let pending: { key: string; event: FoldedEvent } | null = null;

  const flush = () => {
    if (pending) out.push(pending.event);
    pending = null;
  };
  for (const a of ordered) {
    const taskId = String(a.task_id ?? '');
    const type = String(a.type ?? '');
    const payload = JSON.parse((a.payload as string) || '{}') as Record<string, unknown>;
    const day = businessToday(new Date(String(a.created_at)));
    const actor = nameOf(a.actor_id as string);
    const task = taskMap.get(taskId);
    const key = `${taskId}|${day}`;
    const statusTo = type === 'STATUS_CHANGED' ? String(payload.to ?? '') : '';
    const statusFrom = type === 'STATUS_CHANGED' ? String(payload.from ?? '') : '';

    if (FOLDABLE.has(type)) {
      if (pending && pending.key === key) {
        const ev = pending.event;
        ev.count += 1;
        ev.action = `${ev.action} → ${describeAction(type, payload, names)}`;
        if (!ev.actors.includes(actor)) ev.actors.push(actor);
        if (statusTo) ev.to = STATUS_LABEL[statusTo] ?? statusTo;
        else if (type === 'ASSIGNEE_CHANGED') ev.to = String(payload.to ?? ev.to);
        if (statusFrom && ev.from === '新建' && !ev.action.includes('状态由')) ev.from = STATUS_LABEL[statusFrom] ?? statusFrom;
      } else {
        flush();
        pending = {
          key,
          event: {
            taskId, code: task?.code ?? (type === 'PROJECT_CLOSED' || type === 'PROJECT_REOPENED' ? '项目' : '—'),
            title: task?.title ?? '项目级事件', day,
            from: type === 'TASK_CREATED' ? '新建' : (statusFrom ? STATUS_LABEL[statusFrom] ?? statusFrom : '—'),
            to: statusTo ? STATUS_LABEL[statusTo] ?? statusTo : (type === 'ASSIGNEE_CHANGED' ? String(payload.to ?? '') : '已记录'),
            action: describeAction(type, payload, names), actors: [actor], count: 1,
          },
        };
      }
    } else {
      flush();
      out.push({
        taskId, code: task?.code ?? '项目', title: task?.title ?? '项目级事件', day,
        from: '—', to: '已记录', action: describeAction(type, payload, names), actors: [actor], count: 1,
      });
    }
  }
  flush();
  return out;
}
