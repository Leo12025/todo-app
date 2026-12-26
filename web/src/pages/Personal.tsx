import { useEffect, useState } from 'react';
import type { StatusConfig, TaskStatus } from '@shared/types';
import { api } from '../api';
import { DatePhraseChips, useBusinessToday } from '../components/Views';
import { TaskListRow } from '../components/TaskListRow';
import { LoadingSkeleton, RetryPanel } from '../components/States';
import { PageMetric, PageShell } from '../components/PageShell';

type PersonalTask = {
  id: string; title: string; description: string | null; status: TaskStatus;
  dueDate: string | null; createdAt: string; updatedAt: string; completedAt: string | null;
};

export function PersonalPage({ statuses, focusId = '', onFocusHandled }: {
  statuses?: StatusConfig[]; focusId?: string; onFocusHandled?: () => void;
}) {
  const [tasks, setTasks] = useState<PersonalTask[]>([]);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const today = useBusinessToday();
  const [dueDate, setDueDate] = useState('');
  const [dateTouched, setDateTouched] = useState(false);
  const [undoDate, setUndoDate] = useState<{ title: string; dueDate: string } | null>(null);
  const [editing, setEditing] = useState<PersonalTask | null>(null);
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
  useEffect(() => { if (!dateTouched && today) setDueDate(today); }, [today, dateTouched]);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) { setError('任务标题必填'); return; }
    setBusy(true); setError('');
    try {
      await api.post('/personal/tasks', { title: title.trim(), description: description.trim(), dueDate: dueDate || null });
      setTitle(''); setDescription(''); setDueDate(today); setDateTouched(false); setUndoDate(null);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : '创建失败'); }
    finally { setBusy(false); }
  };

  const update = async (id: string, patch: Partial<Pick<PersonalTask, 'title' | 'description' | 'status' | 'dueDate'>>) => {
    setError('');
    try { await api.patch(`/personal/tasks/${id}`, patch); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : '更新失败'); }
  };

  const saveEdit = async () => {
    if (!editing) return;
    if (!editing.title.trim()) { setError('任务标题不能为空'); return; }
    setBusy(true);
    try {
      await update(editing.id, {
        title: editing.title.trim(), description: editing.description?.trim() || null,
        dueDate: editing.dueDate || null,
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

  const open = tasks.filter((t) => t.status !== 'DONE').length;
  const done = tasks.length - open;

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
          <form className="personal-form" onSubmit={create}>
            <input className="field-input" value={title} onChange={(e) => { setTitle(e.target.value); setUndoDate(null); }} placeholder="记下一件自己的事…" />
            <input className="field-input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="备注（选填）" />
            <input className="field-input" type="date" value={dueDate} onChange={(e) => { setDateTouched(true); setDueDate(e.target.value); }} title="截止日期" />
            <button className="primary small" disabled={busy}>添加</button>
          </form>
          <DatePhraseChips title={title} today={today} canUndo={!!undoDate}
            onUndo={() => { if (undoDate) { setTitle(undoDate.title); setDueDate(undoDate.dueDate); setUndoDate(null); } }}
            onApply={(nextTitle, date) => {
              setUndoDate({ title, dueDate });
              setTitle(nextTitle); setDueDate(date); setDateTouched(true);
            }} />
          {loading && tasks.length === 0 && <LoadingSkeleton lines={3} label="个人任务加载中" />}
          {tasks.length === 0 ? <div className="empty">{loading ? '' : '暂无个人任务，从上面添加一条吧。'}</div> : (
          <div className="task-list">
              {tasks.map((t) => editing?.id === t.id ? (
                <div key={t.id} className="personal-edit">
                  <input className="field-input" value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} placeholder="任务标题" />
                  <input className="field-input" value={editing.description ?? ''} onChange={(e) => setEditing({ ...editing, description: e.target.value })} placeholder="备注" />
                  <input className="field-input" type="date" value={editing.dueDate ?? ''} onChange={(e) => setEditing({ ...editing, dueDate: e.target.value })} />
                  <div className="config-actions">
                    <button className="primary small" disabled={busy} onClick={saveEdit}>保存</button>
                    <button onClick={() => setEditing(null)}>取消</button>
                  </div>
                </div>
              ) : (
                <TaskListRow key={t.id}
                  status={t.status} statuses={statuses} title={t.title} subtitle={t.description ?? undefined}
                  dueDate={t.dueDate} overdue={!!t.dueDate && !!today && t.dueDate < today && t.status !== 'DONE'}
                  onChangeStatus={(next) => void update(t.id, { status: next })}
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
