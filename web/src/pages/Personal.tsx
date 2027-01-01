import { useEffect, useState } from 'react';
import type { StatusConfig, TaskStatus } from '@shared/types';
import { api } from '../api';
import { PersonalTaskForm, useBusinessToday, type PersonalTaskInput } from '../components/Views';
import { PlannedTimeFields, isoToLocalInput, localInputToIso } from '../components/TaskTimeFields';
import { TaskListRow } from '../components/TaskListRow';
import { LoadingSkeleton, RetryPanel } from '../components/States';
import { PageMetric, PageShell } from '../components/PageShell';
import { isActiveStatus, isDoneStatus } from '@shared/status';

type PersonalTask = {
  id: string; title: string; description: string | null; status: TaskStatus;
  dueDate: string | null; plannedStartAt: string | null; plannedEndAt: string | null;
  actualStartAt: string | null; actualDurationMinutes: number | null;
  createdAt: string; updatedAt: string; completedAt: string | null;
};

export function PersonalPage({ statuses, focusId = '', defaultDueDate, onFocusHandled, onCreateTask }: {
  statuses?: StatusConfig[]; focusId?: string; defaultDueDate?: string; onFocusHandled?: () => void;
  onCreateTask: (input: PersonalTaskInput) => Promise<boolean | void>;
}) {
  const [tasks, setTasks] = useState<PersonalTask[]>([]);
  const [editing, setEditing] = useState<PersonalTask | null>(null);
  const today = useBusinessToday();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const load = async () => setTasks(await api.get<PersonalTask[]>('/personal/tasks'));
  const reload = () => {
    setLoadError(''); setLoading(true);
    void load().catch((e) => setLoadError(e instanceof Error ? e.message : '加载失败')).finally(() => setLoading(false));
  };
  useEffect(() => { reload(); }, []);
  useEffect(() => {
    if (!focusId) return;
    let alive = true;
    api.get<PersonalTask[]>('/personal/tasks')
      .then((list) => { if (alive) { const t = list.find((x) => x.id === focusId); if (t) setEditing(t); } })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : '打开任务失败'); })
      .finally(() => { if (alive) onFocusHandled?.(); });
    return () => { alive = false; };
  }, [focusId, onFocusHandled]);

  const update = async (id: string, patch: Partial<Pick<PersonalTask, 'title' | 'description' | 'status' | 'dueDate' | 'plannedStartAt' | 'plannedEndAt'>>) => {
    setError('');
    try { await api.patch(`/personal/tasks/${id}`, patch); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : '更新失败'); }
  };

  const saveEdit = async () => {
    if (!editing) return;
    if (!editing.title.trim()) { setError('任务标题不能为空'); return; }
    const startLocal = isoToLocalInput(editing.plannedStartAt);
    const endLocal = isoToLocalInput(editing.plannedEndAt);
    const plannedStartAt = startLocal ? localInputToIso(startLocal) : null;
    const plannedEndAt = endLocal ? localInputToIso(endLocal) : null;
    if (plannedStartAt && plannedEndAt && Date.parse(plannedEndAt) <= Date.parse(plannedStartAt)) {
      setError('预计完成时间必须晚于计划开始时间'); return;
    }
    setBusy(true);
    try {
      await update(editing.id, {
        title: editing.title.trim(), description: editing.description?.trim() || null,
        dueDate: editing.dueDate || null, plannedStartAt, plannedEndAt,
      });
      setEditing(null);
    } finally { setBusy(false); }
  };

  const remove = async (t: PersonalTask) => {
    if (!window.confirm(`确定删除个人任务「${t.title}」？`)) return;
    setError('');
    try { await api.delete(`/personal/tasks/${t.id}`); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : '删除失败'); }
  };

  const open = tasks.filter((t) => isActiveStatus(t.status, statuses)).length;
  const done = tasks.filter((t) => isDoneStatus(t.status, statuses)).length;

  return (
    <PageShell title="个人空间" subtitle="仅自己可见 · 不占用项目编号，不进入项目统计与合集">
      <div className="home-metrics">
        <PageMetric label="未完成" value={open} hint="仅自己可见" tone="blue" />
        <PageMetric label="已完成" value={done} hint={`共 ${tasks.length} 条`} tone="green" />
      </div>
      <div className="page-card">
        <div className="page-card-body">
          {error && <div className="inline-error">{error}</div>}
          {loadError && <RetryPanel message={loadError} onRetry={reload} busy={loading} />}
          <PersonalTaskForm onCreate={onCreateTask} onCreated={load} defaultDueDate={defaultDueDate} />
          {loading && tasks.length === 0 && <LoadingSkeleton lines={3} label="个人任务加载中" />}
          {tasks.length === 0 ? <div className="empty">{loading ? '' : '暂无个人任务，从上面添加一条吧。'}</div> : (
          <div className="task-list">
              {tasks.map((t) => editing?.id === t.id ? (
                <div key={t.id} className="personal-edit">
                  <input className="field-input" value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} placeholder="任务标题" />
                  <input className="field-input" value={editing.description ?? ''} onChange={(e) => setEditing({ ...editing, description: e.target.value })} placeholder="备注" />
                  <input className="field-input" type="date" value={editing.dueDate ?? ''} onChange={(e) => setEditing({ ...editing, dueDate: e.target.value })} />
                  <PlannedTimeFields start={editing.plannedStartAt} end={editing.plannedEndAt}
                    onChange={({ plannedStartAt, plannedEndAt }) => setEditing({ ...editing, plannedStartAt, plannedEndAt })} />
                  {editing.actualDurationMinutes !== null && <div className="hint">实际耗时 {editing.actualDurationMinutes} 分钟</div>}
                  <div className="config-actions">
                    <button className="primary small" disabled={busy} onClick={saveEdit}>保存</button>
                    <button onClick={() => setEditing(null)}>取消</button>
                  </div>
                </div>
              ) : (
                <TaskListRow key={t.id}
                  status={t.status} statuses={statuses} title={t.title} subtitle={t.description ?? undefined}
                  dueDate={t.dueDate} overdue={!!t.dueDate && !!today && t.dueDate < today && isActiveStatus(t.status, statuses)}
                  onChangeStatus={(next) => void update(t.id, { status: next })}
                  onInactiveStatus={(next) => void update(t.id, { status: next })}
                  actions={<div className="admin-actions">
                    <button onClick={() => setEditing(t)}>编辑</button>
                    <button className="danger" onClick={() => remove(t)}>删除</button>
                  </div>} />
              ))}
            </div>
          )}
        </div>
      </div>
    </PageShell>
  );
}
