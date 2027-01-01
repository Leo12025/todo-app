import { useEffect, useState } from 'react';
import type { StatusConfig, TaskStatus } from '@shared/types';
import { api } from '../api';
import { OverdueSnoozeActions, postponeOverdueTask } from '../components/OverdueSnoozeActions';
import { LoadingSkeleton, RetryPanel } from '../components/States';
import { TaskListRow } from '../components/TaskListRow';
import { PageMetric, PageShell } from '../components/PageShell';
import { isActiveStatus } from '@shared/status';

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
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [busySnooze, setBusySnooze] = useState('');
  const [loading, setLoading] = useState(true);

  const load = async () => {
    const data = await api.get<{ items: MyTaskItem[]; counts: Record<MyTaskFilter, number>; today: string }>(
      `/tasks/my?filter=${filter}&days=${dueSoonDays}`,
    );
    setItems(data.items); setCounts(data.counts); setToday(data.today);
  };
  const reload = () => {
    setLoading(true); setError(''); setNotice('');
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

  const postpone = async (item: MyTaskItem, days: number) => {
    const key = `${item.source}:${item.id}`;
    setBusySnooze(key); setError(''); setNotice('');
    try {
      const dueDate = await postponeOverdueTask(item, days, today);
      setNotice(`「${item.title}」已改期至 ${dueDate}（${days} 天后处理）`);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : '改期失败'); }
    finally { setBusySnooze(''); }
  };

  return (
    <PageShell title="我的任务" subtitle="跨项目分配给我 + 个人空间 · 与工作台指标同口径">
      <div className="home-metrics">
        <PageMetric label="我的待办" value={counts.open ?? 0} hint="跨项目未完成" tone="blue"
          onClick={() => onFilterChange('open')} />
        <PageMetric label="已逾期" value={counts.overdue ?? 0} hint="建议优先处理" tone="red"
          onClick={() => onFilterChange('overdue')} />
        <PageMetric label={`${dueSoonDays} 天内到期`} value={counts.dueSoon ?? 0} hint="临期提醒" tone="yellow"
          onClick={() => onFilterChange('dueSoon')} />
        <PageMetric label="今日完成" value={counts.doneToday ?? 0} hint="今天已完成" tone="green"
          onClick={() => onFilterChange('doneToday')} />
      </div>
      <div className="page-card">
        <div className="page-card-body">
          {error && <RetryPanel message={error} onRetry={reload} busy={loading} />}
          {notice && <div className="inline-notice" role="status">{notice}</div>}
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
              {items.map((t) => {
                const key = `${t.source}:${t.id}`;
                const overdue = !!t.dueDate && t.dueDate < today && isActiveStatus(t.status, statuses);
                return <TaskListRow key={key}
                  status={t.status} statuses={statuses} title={t.title}
                  subtitle={`${t.code} · ${t.projectName}`}
                  dueDate={t.dueDate} overdue={overdue}
                  statusDisabled={busy === t.id}
                  tag={t.source === 'project' ? t.projectName : undefined}
                  actions={overdue && today ? <OverdueSnoozeActions today={today} busy={busySnooze === key}
                    onPostpone={(days) => void postpone(t, days)} /> : undefined}
                  onOpen={() => onOpenTask(t.id, t.source)}
                  onChangeStatus={(next) => void changeStatus(t, next)}
                  onInactiveStatus={(next) => void changeStatus(t, next)} />;
              })}
            </div>
          )}
        </div>
      </div>
    </PageShell>
  );
}
