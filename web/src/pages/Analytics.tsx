import { useEffect, useId, useRef, useState } from 'react';
import type { Project, Task } from '@shared/types';
import { api } from '../api';
import { useFocusTrap } from '../components/a11y';
import { LoadingSkeleton, RetryPanel } from '../components/States';
import { PageShell } from '../components/PageShell';
import { readPref, writePref } from '../components/userPrefs';
import { STATUS_LABEL } from '../components/StatusSwitcher';

type Stats = {
  total: number;
  byStatus: Record<string, number>;
  completionRate: number;
  overdueCount: number;
  overdueRate: number;
  byAssignee: { id: string; name: string; total: number; done: number; inProgress: number; overdue: number }[];
  trend: { day: string; created: number; completed: number }[];
};

export function StatsPage({ projects, projectId, initialScope = 'mine' }: {
  projects: Project[]; projectId: string; initialScope?: 'mine' | 'all' | 'project';
}) {
  const [scopeMode, setScopeMode] = useState<'mine' | 'all' | 'project'>(
    () => readPref<'mine' | 'all' | 'project'>('xudian_stats_scope', initialScope, ['mine', 'all', 'project']),
  );
  const chooseScope = (mode: 'mine' | 'all' | 'project') => {
    setScopeMode(mode);
    writePref('xudian_stats_scope', mode);
  };
  const [projectScope, setProjectScope] = useState(projectId);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let alive = true;
    const qs = new URLSearchParams({ scope: scopeMode });
    if (scopeMode === 'project' && projectScope) qs.set('projectId', projectScope);
    setLoading(true); setError('');
    api.get<Stats>(`/stats?${qs.toString()}`)
      .then((v) => { if (alive) setStats(v); })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : '统计数据加载失败'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [scopeMode, projectScope, nonce]);
  const reload = () => setNonce((n) => n + 1);

  const scopeActions = <>
    <div className="segmented">
      <button className={scopeMode === 'mine' ? 'on' : ''} onClick={() => chooseScope('mine')}>我的</button>
      <button className={scopeMode === 'all' ? 'on' : ''} onClick={() => chooseScope('all')}>全部项目</button>
      <button className={scopeMode === 'project' ? 'on' : ''} onClick={() => chooseScope('project')}>当前项目</button>
    </div>
    {scopeMode === 'project' && <select className="mini-select" value={projectScope} onChange={(e) => setProjectScope(e.target.value)}>
      {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>}
  </>;

  if (!stats) return (
    <PageShell title="统计看板" subtitle="任务总量、完成率与成员工作量" actions={scopeActions}>
      {error && <RetryPanel message={error} onRetry={reload} busy={loading} />}
      {loading ? <LoadingSkeleton cards lines={4} label="统计加载中" /> : !error && <div className="empty">暂无统计数据</div>}
    </PageShell>
  );

  const statusColors: Record<string, string> = { TODO: '#94A3B8', IN_PROGRESS: '#EAB308', DONE: '#22C55E' };
  const statusLabels: Record<string, string> = { TODO: '待开始', IN_PROGRESS: '进行中', DONE: '已完成' };
  const statusEntries = Object.entries(stats.byStatus);
  const maxTrend = Math.max(1, ...stats.trend.flatMap((d) => [d.created, d.completed]));
  const maxUser = Math.max(1, ...stats.byAssignee.map((u) => u.total));

  return (
    <PageShell title="统计看板" subtitle="任务总量、完成率与成员工作量" actions={scopeActions} className="stats-page">
      {error && <RetryPanel message={error} onRetry={reload} busy={loading} />}

      <div className="stat-cards">
        <div className="stat-card"><div className="stat-num">{stats.total}</div><div className="stat-label">任务总数</div></div>
        <div className="stat-card"><div className="stat-num green">{stats.completionRate}%</div><div className="stat-label">完成率 · {stats.byStatus.DONE ?? 0} 已完成</div></div>
        <div className="stat-card"><div className="stat-num red">{stats.overdueCount}</div><div className="stat-label">逾期任务 · {stats.overdueRate}%</div></div>
        <div className="stat-card"><div className="stat-num blue">{stats.byStatus.IN_PROGRESS ?? 0}</div><div className="stat-label">进行中</div></div>
      </div>

      <div className="stats-grid">
        <div className="stat-panel">
          <h3>状态分布</h3>
          <div className="donut-wrap">
            <div className="donut" style={{ background: conicGradient(statusEntries.map(([k, v]) => ({ value: v, color: statusColors[k] ?? '#ccc' })), stats.total) }}>
              <div className="donut-hole"><strong>{stats.total}</strong><small>任务</small></div>
            </div>
            <div className="legend">
              {statusEntries.map(([k, v]) => <div key={k} className="legend-row"><span className="legend-dot" style={{ background: statusColors[k] ?? '#ccc' }} />{statusLabels[k] ?? k}<strong>{v}</strong></div>)}
            </div>
          </div>
        </div>

        <div className="stat-panel">
          <h3>近 7 天趋势</h3>
          <div className="trend-chart">
            {stats.trend.map((d) => (
              <div key={d.day} className="trend-col">
                <div className="trend-bars">
                  <div className="trend-bar created" style={{ height: `${(d.created / maxTrend) * 100}%` }} title={`新建 ${d.created}`} />
                  <div className="trend-bar completed" style={{ height: `${(d.completed / maxTrend) * 100}%` }} title={`完成 ${d.completed}`} />
                </div>
                <small>{d.day}</small>
              </div>
            ))}
          </div>
          <div className="trend-legend"><span><i className="legend-dot" style={{ background: 'var(--primary)' }} />新建</span><span><i className="legend-dot" style={{ background: '#22C55E' }} />完成</span></div>
        </div>
      </div>

      <div className="stat-panel">
        <h3>成员工作量</h3>
        <div className="workload">
          {stats.byAssignee.map((u) => (
            <div key={u.id} className="workload-row">
              <span className="workload-name">{u.name}</span>
              <div className="workload-track">
                <div className="workload-seg done" style={{ width: `${(u.done / maxUser) * 100}%` }} title={`完成 ${u.done}`} />
                <div className="workload-seg doing" style={{ width: `${(u.inProgress / maxUser) * 100}%` }} title={`进行中 ${u.inProgress}`} />
                <div className="workload-seg todo" style={{ width: `${((u.total - u.done - u.inProgress) / maxUser) * 100}%` }} title={`待开始 ${u.total - u.done - u.inProgress}`} />
              </div>
              <span className="workload-count">{u.total}</span>
              {u.overdue > 0 && <span className="workload-overdue">逾期 {u.overdue}</span>}
            </div>
          ))}
        </div>
      </div>
    </PageShell>
  );
}

function conicGradient(parts: { value: number; color: string }[], total: number): string {
  if (!total) return '#e2e8f0';
  let acc = 0;
  const stops = parts.filter((p) => p.value > 0).map((p) => {
    const start = (acc / total) * 360; acc += p.value;
    const end = (acc / total) * 360;
    return `${p.color} ${start}deg ${end}deg`;
  });
  return `conic-gradient(${stops.join(',')})`;
}

// ---------- 前置任务选择器 ----------
export function DependencyPicker({ task, tasks, onSave, onClose }: {
  task: Task; tasks: Task[]; onSave: (deps: string[]) => void; onClose: () => void;
}) {
  const [selected, setSelected] = useState<string[]>(task.dependsOn ?? []);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true, onClose);
  const candidates = tasks.filter((t) => t.id !== task.id);
  const nameOf = (id: string) => candidates.find((t) => t.id === id)?.title ?? id;
  const toggle = (id: string) => setSelected((s) => s.includes(id) ? s.filter((x) => x !== id) : [...s, id]);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3 id={titleId}>前置任务 · {task.code}</h3><button onClick={onClose}>✕</button></div>
        <div className="modal-body">
          <p className="hint">前置任务全部完成后，此任务才能标记为「已完成」。系统会自动阻止循环依赖。</p>
          {selected.length > 0 && <div className="dep-selected">已选：{selected.map((id) => nameOf(id)).join('、')}</div>}
          <div className="dep-list">
            {candidates.map((t) => (
              <label key={t.id} className="dep-row">
                <input type="checkbox" checked={selected.includes(t.id)} onChange={() => toggle(t.id)} />
                <span className="badge">{t.code}</span>
                <span className="dep-title">{t.title}</span>
                <span className={`dep-status ${t.status}`}>{STATUS_LABEL[t.status] ?? t.status}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="modal-actions"><button onClick={onClose}>取消</button><button className="primary" onClick={() => { onSave(selected); onClose(); }}>确定</button></div>
      </div>
    </div>
  );
}
