import { useEffect, useState } from 'react';
import type { StatusConfig, TaskStatus } from '@shared/types';
import { api } from '../api';
import { LoadingSkeleton, RetryPanel } from '../components/States';
import { TaskListRow } from '../components/TaskListRow';

export type MyTaskFilter = 'open' | 'overdue' | 'dueSoon' | 'doneToday';
export type MyTaskItem = {
  id: string; code: string; title: string; status: TaskStatus; dueDate: string | null;
  projectId: string; projectName: string; assigneeId: string | null;
  source: 'project' | 'personal'; completedAt: string | null;
};
const LABELS: Record<MyTaskFilter, string> = {
  open: '我的待办', overdue: '已逾期', dueSoon: '即将到期', doneToday: '今日完成',
};

export function MyTasksPage({ filter, statuses, onFilterChange, dueSoonDays = 3, onOpenTask }: {
  filter: MyTaskFilter; statuses?: StatusConfig[]; onFilterChange: (f: MyTaskFilter) => void;
  dueSoonDays?: number;
  onOpenTask: (id: string, source: 'project' | 'personal') => void;
}) {
  const [items, setItems] = useState<MyTaskItem[]>([]);
  const [counts, setCounts] = useState<Record<MyTaskFilter, number>>({ open: 0, overdue: 0, dueSoon: 0, doneToday: 0 });
  const [today, setToday] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [loading, setLoading] = useState(true);

  const load = async () => {
    const data = await api.get<{ items: MyTaskItem[]; counts: Record<MyTaskFilter, number>; today: string }>(
      `/tasks/my?filter=${filter}&days=${dueSoonDays}`,
    );
    setItems(data.items); setCounts(data.counts); setToday(data.today);
  };
  const reload = () => {
    setLoading(true); setError('');
    void load().catch((e) => setError(e instanceof Error ? e.message : '加载失败')).finally(() => setLoading(false));
  };
  useEffect(() => { reload(); }, [filter, dueSoonDays]);

  const changeStatus = async (item: MyTaskItem, status: TaskStatus) => {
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
          {error && <RetryPanel message={error} onRetry={reload} busy={loading} />}
          <div className="segmented" style={{ marginBottom: 14 }}>
            {(Object.keys(LABELS) as MyTaskFilter[]).map((f) => (
              <button key={f} className={filter === f ? 'on' : ''} onClick={() => onFilterChange(f)}>
                {LABELS[f]}（{counts[f] ?? 0}）
              </button>
            ))}
          </div>
          {loading && items.length === 0 ? <LoadingSkeleton lines={4} label="我的任务加载中" />
            : items.length === 0 ? <div className="empty">{error ? '加载失败，请点击上方重试' : '当前筛选下暂无任务'}</div> : (
            <div className="task-list">
              {items.map((t) => (
                <TaskListRow key={`${t.source}:${t.id}`}
                  status={t.status} statuses={statuses} title={t.title}
                  subtitle={`${t.code} · ${t.projectName}`}
                  dueDate={t.dueDate} overdue={!!t.dueDate && t.dueDate < today && t.status !== 'DONE'}
                  statusDisabled={busy === t.id}
                  tag={t.source === 'project' ? t.projectName : undefined}
                  onOpen={() => onOpenTask(t.id, t.source)}
                  onChangeStatus={(next) => void changeStatus(t, next)} />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
