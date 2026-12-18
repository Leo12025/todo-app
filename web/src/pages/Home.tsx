import { useEffect, useState } from 'react';
import type { HomeData } from '@shared/types';
import { api } from '../api';

const STATUS_LABEL: Record<string, string> = { TODO: '待开始', IN_PROGRESS: '进行中', DONE: '已完成' };
const NOTICE_LABEL: Record<string, string> = {
  ASSIGNED: '指派给你', STATUS_CHANGED: '状态更新', COMMENTED: '新留言',
  MENTIONED: '消息提醒', DUE_SOON: '即将到期', OVERDUE: '已逾期',
};
const time = (iso: string) => new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const dayText = (d: string | null) => d ? `${Number(d.slice(5, 7))} 月 ${Number(d.slice(8, 10))} 日` : '无截止日';
// 本地日历日加减，避免 toISOString() 转 UTC 导致日期回退一天
const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const greeting = () => {
  const h = new Date().getHours();
  return h < 6 ? '凌晨好' : h < 11 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好';
};

export function HomePage({
  name, onOpenTask, onNavigate, onNewTask, onOpenProject,
}: {
  name: string;
  onOpenTask: (id: string) => void;
  onNavigate: (key: 'tasks' | 'inbox' | 'stats' | 'messages') => void;
  onNewTask: () => void;
  onOpenProject: (id: string) => void;
}) {
  const [data, setData] = useState<HomeData | null>(null);
  const [noticeRead, setNoticeRead] = useState<Set<string>>(new Set());
  useEffect(() => { api.get<HomeData>('/home').then(setData).catch(() => setData(null)); }, []);

  if (!data) return <div className="page home-page"><div className="empty">工作台加载中…</div></div>;
  const s = data.summary;
  const dateLabel = new Date(`${data.today}T00:00:00`).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  const in3days = addDays(data.today, 3);
  const headline = s.overdue > 0
    ? `有 ${s.overdue} 项任务已逾期，建议先处理`
    : s.dueSoon > 0 ? `今天有 ${s.mine} 项待办，其中 ${s.dueSoon} 项即将到期`
      : s.mine > 0 ? `今天有 ${s.mine} 项待办，按节奏推进就好` : '当前没有待办，今天很轻松';

  const openNotice = (id: string, taskId?: string) => {
    setNoticeRead((xs) => new Set(xs).add(id));
    api.patch(`/inbox/${id}/read`, {}).catch(() => {});
    if (taskId) onOpenTask(taskId);
  };

  return (
    <div className="page home-page">
      <div className="home-hero">
        <div>
          <div className="home-greeting">{greeting()}，{name}</div>
          <h1>{headline}</h1>
          <div className="home-date">{dateLabel} · 数据更新于 {time(data.generatedAt)}</div>
        </div>
        <div className="home-actions">
          <button className="primary" onClick={onNewTask}>+ 新建任务</button>
          <button onClick={() => onNavigate('stats')}>统计看板</button>
          <button onClick={() => onNavigate('tasks')}>项目任务</button>
        </div>
      </div>

      <div className="home-metrics">
        <button className={`home-metric${s.mine ? ' blue' : ''}`} onClick={() => onNavigate('tasks')}>
          <span className="metric-label">我的待办</span><strong>{s.mine}</strong><small>跨项目未完成</small>
        </button>
        <button className={`home-metric${s.overdue ? ' red' : ''}`} onClick={() => onNavigate('tasks')}>
          <span className="metric-label">已逾期</span><strong>{s.overdue}</strong><small>{s.overdue ? '建议优先处理' : '没有逾期任务'}</small>
        </button>
        <button className={`home-metric${s.dueSoon ? ' yellow' : ''}`} onClick={() => onNavigate('tasks')}>
          <span className="metric-label">3 天内到期</span><strong>{s.dueSoon}</strong><small>临期提醒</small>
        </button>
        <button className="home-metric green" onClick={() => onNavigate('stats')}>
          <span className="metric-label">今日完成</span><strong>{s.doneToday}</strong><small>我的完成率 {s.completionRate}%</small>
        </button>
      </div>

      <div className="home-grid">
        <section className="page-card home-attention">
          <div className="page-card-head">
            <h2>需要关注</h2>
            <span className="home-head-hint">按紧急度排序 · 最多 8 条</span>
            <button className="link-btn" onClick={() => onNavigate('tasks')}>查看全部 ›</button>
          </div>
          <div className="page-card-body">
            {data.attention.length === 0 ? <div className="empty">暂无待办任务</div> : data.attention.map((t) => {
              const overdue = !!t.dueDate && t.dueDate < data.today;
              const soon = !!t.dueDate && t.dueDate >= data.today && t.dueDate <= in3days;
              return (
                <div key={t.id} className="home-task" onClick={() => onOpenTask(t.id)}>
                  <span className={`state-mark ${t.status}`} />
                  <div className="home-task-main">
                    <strong>{t.title}</strong>
                    <small>{t.code} · {t.projectName} · {STATUS_LABEL[t.status] ?? t.status}</small>
                  </div>
                  {(overdue || soon) && <span className={`badge ${overdue ? 'badge-overdue' : 'badge-due_soon'}`}>{overdue ? '已逾期' : '临期'}</span>}
                  <time className={overdue ? 'overdue' : ''}>{dayText(t.dueDate)}</time>
                </div>
              );
            })}
          </div>
        </section>

        <div className="home-side">
          <section className="page-card">
            <div className="page-card-head">
              <h2>提醒与消息</h2>
              <span className="home-head-hint">{s.unread} 条未读</span>
              <button className="link-btn" onClick={() => onNavigate('inbox')}>收件箱 ›</button>
            </div>
            <div className="page-card-body">
              {data.notices.filter((n) => !noticeRead.has(n.id)).length === 0
                ? <div className="empty">暂无未读提醒</div>
                : data.notices.filter((n) => !noticeRead.has(n.id)).map((n) => (
                  <div key={n.id} className="home-notice" onClick={() => openNotice(n.id, n.taskId)}>
                    <span className={`badge badge-${n.type.toLowerCase()}`}>{NOTICE_LABEL[n.type] ?? n.type}</span>
                    <div className="home-task-main"><strong>{n.title}</strong><small>{n.code ? `${n.code} · ` : ''}{time(n.createdAt)}</small></div>
                  </div>
                ))}
            </div>
          </section>

          <section className="page-card">
            <div className="page-card-head">
              <h2>项目负载</h2>
              <span className="home-head-hint">我的任务</span>
            </div>
            <div className="page-card-body">
              {data.projectLoad.length === 0 ? <div className="empty">暂无项目</div> : data.projectLoad.map((p) => (
                <div key={p.id} className="home-load" onClick={() => onOpenProject(p.id)}>
                  <div className="home-load-top"><strong>{p.name}</strong><span>{p.open} / {p.total} 未完成</span></div>
                  <div className="ov-progress"><i style={{ width: `${p.total ? Math.round((p.total - p.open) / p.total * 100) : 0}%` }} /></div>
                </div>
              ))}
            </div>
          </section>

          <section className="page-card">
            <div className="page-card-head"><h2>最近动态</h2><button className="link-btn" onClick={() => onNavigate('messages')}>私信 ›</button></div>
            <div className="page-card-body">
              {data.recent.length === 0 ? <div className="empty">暂无动态</div> : data.recent.map((a) => (
                <div key={a.id} className={`home-activity${a.taskId ? ' clickable-row' : ''}`} onClick={() => a.taskId && onOpenTask(a.taskId)}>
                  <div className="avatar sm">{a.actorName.slice(0, 1)}</div>
                  <div className="home-task-main"><strong>{a.actorName}</strong> {a.description}<small>{a.projectName} · {time(a.createdAt)}</small></div>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
