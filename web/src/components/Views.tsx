import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Project, Subtask, Tag, TagGroup, Task, TaskCreateDefaults, TaskSet, TaskStatus, User, AppConfig, StatusConfig } from '@shared/types';
import { applyDatePhrase, parseDatePhrases, addCalendarDays, dateParts, shiftCalendarMonth, weekdayIndex } from '@shared/datePhrase';
import { makeSubtaskId } from '@shared/subtasks';
import { isDoneStatus } from '@shared/status';
import { formatChinaTime } from '@shared/timezone';
import { DEFAULT_TASK_CREATE_DEFAULTS, resolveDefaultAssignee, resolveDefaultDueDate } from '@shared/taskDefaults';
import { api } from '../api';
import { TagPicker } from './TagPicker';
import { StatusConfirmPanel, needsStatusConfirm } from './StatusSwitcher';
import { divButton, useFocusTrap } from './a11y';
import { VirtualList } from './VirtualList';
import { PlannedTimeFields } from './TaskTimeFields';

/** 触屏与键盘通用替代路径：用可聚焦菜单完成拖拽才能做的「改状态 / 改分组 / 改期」 */
export function MoveMenuDialog({ title, options, onPick, onClose }: {
  title: string; options: { key: string; label: string }[];
  onPick: (key: string) => void; onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(ref, true, onClose);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={ref} className="modal move-menu" role="dialog" aria-modal="true" aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3 id={titleId}>{title}</h3><button type="button" aria-label="关闭" onClick={onClose}>✕</button></div>
        <div className="modal-body">
          <div className="move-menu-options">
            {options.map((o) => <button key={o.key} type="button"
              onClick={() => { onPick(o.key); onClose(); }}>{o.label}</button>)}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 业务时区「今天」（YYYY-MM-DD），用于新建任务默认截止日期与标题日期解析 */
export function useBusinessToday(): string {
  const [today, setToday] = useState('');
  useEffect(() => {
    let alive = true;
    api.get<{ today: string }>('/auth/brand')
      .then((r) => { if (alive && r.today) setToday(r.today); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  return today;
}

/** 标题日期短语识别 chip：点击后写入截止日期并清除标题中对应文字，可撤销 */
export function DatePhraseChips({ title, today, onApply, canUndo, onUndo }: {
  title: string; today: string;
  onApply: (nextTitle: string, dueDate: string) => void;
  canUndo?: boolean; onUndo?: () => void;
}) {
  const phrases = useMemo(() => parseDatePhrases(title, today), [title, today]);
  if (!phrases.length && !canUndo) return null;
  return (
    <div className="recommended-tags">
      <small>标题含日期，点击可设为截止日期并清除对应文字：</small>
      <div className="tag-options">
        {phrases.map((p) => (
          <button key={`${p.start}-${p.end}-${p.date}`} type="button" className="tag-option"
            onClick={() => { const r = applyDatePhrase(title, p); if (r) onApply(r.title, r.dueDate); }}>
            {p.label}
          </button>
        ))}
        {canUndo && <button type="button" className="tag-option add" onClick={onUndo}>撤销日期清除</button>}
      </div>
    </div>
  );
}

export function Avatar({ name, small }: { name?: string; small?: boolean }) {
  return <div className={`avatar${small ? ' sm' : ''}`}>{name?.slice(0, 1) ?? '?'}</div>;
}

// ---------- 看板 ----------
const UNGROUPED_KEY = '__ungrouped__';

export function Kanban({ tasks, config, users, sets, groupBy, onOpen, onMove, onMoveSet }: {
  tasks: Task[]; config: AppConfig | null; users: User[]; sets: TaskSet[];
  groupBy: 'status' | 'taskSet'; onOpen: (id: string) => void;
  onMove: (id: string, status: TaskStatus) => void;
  onMoveSet: (id: string, taskSetId: string | null) => void;
}) {
  const [dragOver, setDragOver] = useState<string | null>(null);
  const [pendingDrop, setPendingDrop] = useState<{ id: string; to: TaskStatus } | null>(null);
  const [moveMenu, setMoveMenu] = useState<{ id: string; title: string } | null>(null);
  const statuses = config?.task.statuses ?? [];
  const name = (id?: string | null) => users.find((u) => u.id === id)?.name ?? '未分配';
  const columns = groupBy === 'status'
    ? statuses.map((s) => ({ key: s.key, label: s.label, color: s.color, list: tasks.filter((t) => t.status === s.key) }))
    : [
      ...sets.map((s) => ({ key: s.id, label: s.name, color: '#2563EB', list: tasks.filter((t) => t.taskSetId === s.id) })),
      {
        key: UNGROUPED_KEY, label: '未分组', color: '#94A3B8',
        list: tasks.filter((t) => !t.taskSetId || !sets.some((s) => s.id === t.taskSetId)),
      },
    ];
  const drop = (key: string, id: string) => {
    if (groupBy === 'status') {
      const target = key as TaskStatus;
      const task = tasks.find((t) => t.id === id);
      if (task && needsStatusConfirm(task.status, target, statuses)) {
        setPendingDrop({ id, to: target });
        return;
      }
      onMove(id, target);
    } else onMoveSet(id, key === UNGROUPED_KEY ? null : key);
  };
  const renderCard = (t: Task) => {
    const st = statuses.find((x) => x.key === t.status);
    return (
      <div key={t.id} className="kanban-card" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', t.id)}
        {...divButton(() => onOpen(t.id), `${t.code} ${t.title}`)}>
        <button type="button" className="kanban-card-menu-btn" aria-label={`移动任务 ${t.code} ${t.title}`}
          title="改状态 / 改分组（触屏与键盘可用）"
          onClick={(e) => { e.stopPropagation(); setMoveMenu({ id: t.id, title: `${t.code} ${t.title}` }); }}>⋯</button>
        <div className="kanban-code">{t.code}{groupBy === 'taskSet' && (
          <span className="kanban-status" title={st?.label ?? t.status}>
            <span className={`status-dot${t.status === 'IN_PROGRESS' ? ' half' : isDoneStatus(t.status, statuses) ? ' check' : ''}`} style={{ borderColor: st?.color }} />
            {st?.label ?? t.status}
          </span>
        )}</div>
        <div className="kanban-title">{t.title}</div>
        <div className="kanban-meta"><Avatar name={name(t.assigneeId)} small /><span>{t.dueDate?.slice(5).replace('-', '/') ?? '—'}</span></div>
      </div>
    );
  };
  return (
    <div className="kanban">
      {columns.map((s) => (
        <div key={s.key} className={`kanban-col${dragOver === s.key ? ' drag-over' : ''}`}
          onDragOver={(e) => { e.preventDefault(); setDragOver(s.key); }}
          onDragLeave={() => setDragOver(null)}
          onDrop={(e) => { e.preventDefault(); const id = e.dataTransfer.getData('text/plain'); if (id) drop(s.key, id); setDragOver(null); }}>
          <div className="kanban-col-head"><span className="status-dot" style={{ borderColor: s.color }} />{s.label}<span className="count">{s.list.length}</span></div>
          {pendingDrop && pendingDrop.to === s.key && (() => {
            const task = tasks.find((t) => t.id === pendingDrop.id);
            if (!task) return null;
            return (
              <div className="kanban-drop-confirm">
                <StatusConfirmPanel from={task.status} to={pendingDrop.to} title={task.title} statuses={statuses}
                  confirmLabel="确认移动"
                  onConfirm={() => { const { id, to } = pendingDrop; setPendingDrop(null); onMove(id, to); }}
                  onCancel={() => setPendingDrop(null)} />
              </div>
            );
          })()}
          <div className="kanban-col-body">
            {s.list.length > 60
              ? <VirtualList items={s.list} itemHeight={96} height="min(60vh, 520px)" getKey={(t) => t.id}
                ariaLabel={`${s.label} 任务列表`} renderItem={(t) => renderCard(t)} />
              : s.list.map(renderCard)}
            {s.list.length === 0 && <div className="kanban-empty">拖到此处</div>}
          </div>
        </div>
      ))}
      {moveMenu && <MoveMenuDialog title={`移动到 · ${moveMenu.title}`}
        options={columns.map((c) => ({ key: c.key, label: c.label }))}
        onPick={(key) => drop(key, moveMenu.id)} onClose={() => setMoveMenu(null)} />}
    </div>
  );
}

// ---------- 日历视图（月 / 周，支持拖拽改期与点击新建） ----------
export type CalendarTask = {
  id: string; code: string; title: string; status: TaskStatus;
  dueDate: string | null; projectId: string; projectName?: string;
  source?: 'project' | 'personal'; assigneeId?: string | null;
};

const WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日'];
const mondayOf = (date: string) => addCalendarDays(date, -weekdayIndex(date));
const monthStart = (date: string) => { const [y, m] = dateParts(date); return `${y}-${String(m).padStart(2, '0')}-01`; };
const daysInMonth = (date: string) => { const [y, m] = dateParts(date); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };

export function CalendarView({ tasks, today, mode, cursor, focusDate, config, onCursorChange, onCreateOnDate, onOpenTask, onMoveDate, showUnscheduled = true }: {
  tasks: CalendarTask[]; today: string; mode: 'month' | 'week'; cursor: string; focusDate?: string;
  config: AppConfig | null;
  onCursorChange: (date: string) => void;
  onCreateOnDate: (date: string) => void;
  onOpenTask: (task: CalendarTask) => void;
  onMoveDate: (task: CalendarTask, date: string | null) => void;
  showUnscheduled?: boolean;
}) {
  const [selectedDay, setSelectedDay] = useState(today || cursor);
  const [unscheduledOpen, setUnscheduledOpen] = useState(false);
  useEffect(() => {
    const weekStart = mondayOf(cursor);
    const weekEnd = addCalendarDays(weekStart, 6);
    setSelectedDay((d) => {
      if (mode === 'month' && d.slice(0, 7) === cursor.slice(0, 7)) return d;
      if (mode === 'week' && d >= weekStart && d <= weekEnd) return d;
      if (focusDate && mode === 'month' && focusDate.slice(0, 7) === cursor.slice(0, 7)) return focusDate;
      if (focusDate && mode === 'week' && focusDate >= weekStart && focusDate <= weekEnd) return focusDate;
      if (today && mode === 'month' && today.slice(0, 7) === cursor.slice(0, 7)) return today;
      if (today && mode === 'week' && today >= weekStart && today <= weekEnd) return today;
      return cursor;
    });
  }, [cursor, focusDate, mode, today]);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const [reschedule, setReschedule] = useState<CalendarTask | null>(null);
  const statuses: StatusConfig[] = config?.task.statuses ?? [];
  const statusOf = (key: string) => statuses.find((s) => s.key === key);
  const byDate = useMemo(() => {
    const map = new Map<string, CalendarTask[]>();
    for (const t of tasks) {
      if (!t.dueDate) continue;
      const list = map.get(t.dueDate) ?? [];
      list.push(t); map.set(t.dueDate, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => Number(isDoneStatus(a.status, statuses)) - Number(isDoneStatus(b.status, statuses)) || a.code.localeCompare(b.code));
    }
    return map;
  }, [tasks]);
  const unscheduled = useMemo(() => tasks.filter((t) => !t.dueDate), [tasks]);
  const days = useMemo(() => {
    if (mode === 'week') {
      const start = mondayOf(cursor);
      return Array.from({ length: 7 }, (_, i) => ({ date: addCalendarDays(start, i), outside: false }));
    }
    const first = monthStart(cursor);
    const offset = weekdayIndex(first);
    const total = Math.ceil((offset + daysInMonth(first)) / 7) * 7;
    const start = addCalendarDays(first, -offset);
    return Array.from({ length: total }, (_, i) => {
      const date = addCalendarDays(start, i);
      return { date, outside: date.slice(0, 7) !== first.slice(0, 7) };
    });
  }, [mode, cursor]);
  const title = mode === 'week'
    ? `${days[0].date.slice(0, 4)} 年 ${days[0].date.slice(5).replace('-', '/')} – ${days[6].date.slice(5).replace('-', '/')}`
    : `${dateParts(cursor)[0]} 年 ${dateParts(cursor)[1]} 月`;

  const findTask = (raw: string): CalendarTask | undefined => {
    try {
      const { id, source } = JSON.parse(raw) as { id: string; source?: string };
      return tasks.find((t) => t.id === id && (t.source ?? 'project') === (source ?? 'project'));
    } catch { return undefined; }
  };
  const dropOn = (e: React.DragEvent, date: string | null) => {
    e.preventDefault(); setDragOver(null);
    const task = findTask(e.dataTransfer.getData('text/plain'));
    if (task && task.dueDate !== date) onMoveDate(task, date);
  };
  const chip = (t: CalendarTask, compact: boolean) => {
    const st = statusOf(t.status);
    const chipA11y = divButton(() => onOpenTask(t), `打开任务 ${t.code} ${t.title}`);
    return (
      <div key={`${t.source ?? 'project'}:${t.id}`}
        className={`cal-chip${isDoneStatus(t.status, statuses) ? ' done' : ''}${t.source === 'personal' ? ' personal' : ''}`}
        draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', JSON.stringify({ id: t.id, source: t.source ?? 'project' }))}
        {...chipA11y} onClick={(e) => { e.stopPropagation(); chipA11y.onClick(e); }} title={`${t.code} ${t.title}`}>
        <span className={`status-dot${t.status === 'IN_PROGRESS' ? ' half' : isDoneStatus(t.status, statuses) ? ' check' : ''}`} style={{ borderColor: st?.color }} />
        <span className="cal-chip-code">{t.source === 'personal' ? '个人' : t.code}</span>
        <span className="cal-chip-title">{t.title}</span>
        {compact ? null : t.projectName ? <span className="cal-chip-proj">{t.projectName}</span> : null}
        <button type="button" className="cal-chip-menu" aria-label={`改期 ${t.code} ${t.title}`}
          title="改期（触屏与键盘可用）"
          onClick={(e) => { e.stopPropagation(); setReschedule(t); }}>⋯</button>
      </div>
    );
  };
  const selectedList = byDate.get(selectedDay) ?? [];
  const rescheduleOptions = (() => {
    const base = today || cursor;
    const dates = Array.from({ length: 14 }, (_, i) => addCalendarDays(base, i));
    if (reschedule?.dueDate && !dates.includes(reschedule.dueDate)) dates.unshift(reschedule.dueDate);
    return [...dates.map((d) => ({ key: d, label: `${d}${d === today ? '（今天）' : ''}` })), { key: '__none__', label: '设为未排期' }];
  })();

  return (
    <div className="cal-wrap">
      <div className="cal-head">
        <div className="cal-nav">
          <button onClick={() => onCursorChange(mode === 'week' ? addCalendarDays(cursor, -7) : shiftCalendarMonth(cursor, -1))} title="上一页">‹</button>
          <button onClick={() => onCursorChange(today || cursor)}>今天</button>
          <button onClick={() => onCursorChange(mode === 'week' ? addCalendarDays(cursor, 7) : shiftCalendarMonth(cursor, 1))} title="下一页">›</button>
          <strong>{title}</strong>
        </div>
        <div className="cal-legend"><span className="status-dot" style={{ borderColor: statusOf('TODO')?.color }} /> 待开始
          <span className="status-dot half" style={{ borderColor: statusOf('IN_PROGRESS')?.color }} /> 进行中
          <span className="status-dot check" style={{ borderColor: statusOf('DONE')?.color }} /> 已完成
          <small>拖拽任务可改期</small>
        </div>
      </div>
      {mode === 'week' && <div className="cal-week-head">{days.map((d) => <div key={d.date} className={d.date === today ? 'today' : ''}>
        周{WEEK_LABELS[weekdayIndex(d.date)]} <span>{d.date.slice(5).replace('-', '/')}</span>
      </div>)}</div>}
      <div className={`cal-grid ${mode}`}>
        {days.map((d) => {
          const list = byDate.get(d.date) ?? [];
          return (
            <div key={d.date}
              className={`cal-cell${d.outside ? ' outside' : ''}${d.date === today ? ' today' : ''}${d.date < today ? ' past' : ''}${dragOver === d.date ? ' drag-over' : ''}${d.date === selectedDay ? ' selected' : ''}`}
              onClick={() => setSelectedDay(d.date)}
              onDragOver={(e) => { e.preventDefault(); setDragOver(d.date); }}
              onDragLeave={() => setDragOver((v) => (v === d.date ? null : v))}
              onDrop={(e) => dropOn(e, d.date)}>
              <div className="cal-cell-head">
                <span className="cal-day-num">{Number(d.date.slice(8, 10))}</span>
                <button className="cal-add" title={`在 ${d.date} 新建任务`} onClick={(e) => { e.stopPropagation(); onCreateOnDate(d.date); }}>+</button>
              </div>
              {mode === 'month' ? (
                <>
                  <div className="cal-cell-chips">{list.slice(0, 3).map((t) => chip(t, true))}</div>
                  {list.length > 3 && <button className="cal-more" onClick={(e) => { e.stopPropagation(); setSelectedDay(d.date); }}>+{list.length - 3} 更多</button>}
                  <div className="cal-cell-dots">{list.slice(0, 6).map((t, i) => <i key={i} className={isDoneStatus(t.status, statuses) ? 'done' : ''} style={{ background: statusOf(t.status)?.color ?? '#2563EB' }} />)}</div>
                </>
              ) : <div className="cal-cell-chips week">{list.map((t) => chip(t, false))}</div>}
            </div>
          );
        })}
      </div>
      <div className="cal-day-panel">
        <div className="cal-day-panel-head"><strong>{selectedDay} · {selectedList.length} 项</strong>
          <button className="link-btn" onClick={() => onCreateOnDate(selectedDay)}>+ 在此日新建</button>
        </div>
        {selectedList.length > 40
          ? <VirtualList items={selectedList} itemHeight={34} height="min(48vh, 320px)" ariaLabel="当天任务"
            getKey={(t) => `${t.source ?? 'project'}:${t.id}`} renderItem={(t) => chip(t, false)} />
          : selectedList.length
            ? <div className="cal-day-list">{selectedList.map((t) => chip(t, false))}</div>
            : <div className="cal-empty">当天暂无任务</div>}
      </div>
      {showUnscheduled && <div className="cal-unscheduled" onDragOver={(e) => e.preventDefault()} onDrop={(e) => dropOn(e, null)}>
        <button className="cal-unscheduled-head" onClick={() => setUnscheduledOpen(!unscheduledOpen)}>
          未排期 {unscheduled.length} 项 {unscheduledOpen ? '▾' : '▸'} <small>拖到上方日期可设置截止日期</small>
        </button>
        {unscheduledOpen && (unscheduled.length
          ? (unscheduled.length > 40
            ? <VirtualList items={unscheduled} itemHeight={34} height="min(48vh, 320px)" ariaLabel="未排期任务"
              getKey={(t) => `${t.source ?? 'project'}:${t.id}`} renderItem={(t) => chip(t, false)} />
            : <div className="cal-day-list">{unscheduled.map((t) => chip(t, false))}</div>)
          : <div className="cal-empty">所有任务均已排期</div>)}
      </div>}
      {reschedule && <MoveMenuDialog title={`改期 · ${reschedule.code} ${reschedule.title}`}
        options={rescheduleOptions} onClose={() => setReschedule(null)}
        onPick={(date) => onMoveDate(reschedule, date === '__none__' ? null : date)} />}
    </div>
  );
}

// ---------- 批量操作条 ----------
export function BatchBar({ count, users, sets, onApply, onClear }: {
  count: number; users: User[]; sets: TaskSet[];
  onApply: (patch: { status?: string; assigneeId?: string; dueDate?: string; taskSetId?: string | null; archive?: boolean }) => void;
  onClear: () => void;
}) {
  const [status, setStatus] = useState('');
  const [assignee, setAssignee] = useState('');
  const [due, setDue] = useState('');
  const [taskSet, setTaskSet] = useState('');
  if (!count) return null;
  return (
    <div className="batch-bar">
      <strong>已选 {count} 项</strong>
      <select value={status} onChange={(e) => setStatus(e.target.value)}><option value="">改状态</option><option value="TODO">待开始</option><option value="IN_PROGRESS">进行中</option><option value="DONE">已完成</option></select>
      <select value={assignee} onChange={(e) => setAssignee(e.target.value)}><option value="">改负责人</option>{users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>
      <select value={taskSet} onChange={(e) => setTaskSet(e.target.value)}>
        <option value="">改分组</option>
        {sets.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        <option value={UNGROUPED_KEY}>移到未分组</option>
      </select>
      <input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
      <button className="primary" disabled={!status && !assignee && !due && !taskSet} onClick={() => onApply({
        status: status || undefined, assigneeId: assignee || undefined, dueDate: due || undefined,
        ...(taskSet ? { taskSetId: taskSet === UNGROUPED_KEY ? null : taskSet } : {}),
      })}>应用</button>
      <button onClick={() => { if (window.confirm(`确定归档选中的 ${count} 条任务？`)) onApply({ archive: true }); }}>归档</button>
      <button onClick={onClear}>取消</button>
    </div>
  );
}

// ---------- 任务模板 ----------
export function TemplatesPanel({ projectId, onCreated, onClose }: { projectId: string; onCreated: () => void; onClose: () => void }) {
  const [templates, setTemplates] = useState<{ id: string; name: string; description?: string; items: unknown[] }[]>([]);
  const [name, setName] = useState('');
  const [items, setItems] = useState('官网首页文案\n手机端适配\n验收清单');
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true, onClose);
  useEffect(() => { api.get<typeof templates>('/templates').then(setTemplates).catch(() => {}); }, []);
  const createTpl = async () => {
    const list = items.split('\n').map((s) => s.trim()).filter(Boolean).map((title) => ({ title }));
    await api.post('/templates', { name, items: list });
    setName(''); api.get<typeof templates>('/templates').then(setTemplates);
  };
  const applyTpl = async (id: string) => {
    await api.post(`/projects/${projectId}/tasks/from-template`, { templateId: id });
    onCreated(); onClose();
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3 id={titleId}>任务模板</h3><button type="button" aria-label="关闭" onClick={onClose}>✕</button></div>
        <div className="modal-body">
          <div className="tool-group"><strong>从模板创建</strong>
            {templates.length === 0 && <div className="empty">暂无模板</div>}
            {templates.map((t) => <div key={t.id} className="tpl-row" {...divButton(() => applyTpl(t.id), `使用模板 ${t.name}`)}><div><strong>{t.name}</strong><small>{t.items.length} 个任务</small></div><span>使用 →</span></div>)}
          </div>
          <div className="tool-group"><strong>新建模板</strong>
            <input placeholder="模板名称" value={name} onChange={(e) => setName(e.target.value)} />
            <textarea rows={4} placeholder="每行一个任务" value={items} onChange={(e) => setItems(e.target.value)} />
            <button onClick={createTpl} disabled={!name.trim()}>保存模板</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- 归档区 ----------
export function ArchivePanel({ projectId, canRestore = true, onClose, onRestored }: {
  projectId: string; canRestore?: boolean; onClose: () => void; onRestored: () => void;
}) {
  const [items, setItems] = useState<{ id: string; code: string; title: string; updatedAt: string }[]>([]);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true, onClose);
  const load = () => api.get<typeof items>(`/projects/${projectId}/archived`).then(setItems).catch(() => {});
  useEffect(() => { load(); }, [projectId]);
  const restore = async (id: string) => { await api.post(`/tasks/${id}/unarchive`, {}); load(); onRestored(); };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3 id={titleId}>归档任务</h3><button type="button" aria-label="关闭" onClick={onClose}>✕</button></div>
        <div className="modal-body">
          {items.length === 0 ? <div className="empty">暂无归档任务</div> : items.map((i) => (
            <div key={i.id} className="tpl-row"><div><strong>{i.code} · {i.title}</strong><small>{formatChinaTime(i.updatedAt, { year: 'numeric', month: 'numeric', day: 'numeric' })}</small></div>{canRestore && <button onClick={() => restore(i.id)}>恢复</button>}</div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---------- 全局搜索 ----------
type SearchResult = {
  tasks: Task[];
  comments: { taskId: string; code: string; title: string; content: string; createdAt: string }[];
  attachments: { taskId: string; code: string; title: string; fileName: string }[];
};

export function GlobalSearch({ projects, onClose, onOpenTask }: {
  projects: Project[]; onClose: () => void; onOpenTask: (id: string) => void;
}) {
  const [q, setQ] = useState('');
  const [result, setResult] = useState<SearchResult | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true, onClose);
  useEffect(() => {
    if (!q.trim()) { setResult(null); return; }
    let alive = true;
    const timer = setTimeout(() => {
      api.get<typeof result>(`/search?q=${encodeURIComponent(q)}`)
        .then((v) => { if (alive) setResult(v); })
        .catch(() => { if (alive) setResult(null); });
    }, 200);
    return () => { alive = false; clearTimeout(timer); };
  }, [q]);
  return (
    <div className="modal-backdrop search-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="modal search-modal" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        <h3 id={titleId} className="visually-hidden">全局搜索</h3>
        <input autoFocus placeholder="搜索任务、编号、留言、附件文件名…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="search-results">
          {result?.tasks.map((t) => <div key={t.id} className="search-row" {...divButton(() => { onOpenTask(t.id); onClose(); }, `打开任务 ${t.code} ${t.title}`)}><span className="badge">{t.code}</span><strong>{t.title}</strong><small>{projects.find((p) => p.id === t.projectId)?.name}</small></div>)}
          {result?.comments.map((c, i) => <div key={i} className="search-row" {...divButton(() => { onOpenTask(c.taskId); onClose(); }, `打开任务 ${c.title}`)}><span className="badge">留言</span><div><strong>{c.title}</strong><small>{c.content}</small></div></div>)}
          {result?.attachments.map((a, i) => <div key={`att-${i}`} className="search-row" {...divButton(() => { onOpenTask(a.taskId); onClose(); }, `打开任务 ${a.title} 的附件 ${a.fileName}`)}><span className="badge">附件</span><div><strong>{a.fileName}</strong><small>{a.code} · {a.title}</small></div></div>)}
          {result && result.tasks.length === 0 && result.comments.length === 0 && result.attachments.length === 0 && <div className="empty">没有匹配结果</div>}
          {!q && <div className="empty">输入关键词开始搜索 · Esc 关闭</div>}
        </div>
      </div>
    </div>
  );
}

export type PersonalTaskInput = {
  title: string; description?: string; dueDate?: string | null;
  plannedStartAt?: string | null; plannedEndAt?: string | null;
};

/** 个人空间新建任务表单：供「新建任务弹窗」与个人空间内联添加共用 */
export function PersonalTaskForm({ onCreate, onCreated, initialDueDate, defaultDueDate, variant = 'inline', onCancel, beforeFields }: {
  onCreate: (input: PersonalTaskInput) => Promise<boolean | void>;
  onCreated?: () => void | Promise<void>;
  initialDueDate?: string;
  defaultDueDate?: string;
  variant?: 'inline' | 'dialog';
  onCancel?: () => void;
  beforeFields?: ReactNode;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const today = useBusinessToday();
  const [dueDate, setDueDate] = useState(initialDueDate ?? defaultDueDate ?? '');
  const [dateTouched, setDateTouched] = useState(!!initialDueDate);
  const [plannedStartAt, setPlannedStartAt] = useState<string | null>(null);
  const [plannedEndAt, setPlannedEndAt] = useState<string | null>(null);
  const [undoDate, setUndoDate] = useState<{ title: string; dueDate: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!dateTouched) setDueDate(initialDueDate ?? defaultDueDate ?? '');
  }, [initialDueDate, defaultDueDate, dateTouched]);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true); setError('');
    try {
      const ok = await onCreate({ title: title.trim(), description: description.trim() || undefined,
        dueDate: dueDate || null, plannedStartAt, plannedEndAt });
      if (ok === false) return;
      setTitle(''); setDescription(''); setDueDate(initialDueDate ?? defaultDueDate ?? ''); setDateTouched(false);
      setPlannedStartAt(null); setPlannedEndAt(null); setUndoDate(null);
      await onCreated?.();
    } catch (err) { setError(err instanceof Error ? err.message : '创建失败'); }
    finally { setBusy(false); }
  };

  const chips = <DatePhraseChips title={title} today={today} canUndo={!!undoDate}
    onUndo={() => { if (undoDate) { setTitle(undoDate.title); setDueDate(undoDate.dueDate); setUndoDate(null); } }}
    onApply={(nextTitle, date) => {
      setUndoDate({ title, dueDate }); setTitle(nextTitle); setDueDate(date); setDateTouched(true);
    }} />;

  if (variant === 'dialog') return <>
    <div className="modal-body">
      {beforeFields}
      <label className="field"><span>任务名称</span><input autoFocus value={title} placeholder="例如：明天下午评审首页视觉稿"
        onChange={(e) => { setTitle(e.target.value); setUndoDate(null); }} onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }} /></label>
      {chips}
      <label className="field"><span>备注（选填）</span><textarea value={description} placeholder="补充想法或背景"
        onChange={(e) => setDescription(e.target.value)} /></label>
      <label className="field"><span>截止日期</span><input type="date" value={dueDate}
        onChange={(e) => { setDateTouched(true); setDueDate(e.target.value); }} /></label>
      <PlannedTimeFields start={plannedStartAt} end={plannedEndAt}
        onChange={({ plannedStartAt: s, plannedEndAt: e }) => { setPlannedStartAt(s); setPlannedEndAt(e); }} />
      <div className="rec-notice">个人空间任务仅自己可见，不占用项目编号，也不进入项目统计与合集。</div>
      {error && <div className="inline-error">{error}</div>}
    </div>
    <div className="modal-foot">
      <button type="button" onClick={onCancel}>取消</button>
      <button type="button" className="primary" disabled={!title.trim() || busy} onClick={() => void submit()}>
        {busy ? '创建中…' : '创建任务'}</button>
    </div>
  </>;

  return <>
    {error && <div className="inline-error">{error}</div>}
    <form className="personal-form" onSubmit={(e) => void submit(e)}>
      <input className="field-input" value={title} onChange={(e) => { setTitle(e.target.value); setUndoDate(null); }} placeholder="记下一件自己的事…" />
      <input className="field-input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="备注（选填）" />
      <input className="field-input" type="date" value={dueDate} onChange={(e) => { setDateTouched(true); setDueDate(e.target.value); }} title="截止日期" />
      <button className="primary small" disabled={!title.trim() || busy}>添加</button>
    </form>
    {chips}
  </>;
}

// 新建任务弹窗：可在「个人空间」与「项目任务」之间选择，无需先跳转项目页
export function NewTaskDialog({ users, projects, sets, tagGroups, tags, onQuickCreateTag,
  defaultProjectId, defaultTarget = 'project', initialDueDate, defaultAssigneeId, meId, taskDefaults = DEFAULT_TASK_CREATE_DEFAULTS,
  onCreatePersonal, onCreateProject, onCreateBatch, onClose,
  subtasksEnabled = false, subtasksAutoSuggest = false }: {
  users: User[]; projects: Project[]; sets: TaskSet[]; tagGroups: TagGroup[]; tags: Tag[];
  onQuickCreateTag?: (groupId: string, name: string) => Promise<Tag | null>;
  defaultProjectId?: string; defaultTarget?: 'personal' | 'project'; initialDueDate?: string;
  defaultAssigneeId?: string; meId?: string; taskDefaults?: TaskCreateDefaults;
  onCreatePersonal?: (input: PersonalTaskInput) => Promise<boolean | void>;
  onCreateProject?: (input: { projectId: string; title: string; assigneeId?: string; dueDate?: string; taskSetId?: string | null; tagIds?: string[]; subtasks?: Subtask[]; plannedStartAt?: string | null; plannedEndAt?: string | null }) => Promise<boolean | void>;
  onCreateBatch?: (input: { projectId: string; titles: string[]; assigneeId?: string; dueDate?: string; taskSetId?: string | null; tagIds?: string[]; plannedStartAt?: string | null; plannedEndAt?: string | null }) => Promise<boolean | void>;
  onClose: () => void;
  subtasksEnabled?: boolean; subtasksAutoSuggest?: boolean;
}) {
  const [target, setTarget] = useState<'personal' | 'project'>(defaultTarget);
  const [batch, setBatch] = useState(false);
  const [title, setTitle] = useState('');
  const today = useBusinessToday();
  const [projectId, setProjectId] = useState(defaultProjectId || projects[0]?.id || '');
  const [assigneeId, setAssigneeId] = useState(() => defaultAssigneeId ?? resolveDefaultAssignee(
    taskDefaults.assignee,
    { meId, projectOwnerId: projects.find((p) => p.id === (defaultProjectId || projects[0]?.id))?.ownerId },
  ));
  const [assigneeTouched, setAssigneeTouched] = useState(false);
  const [dueDate, setDueDate] = useState(initialDueDate ?? '');
  const [dateTouched, setDateTouched] = useState(!!initialDueDate);
  const [plannedStartAt, setPlannedStartAt] = useState<string | null>(null);
  const [plannedEndAt, setPlannedEndAt] = useState<string | null>(null);
  const [undoDate, setUndoDate] = useState<{ title: string; dueDate: string } | null>(null);
  const [taskSetId, setTaskSetId] = useState('');
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [showTagPicker, setShowTagPicker] = useState(false);
  const [recommendations, setRecommendations] = useState<Tag[]>([]);
  const [subtasks, setSubtasks] = useState<Subtask[]>([]);
  const [subtaskDraft, setSubtaskDraft] = useState('');
  const [ruleDrafts, setRuleDrafts] = useState<Subtask[]>([]);
  const [projectSets, setProjectSets] = useState<TaskSet[]>(sets);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true, onClose);

  useEffect(() => {
    if (!dateTouched) setDueDate(initialDueDate || resolveDefaultDueDate(taskDefaults.dueDate, today));
  }, [today, dateTouched, initialDueDate, taskDefaults.dueDate]);

  useEffect(() => {
    if (assigneeTouched || taskDefaults.assignee !== 'projectOwner') return;
    const ownerId = projects.find((p) => p.id === projectId)?.ownerId;
    setAssigneeId(resolveDefaultAssignee('projectOwner', { projectOwnerId: ownerId }));
  }, [projectId, projects, taskDefaults.assignee, assigneeTouched]);

  useEffect(() => {
    if (target !== 'project' || !projectId || projectId === defaultProjectId) {
      if (projectId === defaultProjectId) setProjectSets(sets);
      return;
    }
    let alive = true;
    setTaskSetId('');
    api.get<TaskSet[]>(`/projects/${projectId}/tasksets`)
      .then((list) => { if (alive) setProjectSets(list); })
      .catch(() => { if (alive) setProjectSets([]); });
    return () => { alive = false; };
  }, [target, projectId, defaultProjectId, sets]);

  // 根据标题实时推荐标签（防抖 250ms），已选标签不再重复推荐
  useEffect(() => {
    if (target !== 'project' || title.trim().length < 2) { setRecommendations([]); return; }
    let alive = true;
    const timer = setTimeout(() => {
      api.get<Tag[]>(`/tags/recommend?title=${encodeURIComponent(title.trim())}`)
        .then((list) => { if (alive) setRecommendations(list.filter((t) => !tagIds.includes(t.id))); })
        .catch(() => { if (alive) setRecommendations([]); });
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [title, target, tagIds]);

  // 命中自动建议规则时生成子任务草稿，仅提示、不自动写入表单
  useEffect(() => {
    if (!subtasksEnabled || !subtasksAutoSuggest || target !== 'project' || title.trim().length < 2) {
      setRuleDrafts([]); return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      api.post<{ subtasks: Subtask[] }>('/tasks/suggest-subtasks', {
        title: title.trim(), projectId, existing: subtasks,
      }).then((res) => { if (alive) setRuleDrafts(res.subtasks); })
        .catch(() => { if (alive) setRuleDrafts([]); });
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [title, projectId, target, subtasksEnabled, subtasksAutoSuggest, subtasks]);

  const addSubtaskDraft = () => {
    const value = subtaskDraft.trim();
    if (!value) return;
    setSubtasks((xs) => [...xs, { id: makeSubtaskId(), title: value, done: false }]);
    setSubtaskDraft('');
  };

  const lines = title.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const tooMany = lines.length > 100;
  const submit = async () => {
    if (!title.trim() || busy || !projectId || (batch && (lines.length === 0 || tooMany))) return;
    setBusy(true); setError('');
    try {
      const ok = batch
        ? await onCreateBatch?.({ projectId, titles: lines, assigneeId: assigneeId || undefined,
          dueDate: dueDate || undefined, taskSetId: taskSetId || null, tagIds,
          plannedStartAt: batch ? undefined : plannedStartAt, plannedEndAt: batch ? undefined : plannedEndAt })
        : await onCreateProject?.({ projectId, title: title.trim(), assigneeId: assigneeId || undefined,
          dueDate: dueDate || undefined, taskSetId: taskSetId || null, tagIds, subtasks, plannedStartAt, plannedEndAt });
      if (ok !== false) onClose();
    } catch (e) { setError(e instanceof Error ? e.message : '创建失败'); }
    finally { setBusy(false); }
  };
  const segmented = <div className="segmented modal-target">
    <button type="button" className={target === 'personal' ? 'on' : ''} onClick={() => { setTarget('personal'); setBatch(false); }}>个人空间</button>
    <button type="button" className={target === 'project' ? 'on' : ''} onClick={() => setTarget('project')}>项目任务</button>
  </div>;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId} style={{ width: 'min(440px, 96vw)' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3 id={titleId}>新建任务</h3><button type="button" aria-label="关闭" onClick={onClose}>✕</button></div>
        {target === 'personal' ? (
          <PersonalTaskForm variant="dialog" beforeFields={segmented} initialDueDate={initialDueDate}
            defaultDueDate={resolveDefaultDueDate(taskDefaults.dueDate, today)}
            onCreate={onCreatePersonal ?? (async () => false)} onCreated={onClose} onCancel={onClose} />
        ) : <>
        <div className="modal-body">
          {segmented}
          {batch ? (
            <div className="field"><span>任务名称（每行一条）</span>
              <textarea rows={6} autoFocus value={title}
                placeholder={'每行一个任务名称，例如：\n整理需求清单\n评审首页视觉稿\n验收移动端适配'}
                onChange={(e) => setTitle(e.target.value)} />
              <small className="hint">{lines.length} / 100 条{tooMany ? '（超出上限，请拆分）' : ''}</small>
            </div>
          ) : (
            <label className="field"><span>任务名称</span><input autoFocus value={title} placeholder="例如：明天下午评审首页视觉稿"
              onChange={(e) => { setTitle(e.target.value); setUndoDate(null); }} onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} /></label>
          )}
          <div className="batch-toggle">
            <button type="button" className={`link-btn${batch ? ' on' : ''}`}
              onClick={() => { setBatch((v) => !v); setError(''); }}>
              {batch ? '← 切回单条创建' : '批量多行创建 →'}
            </button>
          </div>
          {!batch && <DatePhraseChips title={title} today={today} canUndo={!!undoDate}
            onUndo={() => { if (undoDate) { setTitle(undoDate.title); setDueDate(undoDate.dueDate); setUndoDate(null); } }}
            onApply={(nextTitle, date) => {
              setUndoDate({ title, dueDate });
              setTitle(nextTitle); setDueDate(date); setDateTouched(true);
            }} />}
          {batch && <div className="rec-notice">共享所属项目、分组、负责人、截止日期与标签；每条任务独立编号并写入审计，单次最多 100 条。</div>}
          <label className="field"><span>所属项目</span><select value={projectId} onChange={(e) => { setProjectId(e.target.value); setAssigneeTouched(false); }}>
            {projects.length === 0 && <option value="">暂无可建任务的项目</option>}
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select></label>
          <label className="field"><span>分组</span><select value={taskSetId} onChange={(e) => setTaskSetId(e.target.value)}>
            <option value="">未分组</option>{projectSets.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select></label>
          <label className="field"><span>负责人</span><select value={assigneeId} onChange={(e) => { setAssigneeTouched(true); setAssigneeId(e.target.value); }}>
            <option value="">未分配</option>{users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select></label>
          <label className="field"><span>截止日期</span><input type="date" value={dueDate} onChange={(e) => { setDateTouched(true); setDueDate(e.target.value); }} />
            <small className="hint">预填默认值可在「个人设置 → 新建任务默认」中调整</small></label>
          {!batch && <PlannedTimeFields start={plannedStartAt} end={plannedEndAt} disabled={batch}
            onChange={({ plannedStartAt: s, plannedEndAt: e }) => { setPlannedStartAt(s); setPlannedEndAt(e); }} />}
          <div className="tool-group">
            <strong>标签</strong>
            {tagIds.length > 0 && <div className="tag-options" style={{ margin: '6px 0' }}>
              {tagIds.map((id) => {
                const t = tags.find((x) => x.id === id);
                return t ? <button key={id} type="button" className="tag-option on" onClick={() => setTagIds((xs) => xs.filter((x) => x !== id))}>
                  <i className="tag-dot" style={{ background: t.color ?? tagGroups.find((g) => g.id === t.groupId)?.color ?? '#2563EB' }} />
                  {t.name} ×</button> : null;
              })}
            </div>}
            {!batch && recommendations.length > 0 && <div className="recommended-tags">
              <small>根据标题自动推荐，点击添加：</small>
              <div className="tag-options">
                {recommendations.map((t) => <button key={t.id} type="button" className="tag-option"
                  title={`${t.groupName} / ${t.name}`} onClick={() => {
                    setTagIds((xs) => [...xs, t.id]);
                    setRecommendations((rs) => rs.filter((r) => r.id !== t.id));
                  }}>+ {t.name}</button>)}
              </div>
            </div>}
            <button type="button" onClick={() => setShowTagPicker((v) => !v)}>{showTagPicker ? '收起标签选择' : '选择标签'}</button>
            {showTagPicker && <TagPicker groups={tagGroups} tags={tags} selectedIds={tagIds}
              onChange={setTagIds} onQuickCreate={onQuickCreateTag} />}
          </div>
          {!batch && subtasksEnabled && <div className="tool-group">
            <strong>子任务（选填）</strong>
            {subtasks.length > 0 && <ul className="subtask-list">
              {subtasks.map((s) => <li key={s.id} className={s.done ? 'done' : ''}>
                <label><input type="checkbox" checked={s.done}
                  onChange={() => setSubtasks((xs) => xs.map((x) => x.id === s.id ? { ...x, done: !x.done } : x))} />
                  <span>{s.title}</span></label>
                <button type="button" className="subtask-del" onClick={() => setSubtasks((xs) => xs.filter((x) => x.id !== s.id))}>×</button>
              </li>)}
            </ul>}
            <div className="subtask-add">
              <input value={subtaskDraft} placeholder="添加子任务…" onChange={(e) => setSubtaskDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addSubtaskDraft(); } }} />
              <button type="button" disabled={!subtaskDraft.trim()} onClick={addSubtaskDraft}>添加</button>
            </div>
            {ruleDrafts.length > 0 && <div className="recommended-tags">
              <small>按规则生成的子任务草稿：</small>
              <div className="tag-options">
                {ruleDrafts.map((s) => <button key={s.id} type="button" className="tag-option" onClick={() => {
                  setSubtasks((xs) => [...xs, s]);
                  setRuleDrafts((rs) => rs.filter((r) => r.id !== s.id));
                }}>+ {s.title}</button>)}
              </div>
            </div>}
          </div>}
          {error && <div className="inline-error">{error}</div>}
        </div>
        <div className="modal-foot"><button onClick={onClose}>取消</button><button className="primary"
          disabled={!title.trim() || busy || !projectId || (batch && (lines.length === 0 || tooMany))}
          onClick={submit}>{busy ? '创建中…' : batch ? `批量创建 ${lines.length} 条` : '创建任务'}</button></div>
        </>}
      </div>
    </div>
  );
}

// ---------- 任务分组维护 ----------
export function TaskSetsPanel({ projectId, sets, onChange, onClose }: {
  projectId: string; sets: TaskSet[]; onChange: () => void | Promise<unknown>; onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [editingId, setEditingId] = useState('');
  const [editingName, setEditingName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true, onClose);
  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true); setError('');
    try { await fn(); await onChange(); }
    catch (e) { setError(e instanceof Error ? e.message : '操作失败'); }
    finally { setBusy(false); }
  };
  const add = () => run(async () => {
    await api.post(`/projects/${projectId}/tasksets`, { name });
    setName('');
  });
  const rename = (id: string) => run(async () => {
    await api.patch(`/tasksets/${id}`, { name: editingName });
    setEditingId('');
  });
  const remove = (s: TaskSet) => {
    if (!window.confirm(`删除分组「${s.name}」？组内任务将变为「未分组」，不会被删除。`)) return;
    void run(() => api.delete(`/tasksets/${s.id}`));
  };
  const move = (s: TaskSet, delta: number) => {
    const idx = sets.findIndex((x) => x.id === s.id);
    const swapIdx = idx + delta;
    if (idx < 0 || swapIdx < 0 || swapIdx >= sets.length) return;
    const next = [...sets];
    [next[idx], next[swapIdx]] = [next[swapIdx], next[idx]];
    void run(async () => {
      for (let i = 0; i < next.length; i++) {
        if ((next[i].sortOrder ?? 0) !== i) await api.patch(`/tasksets/${next[i].id}`, { sortOrder: i });
      }
    });
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId} style={{ width: 'min(480px, 96vw)' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3 id={titleId}>任务分组</h3><button type="button" aria-label="关闭" onClick={onClose}>✕</button></div>
        <div className="modal-body">
          <div className="rec-notice">每条任务只归属一个分组；看板可切换「按分组」展示，拖动卡片只调整分组、不改变状态。</div>
          <div className="tool-group">
            <strong>新建分组</strong>
            <div className="task-set-add">
              <input placeholder="例如：设计 / 开发 / 验收" value={name}
                onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') add(); }} />
              <button className="primary" disabled={!name.trim() || busy} onClick={add}>添加</button>
            </div>
          </div>
          <div className="tool-group">
            <strong>已有分组（{sets.length}）</strong>
            {sets.length === 0 && <div className="empty">暂无分组，可先新建；未指定分组的任务会显示在「未分组」列。</div>}
            {sets.map((s, i) => (
              <div key={s.id} className="task-set-row">
                {editingId === s.id ? (
                  <input autoFocus value={editingName} onChange={(e) => setEditingName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') rename(s.id);
                      if (e.key === 'Escape') { e.stopPropagation(); setEditingId(''); }
                    }} />
                ) : <span><strong>{s.name}</strong><small>{s.taskCount ?? 0} 条任务</small></span>}
                <div className="task-set-actions">
                  {editingId === s.id ? <>
                    <button className="primary" disabled={!editingName.trim() || busy} onClick={() => rename(s.id)}>保存</button>
                    <button onClick={() => setEditingId('')}>取消</button>
                  </> : <>
                    <button disabled={i === 0 || busy} onClick={() => move(s, -1)} title="上移">↑</button>
                    <button disabled={i === sets.length - 1 || busy} onClick={() => move(s, 1)} title="下移">↓</button>
                    <button onClick={() => { setEditingId(s.id); setEditingName(s.name); }}>改名</button>
                    <button className="danger" disabled={busy} onClick={() => remove(s)}>删除</button>
                  </>}
                </div>
              </div>
            ))}
          </div>
          {error && <div className="task-set-error">{error}</div>}
        </div>
      </div>
    </div>
  );
}
