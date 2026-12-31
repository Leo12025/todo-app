import { useCallback, useEffect, useMemo, useState } from 'react';
import { addCalendarDays, weekdayIndex } from '@shared/datePhrase';
import type { HomeData, HomeLayout, HomeMetric, HomeNotice, HomeTask } from '@shared/types';
import { api } from '../api';
import { HomeLayoutDialog } from '../components/HomeLayoutDialog';
import { OverdueSnoozeActions, postponeOverdueTask } from '../components/OverdueSnoozeActions';
import { divButton } from '../components/a11y';
import { LoadingSkeleton, RetryPanel } from '../components/States';

const STATUS_LABEL: Record<string, string> = { TODO: '待开始', IN_PROGRESS: '进行中', DONE: '已完成' };
const NOTICE_LABEL: Record<string, string> = {
  ASSIGNED: '指派给你', STATUS_CHANGED: '状态更新', COMMENTED: '新留言',
  MENTIONED: '消息提醒', DIRECT_MESSAGE: '私信提醒', DUE_SOON: '即将到期', OVERDUE: '已逾期',
};
const time = (iso: string) => new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const dayText = (d: string | null) => d ? `${Number(d.slice(5, 7))} 月 ${Number(d.slice(8, 10))} 日` : '无截止日';
const WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日'];
const greeting = () => {
  const h = new Date().getHours();
  return h < 6 ? '凌晨好' : h < 11 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好';
};

export function HomePage({
  name, recentNav = [], onOpenTask, onOpenPersonal, onNavigate, onNewTask, onOpenProject, onOpenCalendar, onOpenNote,
  onOpenMyTasks, onOpenConversation,
}: {
  name: string;
  recentNav?: string[];
  onOpenTask: (id: string) => void;
  onOpenPersonal: () => void;
  onNavigate: (key: 'tasks' | 'inbox' | 'stats' | 'messages' | 'notes' | 'myTasks' | 'calendar' | 'personal' | 'reports' | 'activities') => void;
  onNewTask: () => void;
  onOpenProject: (id: string) => void;
  onOpenCalendar?: (date?: string) => void;
  onOpenNote?: (id: string) => void;
  onOpenMyTasks?: (filter: 'open' | 'overdue' | 'dueSoon' | 'doneToday') => void;
  onOpenConversation?: (id: string) => void;
}) {
  const [data, setData] = useState<HomeData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedScheduleDay, setSelectedScheduleDay] = useState('');
  const [noticeRead, setNoticeRead] = useState<Set<string>>(new Set());
  const [showLayout, setShowLayout] = useState(false);
  const [layoutError, setLayoutError] = useState('');
  const [busySnooze, setBusySnooze] = useState('');
  const [snoozeError, setSnoozeError] = useState('');
  const load = useCallback(async () => {
    setLoading(true); setError('');
    try { setData(await api.get<HomeData>('/home')); }
    catch (e) { setError(e instanceof Error ? e.message : '工作台加载失败'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const weekDays = useMemo(() => data ? Array.from({ length: 7 }, (_, i) => addCalendarDays(data.today, i)) : [], [data?.today]);
  const scheduleByDate = useMemo(() => {
    const map = new Map<string, HomeTask[]>();
    for (const t of data?.schedule ?? []) {
      if (!t.dueDate) continue;
      const list = map.get(t.dueDate) ?? [];
      list.push(t); map.set(t.dueDate, list);
    }
    return map;
  }, [data?.schedule]);

  if (!data) return (
    <div className="page home-page">
      {error && <RetryPanel message={error} onRetry={() => void load()} busy={loading} />}
      {loading ? <LoadingSkeleton cards lines={4} label="工作台加载中" /> : !error && <div className="empty">暂无工作台数据</div>}
    </div>
  );
  const s = data.summary;
  const { layout, source } = data.layout;
  const dateLabel = new Date(`${data.today}T00:00:00`).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  const inSoon = (() => {
    const d = new Date(`${data.today}T00:00:00`);
    d.setDate(d.getDate() + layout.dueSoonDays);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  const headline = s.overdue > 0
    ? `有 ${s.overdue} 项任务已逾期，建议先处理`
    : s.dueSoon > 0 ? `今天有 ${s.mine} 项待办，其中 ${s.dueSoon} 项即将到期`
      : s.mine > 0 ? `今天有 ${s.mine} 项待办，按节奏推进就好` : '当前没有待办，今天很轻松';

  const openNotice = (n: HomeNotice) => {
    setNoticeRead((xs) => new Set(xs).add(n.id));
    api.patch(`/inbox/${n.id}/read`, {}).catch(() => {});
    if (n.conversationId && onOpenConversation) onOpenConversation(n.conversationId);
    else if (n.taskId) onOpenTask(n.taskId);
  };

  const postponeOverdue = async (t: HomeTask, days: number) => {
    setBusySnooze(`${t.source ?? 'project'}:${t.id}`); setSnoozeError('');
    try {
      await postponeOverdueTask(t, days, data.today);
      await load();
    } catch (e) { setSnoozeError(e instanceof Error ? e.message : '改期失败'); }
    finally { setBusySnooze(''); }
  };

  const metricDefs: Record<HomeMetric, { label: string; value: string; hint: string; cls: string; go: () => void }> = {
    mine: { label: '我的待办', value: String(s.mine), hint: '跨项目未完成', cls: s.mine ? ' blue' : '', go: () => onOpenMyTasks?.('open') },
    overdue: { label: '已逾期', value: String(s.overdue), hint: s.overdue ? '建议优先处理' : '没有逾期任务', cls: s.overdue ? ' red' : '', go: () => onOpenMyTasks?.('overdue') },
    dueSoon: { label: `${layout.dueSoonDays} 天内到期`, value: String(s.dueSoon), hint: '临期提醒', cls: s.dueSoon ? ' yellow' : '', go: () => onOpenMyTasks?.('dueSoon') },
    doneToday: { label: '今日完成', value: String(s.doneToday), hint: `我的完成率 ${s.completionRate}%`, cls: ' green', go: () => onOpenMyTasks?.('doneToday') },
    unread: { label: '未读提醒', value: String(s.unread), hint: '消息中心', cls: '', go: () => onNavigate('inbox') },
    completionRate: { label: '完成率', value: `${s.completionRate}%`, hint: '我的任务完成率', cls: ' green', go: () => onNavigate('stats') },
  };

  const has = (m: string) => layout.modules.includes(m as never);
  const rank = (m: string) => layout.modules.indexOf(m as never);
  const recentSet = new Set(recentNav.slice(0, 3).map((k) => k === 'messages' ? 'inbox' : k));
  const shortcuts = [
    { key: 'myTasks', label: '我的任务', icon: '☑', go: () => onOpenMyTasks?.('open') },
    { key: 'calendar', label: '日历', icon: '▦', go: () => onOpenCalendar?.() },
    { key: 'personal', label: '个人空间', icon: '✎', go: onOpenPersonal },
    { key: 'notes', label: '笔记', icon: '▤', go: () => onNavigate('notes') },
    { key: 'inbox', label: '消息', icon: '▣', badge: s.unread, go: () => onNavigate('inbox') },
    { key: 'stats', label: '统计看板', icon: '◔', go: () => onNavigate('stats') },
    { key: 'reports', label: '报告中心', icon: '≡', go: () => onNavigate('reports') },
    { key: 'activities', label: '操作记录', icon: '◷', go: () => onNavigate('activities') },
  ];
  const activeScheduleDay = (selectedScheduleDay && weekDays.includes(selectedScheduleDay)) ? selectedScheduleDay : data.today;
  const activeScheduleList = scheduleByDate.get(activeScheduleDay) ?? [];

  const leftModules = (['metrics', 'attention', 'schedule'] as const).filter(has).sort((a, b) => rank(a) - rank(b));
  const rightModules = (['notices', 'projectLoad', 'recent'] as const).filter(has).sort((a, b) => rank(a) - rank(b));

  const saveLayout = async (next: HomeLayout) => {
    try {
      await api.patch('/home/layout', next);
      setData(await api.get<HomeData>('/home'));
      setLayoutError('');
      setShowLayout(false);
    } catch (e) { setLayoutError(e instanceof Error ? e.message : '保存布局失败'); }
  };
  const resetLayout = async () => {
    try {
      await api.post('/home/layout/reset', {});
      setData(await api.get<HomeData>('/home'));
      setLayoutError('');
      setShowLayout(false);
    } catch (e) { setLayoutError(e instanceof Error ? e.message : '重置布局失败'); }
  };

  const renderModule = (mod: string) => {
    if (mod === 'metrics') return (
      <div key="metrics" className="home-metrics">
        {layout.metrics.map((m) => {
          const d = metricDefs[m];
          return d ? <button key={m} className={`home-metric${d.cls}`} onClick={d.go}>
            <span className="metric-label">{d.label}</span><strong>{d.value}</strong><small>{d.hint}</small>
          </button> : null;
        })}
      </div>
    );
    if (mod === 'attention') return (
      <section key="attention" className="page-card home-attention">
        <div className="page-card-head">
          <h2>需要关注</h2>
          <span className="home-head-hint">按紧急度排序 · 最多 {layout.attentionLimit} 条</span>
          <button className="link-btn" onClick={() => onOpenMyTasks?.('open')}>查看全部 ›</button>
        </div>
        <div className="page-card-body">
          {snoozeError && <div className="inline-error">{snoozeError}</div>}
          {data.attention.length === 0 ? <div className="empty">暂无待办任务</div> : data.attention.map((t) => {
            const key = `${t.source ?? 'project'}:${t.id}`;
            const overdue = !!t.dueDate && t.dueDate < data.today;
            const soon = !!t.dueDate && t.dueDate >= data.today && t.dueDate <= inSoon;
            return (
              <div key={key} className={`home-task${overdue ? ' overdue' : ''}`}>
                <span className={`state-mark ${t.status}`} />
                <div className="home-task-main"
                  {...divButton(() => t.source === 'personal' ? onOpenPersonal() : onOpenTask(t.id), `打开任务 ${t.title}`)}>
                  <strong>{t.title}</strong>
                  <small>{t.code} · {t.projectName} · {STATUS_LABEL[t.status] ?? t.status}</small>
                </div>
                {(overdue || soon) && <span className={`badge ${overdue ? 'badge-overdue' : 'badge-due_soon'}`}>{overdue ? '已逾期' : '临期'}</span>}
                <time className={overdue ? 'overdue' : ''}>{dayText(t.dueDate)}</time>
                {overdue && <OverdueSnoozeActions today={data.today} busy={busySnooze === key}
                  onPostpone={(days) => void postponeOverdue(t, days)} />}
              </div>
            );
          })}
        </div>
      </section>
    );
    if (mod === 'schedule') return (
      <section key="schedule" className="page-card home-schedule">
        <div className="page-card-head">
          <h2>本周排期</h2>
          <span className="home-head-hint">今日起 7 天 · 我的任务</span>
          <button className="link-btn" onClick={() => onOpenCalendar?.(activeScheduleDay)}>打开日历 ›</button>
        </div>
        <div className="page-card-body">
          <div className="home-schedule-days">
            {weekDays.map((d) => {
              const list = scheduleByDate.get(d) ?? [];
              return (
                <button key={d} className={`home-schedule-day${d === data.today ? ' today' : ''}${d === activeScheduleDay ? ' active' : ''}`}
                  onClick={() => setSelectedScheduleDay(d)} title={`${d} · ${list.length} 项`}>
                  <small>周{WEEK_LABELS[weekdayIndex(d)]}</small>
                  <strong>{Number(d.slice(8, 10))}</strong>
                  <span className="home-schedule-count">{list.length || '·'}</span>
                  <div className="home-schedule-dots">
                    {list.slice(0, 3).map((t, i) => <i key={i} className={`st-${t.status.toLowerCase()}`} />)}
                  </div>
                </button>
              );
            })}
          </div>
          <div className="home-schedule-list">
            {activeScheduleList.length ? activeScheduleList.map((t) => (
              <div key={`${t.source ?? 'project'}:${t.id}`} className="home-task"
                {...divButton(() => t.source === 'personal' ? onOpenPersonal() : onOpenTask(t.id), `打开任务 ${t.title}`)}>
                <span className={`state-mark ${t.status}`} />
                <div className="home-task-main">
                  <strong>{t.title}</strong>
                  <small>{t.code} · {t.projectName} · {STATUS_LABEL[t.status] ?? t.status}</small>
                </div>
                {t.dueDate && t.dueDate < data.today && <span className="badge badge-overdue">已逾期</span>}
              </div>
            )) : <div className="empty">当天暂无排期</div>}
          </div>
        </div>
      </section>
    );
    if (mod === 'notes') return (
      <section key="notes" className="page-card home-notes">
        <div className="page-card-head"><h2>最近笔记</h2><button className="link-btn" onClick={() => onNavigate('notes')}>全部笔记 ›</button></div>
        <div className="page-card-body">
          {!data.recentNotes?.length ? <div className="empty">暂无笔记</div> : data.recentNotes.map((n) => (
            <div key={n.id} className="home-task" {...divButton(() => onOpenNote?.(n.id), `打开笔记 ${n.title}`)}>
              <div className="home-task-main"><strong>{n.pinned ? '📌 ' : ''}{n.title}</strong>
                <small>{n.projectName ?? '个人空间'} · {n.authorName ?? ''} · {time(n.updatedAt)}</small></div>
            </div>
          ))}
        </div>
      </section>
    );
    if (mod === 'notices') return (
      <section key="notices" className="page-card">
        <div className="page-card-head">
          <h2>提醒与消息</h2>
          <span className="home-head-hint">消息中心 {s.unread} 条未读</span>
          <button className="link-btn" onClick={() => onNavigate('inbox')}>消息中心 ›</button>
        </div>
        <div className="page-card-body">
          {data.notices.filter((n) => !noticeRead.has(n.id)).length === 0
            ? <div className="empty">暂无未读提醒</div>
            : data.notices.filter((n) => !noticeRead.has(n.id)).map((n) => (
              <div key={n.id} className="home-notice" {...divButton(() => openNotice(n), `查看提醒 ${n.title}`)}>
                <span className={`badge badge-${n.type.toLowerCase()}`}>{NOTICE_LABEL[n.type] ?? n.type}</span>
                <div className="home-task-main"><strong>{n.title}</strong><small>{n.code ? `${n.code} · ` : ''}{time(n.createdAt)}</small></div>
              </div>
            ))}
        </div>
      </section>
    );
    if (mod === 'projectLoad') return (
      <section key="projectLoad" className="page-card">
        <div className="page-card-head">
          <h2>项目负载</h2>
          <span className="home-head-hint">我的任务</span>
        </div>
        <div className="page-card-body">
          {data.projectLoad.length === 0 ? <div className="empty">暂无项目</div> : data.projectLoad.map((p) => (
            <div key={p.id} className="home-load" {...divButton(() => onOpenProject(p.id), `打开项目 ${p.name}`)}>
              <div className="home-load-top"><strong>{p.name}</strong><span>{p.open} / {p.total} 未完成</span></div>
              <div className="ov-progress"><i style={{ width: `${p.total ? Math.round((p.total - p.open) / p.total * 100) : 0}%` }} /></div>
            </div>
          ))}
        </div>
      </section>
    );
    if (mod === 'recent') return (
      <section key="recent" className="page-card">
        <div className="page-card-head"><h2>最近动态</h2><button className="link-btn" onClick={() => onNavigate('messages')}>会话 ›</button></div>
        <div className="page-card-body">
          {data.recent.length === 0 ? <div className="empty">暂无动态</div> : data.recent.map((a) => (
            <div key={a.id} className={`home-activity${a.taskId ? ' clickable-row' : ''}`}
              {...(a.taskId ? divButton(() => { if (a.taskId) onOpenTask(a.taskId); }, '打开相关任务') : {})}>
              <div className="avatar sm">{a.actorName.slice(0, 1)}</div>
              <div className="home-task-main"><strong>{a.actorName}</strong> {a.description}<small>{a.projectName} · {time(a.createdAt)}</small></div>
            </div>
          ))}
        </div>
      </section>
    );
    return null;
  };

  return (
    <div className="page home-page">
      <div className="home-hero">
        <div>
          <div className="home-greeting">{greeting()}，{name}</div>
          <h1>{headline}</h1>
          <div className="home-date">{dateLabel} · 数据更新于 {time(data.generatedAt)}{source === 'custom' ? ' · 个人布局' : ''}</div>
        </div>
        <div className="home-actions">
          {layout.showActions && <>
            <button className="primary" onClick={onNewTask}>+ 新建任务</button>
            <button onClick={() => onNavigate('stats')}>统计看板</button>
            <button onClick={() => onNavigate('tasks')}>项目任务</button>
          </>}
          <button className="link-btn" onClick={() => setShowLayout(true)}>自定义显示</button>
        </div>
      </div>
      {layoutError && <div className="inline-error">{layoutError}</div>}
      {error && <RetryPanel message={error} onRetry={() => void load()} busy={loading} />}

      <div className="home-shortcuts" aria-label="功能快捷入口">
        {shortcuts.map((sc) => (
          <button key={sc.key} className={`home-shortcut${recentSet.has(sc.key) ? ' recent' : ''}`} onClick={sc.go}>
            <span className="home-shortcut-icon" aria-hidden="true">{sc.icon}</span>
            <span className="home-shortcut-label">{sc.label}</span>
            {!!sc.badge && <span className="home-shortcut-badge">{sc.badge > 99 ? '99+' : sc.badge}</span>}
            {recentSet.has(sc.key) && <span className="home-shortcut-recent">最近</span>}
          </button>
        ))}
      </div>

      <div className="home-grid">
        <div className="home-main-col">{leftModules.map(renderModule)}</div>
        <div className="home-side">{rightModules.map(renderModule)}</div>
      </div>
      {showLayout && <HomeLayoutDialog layout={layout} source={source} onSave={saveLayout} onReset={resetLayout} onClose={() => setShowLayout(false)} />}
    </div>
  );
}
