import { useEffect, useState } from 'react';
import type { TaskStatus } from '@shared/types';
import { api } from '../api';

export type MyTaskFilter = 'open' | 'overdue' | 'dueSoon' | 'doneToday';
export type MyTaskItem = {
  id: string; code: string; title: string; status: TaskStatus; dueDate: string | null;
  projectId: string; projectName: string; assigneeId: string | null;
  source: 'project' | 'personal'; completedAt: string | null;
};
const LABELS: Record<MyTaskFilter, string> = {
  open: '我的待办', overdue: '已逾期', dueSoon: '即将到期', doneToday: '今日完成',
};

export function MyTasksPage({ filter, onFilterChange, dueSoonDays = 3, onOpenTask }: {
  filter: MyTaskFilter; onFilterChange: (f: MyTaskFilter) => void;
  dueSoonDays?: number;
  onOpenTask: (id: string, source: 'project' | 'personal') => void;
}) {
  const [items, setItems] = useState<MyTaskItem[]>([]);
  const [counts, setCounts] = useState<Record<MyTaskFilter, number>>({ open: 0, overdue: 0, dueSoon: 0, doneToday: 0 });
  const [today, setToday] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  const load = async () => {
    const data = await api.get<{ items: MyTaskItem[]; counts: Record<MyTaskFilter, number>; today: string }>(
      `/tasks/my?filter=${filter}&days=${dueSoonDays}`,
    );
    setItems(data.items); setCounts(data.counts); setToday(data.today);
  };
  useEffect(() => { void load().catch((e) => setError(e instanceof Error ? e.message : '加载失败')); }, [filter, dueSoonDays]);

  const toggle = async (item: MyTaskItem) => {
    const status: TaskStatus = item.status === 'DONE' ? 'TODO' : 'DONE';
    setBusy(item.id); setError('');
    try {
      if (item.source === 'personal') await api.patch(`/personal/tasks/${item.id}`, { status });
      else await api.patch(`/tasks/${item.id}`, { status });
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : '更新状态失败'); }
    finally { setBusy(''); }
  };

  return (
    <div className="page">
      <div className="page-card">
        <div className="page-card-head">
          <h2>我的任务</h2>
          <span className="home-head-hint">跨项目分配给我 + 个人空间 · 与工作台指标同口径</span>
        </div>
        <div className="page-card-body">
          {error && <div className="inline-error">{error}</div>}
          <div className="segmented" style={{ marginBottom: 14 }}>
            {(Object.keys(LABELS) as MyTaskFilter[]).map((f) => (
              <button key={f} className={filter === f ? 'on' : ''} onClick={() => onFilterChange(f)}>
                {LABELS[f]}（{counts[f] ?? 0}）
              </button>
            ))}
          </div>
          {items.length === 0 ? <div className="empty">当前筛选下暂无任务</div> : (
            <div className="my-task-list">
              {items.map((t) => {
                const overdue = !!t.dueDate && t.dueDate < today && t.status !== 'DONE';
                return (
                  <div key={`${t.source}:${t.id}`} className={`my-task-row${t.status === 'DONE' ? ' done' : ''}`}>
                    <button className={`status-dot-btn`} disabled={busy === t.id} title={t.status === 'DONE' ? '标记为未完成' : '标记完成'}
                      onClick={() => void toggle(t)}>
                      <span className={`state-mark ${t.status}`} />
                    </button>
                    <div className="my-task-main" onClick={() => onOpenTask(t.id, t.source)}>
                      <strong>{t.title}</strong>
                      <small>{t.code} · {t.projectName} · {t.status === 'DONE' ? '已完成' : t.status === 'IN_PROGRESS' ? '进行中' : '待开始'}</small>
                    </div>
                    {t.source === 'project' && <span className="tag-chip mini">{t.projectName}</span>}
                    <time className={overdue ? 'overdue' : ''}>{t.dueDate ?? '无截止日'}</time>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
