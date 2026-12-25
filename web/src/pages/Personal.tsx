import { useEffect, useState } from 'react';
import { api } from '../api';
import { DatePhraseChips, useBusinessToday } from '../components/Views';

type PersonalStatus = 'TODO' | 'IN_PROGRESS' | 'DONE';
type PersonalTask = {
  id: string; title: string; description: string | null; status: PersonalStatus;
  dueDate: string | null; createdAt: string; updatedAt: string; completedAt: string | null;
};
const LABEL: Record<PersonalStatus, string> = { TODO: '待开始', IN_PROGRESS: '进行中', DONE: '已完成' };
const DOT: Record<PersonalStatus, string> = { TODO: '', IN_PROGRESS: 'half', DONE: 'check' };

export function PersonalPage({ focusId = '', onFocusHandled }: { focusId?: string; onFocusHandled?: () => void }) {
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

  const load = async () => setTasks(await api.get<PersonalTask[]>('/personal/tasks'));
  useEffect(() => { load().catch((e) => setError(e instanceof Error ? e.message : '加载失败')); }, []);
  useEffect(() => {
    if (!focusId) return;
    let alive = true;
    api.get<PersonalTask[]>('/personal/tasks')
      .then((list) => { if (alive) { const t = list.find((x) => x.id === focusId); if (t) setEditing(t); } })
      .catch(() => {})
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
    <div className="page">
      <div className="page-card">
        <div className="page-card-head">
          <h2>个人空间</h2>
          <span className="personal-hint">仅自己可见 · 不占用项目编号，不进入项目统计与合集</span>
        </div>
        <div className="page-card-body">
          {error && <div className="inline-error">{error}</div>}
          <form className="personal-form" onSubmit={create}>
            <input value={title} onChange={(e) => { setTitle(e.target.value); setUndoDate(null); }} placeholder="记下一件自己的事…" />
            <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="备注（选填）" />
            <input type="date" value={dueDate} onChange={(e) => { setDateTouched(true); setDueDate(e.target.value); }} title="截止日期" />
            <button className="primary small" disabled={busy}>添加</button>
          </form>
          <DatePhraseChips title={title} today={today} canUndo={!!undoDate}
            onUndo={() => { if (undoDate) { setTitle(undoDate.title); setDueDate(undoDate.dueDate); setUndoDate(null); } }}
            onApply={(nextTitle, date) => {
              setUndoDate({ title, dueDate });
              setTitle(nextTitle); setDueDate(date); setDateTouched(true);
            }} />
          <div className="personal-summary">未完成 {open} · 已完成 {done}</div>
          {tasks.length === 0 ? <div className="empty">暂无个人任务，从上面添加一条吧。</div> : (
            <div className="personal-list">
              {tasks.map((t) => (
                <div key={t.id} className={`personal-row${t.status === 'DONE' ? ' done' : ''}`}>
                  {editing?.id === t.id ? (
                    <div className="personal-edit">
                      <input value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} placeholder="任务标题" />
                      <input value={editing.description ?? ''} onChange={(e) => setEditing({ ...editing, description: e.target.value })} placeholder="备注" />
                      <input type="date" value={editing.dueDate ?? ''} onChange={(e) => setEditing({ ...editing, dueDate: e.target.value })} />
                      <div className="config-actions">
                        <button className="primary small" disabled={busy} onClick={saveEdit}>保存</button>
                        <button onClick={() => setEditing(null)}>取消</button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <button className="personal-check" title="切换完成状态" onClick={() => update(t.id, { status: t.status === 'DONE' ? 'TODO' : 'DONE' })}>
                        <span className={`status-dot ${DOT[t.status]}`} />
                      </button>
                      <div className="personal-main">
                        <strong>{t.title}</strong>
                        {t.description && <small>{t.description}</small>}
                      </div>
                      <select className="personal-status" value={t.status} onChange={(e) => update(t.id, { status: e.target.value as PersonalStatus })}>
                        {(Object.keys(LABEL) as PersonalStatus[]).map((k) => <option key={k} value={k}>{LABEL[k]}</option>)}
                      </select>
                      <span className="personal-due">{t.dueDate || '无截止日期'}</span>
                      <div className="admin-actions">
                        <button onClick={() => setEditing(t)}>编辑</button>
                        <button className="danger" onClick={() => remove(t)}>删除</button>
                      </div>
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
