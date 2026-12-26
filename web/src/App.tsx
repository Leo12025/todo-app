import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { AppConfig, Attachment, Comment, HomeTask, Project, ProjectCollection, ProjectRecord, StatusConfig, Tag, TagGroup, Task, TaskSet, TaskStatus, UnreadSummary, User } from '@shared/types';
import { api } from './api';
import { ActivitiesPage, MessageCenterPage, ConfigPage, type MessageCenterTab } from './pages/Pages';
import { StatsPage, DependencyPicker } from './pages/Analytics';
import { ReportsPage } from './pages/Reports';
import { NotesPage } from './pages/Notes';
import { MyTasksPage, type MyTaskFilter } from './pages/MyTasks';
import { ProjectsPage, UsersPage } from './pages/Admin';
import { PersonalPage } from './pages/Personal';
import { LoginPage, BindPage, type MeUser } from './pages/Auth';
import { BrandLogo } from './components/BrandLogo';
import { HomePage } from './pages/Home';
import { ProjectHubPage } from './pages/ProjectHub';
import Annotator from './components/Annotator';
import { shiftCalendarMonth } from '@shared/datePhrase';
import { makeSubtaskId, normalizeSubtasks, subtaskStats } from '@shared/subtasks';
import type { Subtask } from '@shared/types';
import { Kanban, CalendarView, type CalendarTask,
  BatchBar, TemplatesPanel, ArchivePanel, GlobalSearch, NewTaskDialog, TaskSetsPanel, useBusinessToday } from './components/Views';
import { TagPicker } from './components/TagPicker';
import { ProfileDialog } from './components/ProfileDialog';
import { EventRecordDialog } from './components/EventRecordDialog';
import { ProjectDialog } from './components/ProjectDialog';
import { StatusSwitcher, StatusQuickButton, StatusConfirmDialog, STATUS_LABEL, needsStatusConfirm, statusLabel } from './components/StatusSwitcher';

type NavKey = 'home' | 'tasks' | 'calendar' | 'myTasks' | 'personal' | 'notes' | 'inbox' | 'messages' | 'activities' | 'stats' | 'reports' | 'projects' | 'users' | 'config';
const NAV_KEYS: NavKey[] = ['home', 'tasks', 'calendar', 'myTasks', 'personal', 'notes', 'inbox', 'messages', 'activities', 'stats', 'reports', 'projects', 'users', 'config'];
const ADMIN_NAV_KEYS: NavKey[] = ['projects', 'users', 'config'];

// 轻量埋点：失败静默，不影响主流程
function track(event: string, payload?: Record<string, unknown>) {
  api.post('/telemetry', { event, payload }).catch(() => {});
}

function Avatar({ name, small }: { name?: string; small?: boolean }) {
  return <div className={`avatar${small ? ' sm' : ''}`}>{name?.slice(0, 1) ?? '?'}</div>;
}

function formatDate(date: string | null) {
  if (!date) return '—';
  const [, m, d] = date.split('-');
  return `${Number(m)} 月 ${Number(d)} 日`;
}

// 由品牌主题色推导出浅色背景，保持 CSS 变量与设置页一致
function softColor(hex: string) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!m) return '#EFF6FF';
  const n = parseInt(m[1], 16);
  const c = (v: number) => Math.round(v * 0.1 + 255 * 0.9);
  return `rgb(${c((n >> 16) & 255)}, ${c((n >> 8) & 255)}, ${c(n & 255)})`;
}

function isOverdue(date: string | null, status: TaskStatus) {
  if (!date || status === 'DONE') return false;
  return new Date(`${date}T23:59:59`).getTime() < Date.now();
}

// 企业微信内置浏览器（桌面端 / 移动端 UA 均含 wxwork）
function isWeComBrowser() {
  return /wxwork/i.test(navigator.userAgent);
}

function autoLoginFlags() {
  try {
    return {
      skip: sessionStorage.getItem('wecom_auto_skip') === '1',
      attempted: sessionStorage.getItem('wecom_auto_attempted') === '1',
      setSkip: (v: boolean) => v ? sessionStorage.setItem('wecom_auto_skip', '1') : sessionStorage.removeItem('wecom_auto_skip'),
      setAttempted: (v: boolean) => v ? sessionStorage.setItem('wecom_auto_attempted', '1') : sessionStorage.removeItem('wecom_auto_attempted'),
    };
  } catch {
    return { skip: false, attempted: false, setSkip: () => {}, setAttempted: () => {} };
  }
}

function shouldTryWeComAutoLogin() {
  if (!isWeComBrowser()) return false;
  const qs = new URLSearchParams(location.search);
  if (qs.has('error') || qs.has('logout') || qs.get('auto') === '0') return false;
  const flags = autoLoginFlags();
  return !flags.skip && !flags.attempted;
}

// 距今天数内的未完成任务（不含已逾期）
function isDueWithin(date: string | null, status: TaskStatus, days: number) {
  if (!date || status === 'DONE') return false;
  const left = new Date(`${date}T23:59:59`).getTime() - Date.now();
  return left >= 0 && left <= days * 86400000;
}

type QuickFilter = 'all' | 'todo' | 'overdue' | 'dueSoon';
const NO_STATUS_OPTIONS: StatusConfig[] = [];

function timeOf(iso: string) {
  return new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

export default function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [collections, setCollections] = useState<ProjectCollection[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [projectId, setProjectId] = useState('');
  const projectIdRef = useRef('');
  projectIdRef.current = projectId;
  // /tasks 为项目中心，/tasks/:id 为具体项目；空串表示停留在项目中心
  const [taskRouteId, setTaskRouteId] = useState('');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [taskSets, setTaskSets] = useState<TaskSet[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const selectedIdRef = useRef('');
  selectedIdRef.current = selectedId;
  const [comments, setComments] = useState<Comment[]>([]);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [tab, setTab] = useState<'comments' | 'activity'>('comments');
  const [activities, setActivities] = useState<{ id: string; type: string; payload: Record<string, unknown>; createdAt: string; actorId: string }[]>([]);
  const [query, setQuery] = useState('');
  const [quickFilter, setQuickFilter] = useState<QuickFilter>('all');
  const [showDone, setShowDone] = useState(true);
  const [showTodo, setShowTodo] = useState(true);
  const [picker, setPicker] = useState<'assignee' | 'taskSet' | null>(null);
  const [draftAssignee, setDraftAssignee] = useState('');
  const [draftTaskSet, setDraftTaskSet] = useState<string>('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [nav, setNav] = useState<NavKey>('tasks');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [viewMode, setViewMode] = useState<'list' | 'kanban' | 'calendar' | 'notes'>('list');
  const [kanbanBy, setKanbanBy] = useState<'status' | 'taskSet'>('status');
  const [calendarMode, setCalendarMode] = useState<'month' | 'week'>('month');
  const businessTodayStr = useBusinessToday();
  const [calendarCursor, setCalendarCursor] = useState('');
  const [showMyCalendar, setShowMyCalendar] = useState(() => {
    try { return localStorage.getItem('xudian_calendar_show_my') === '1'; } catch { return false; }
  });
  const [myCalendarTasks, setMyCalendarTasks] = useState<HomeTask[]>([]);
  const [newTaskDueDate, setNewTaskDueDate] = useState<string | undefined>(undefined);
  const [personalFocusId, setPersonalFocusId] = useState('');
  const [noteFocusId, setNoteFocusId] = useState('');
  const [relatedNotes, setRelatedNotes] = useState<import('@shared/types').Note[]>([]);
  const [noteCounts, setNoteCounts] = useState<Record<string, number>>({});
  const [selectedRows, setSelectedRows] = useState<Set<string>>(new Set());
  const [batchConfirm, setBatchConfirm] = useState<{ count: number; backward: number; target: string; run: () => void } | null>(null);
  const [annotating, setAnnotating] = useState<Attachment | null>(null);
  const [showTemplates, setShowTemplates] = useState(false);
  const [showTaskSets, setShowTaskSets] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [showDeps, setShowDeps] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [showNewTask, setShowNewTask] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [mobileMore, setMobileMore] = useState(false);
  const [me, setMe] = useState<MeUser | null>(null);
  const meRef = useRef<MeUser | null>(null);
  meRef.current = me;
  const [authChecked, setAuthChecked] = useState(false);
  const [autoLoginPending, setAutoLoginPending] = useState(false);
  const [cardBusy, setCardBusy] = useState(false);
  const [tagGroups, setTagGroups] = useState<TagGroup[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [tagFilterOpen, setTagFilterOpen] = useState(false);
  const [detailTagOpen, setDetailTagOpen] = useState(false);
  const [recordProject, setRecordProject] = useState<Project | null>(null);
  const [recordList, setRecordList] = useState<ProjectRecord[]>([]);
  const [recordFocusVersion, setRecordFocusVersion] = useState(0);
  const [showProjectSettings, setShowProjectSettings] = useState(false);
  const [myTaskFilter, setMyTaskFilter] = useState<MyTaskFilter>('open');
  const [homeDueSoonDays, setHomeDueSoonDays] = useState(3);
  const [aiSuggestions, setAiSuggestions] = useState<{ title: string; hint?: string }[] | null>(null);
  const [aiPicked, setAiPicked] = useState<Set<number>>(new Set());
  const [aiBusy, setAiBusy] = useState(false);
  const [suggestionSource, setSuggestionSource] = useState<'ai' | 'rule'>('ai');
  const [subtaskDraft, setSubtaskDraft] = useState('');
  // 消息中心：统一未读口径与跨 Tab 的会话深链
  const [unread, setUnread] = useState<UnreadSummary>({ notices: 0, chats: 0, total: 0 });
  const [centerConversation, setCenterConversation] = useState('');
  const selectedTagIdsRef = useRef<string[]>([]);
  selectedTagIdsRef.current = selectedTagIds;

  const tasksReqRef = useRef(0);
  const loadTasks = async (id: string) => {
    const token = ++tasksReqRef.current;
    const tf = selectedTagIdsRef.current;
    const qs = `sort=dueDate${tf.length ? `&tagIds=${tf.join(',')}` : ''}`;
    const [list, sets, noteData] = await Promise.all([
      api.get<Task[]>(`/projects/${id}/tasks?${qs}`),
      api.get<TaskSet[]>(`/projects/${id}/tasksets`),
      api.get<{ counts: Record<string, number> }>(`/notes/counts?projectId=${id}`).catch(() => ({ counts: {} })),
    ]);
    // 快速切换项目/筛选时，过期响应不得覆盖当前项目列表
    if (token !== tasksReqRef.current) return list;
    setTasks(list); setTaskSets(sets); setNoteCounts(noteData.counts ?? {});
    return list;
  };

  const reloadBase = async () => {
    const [p, col, u, c, tg, ts, homeLayout, unreadSummary] = await Promise.all([
      api.get<Project[]>('/projects'),
      api.get<ProjectCollection[]>('/collections'),
      api.get<User[]>('/users'),
      api.get<AppConfig>('/config'),
      api.get<TagGroup[]>('/tag-groups'),
      api.get<Tag[]>('/tags'),
      api.get<{ layout: { dueSoonDays: number } }>('/home/layout').catch(() => ({ layout: { dueSoonDays: 3 } })),
      api.get<UnreadSummary>('/message-center/unread').catch(() => ({ notices: 0, chats: 0, total: 0 })),
    ]);
    setProjects(p); setCollections(col); setUsers(u); setConfig(c); setTagGroups(tg); setTags(ts);
    setUnread(unreadSummary);
    setHomeDueSoonDays(homeLayout?.layout?.dueSoonDays ?? 3);
    return p;
  };

  const refreshUnread = () => {
    api.get<UnreadSummary>('/message-center/unread').then(setUnread).catch(() => {});
  };

  const [route, setRoute] = useState(location.pathname);
  useEffect(() => {
    const onPop = () => {
      setRoute(location.pathname);
      const seg = location.pathname.split('/').filter(Boolean);
      const key = (seg[0] || 'home') as NavKey;
      if (ADMIN_NAV_KEYS.includes(key) && meRef.current?.role !== 'admin') {
        setNav('tasks'); go('/tasks', true); return;
      }
      if (NAV_KEYS.includes(key)) setNav(key);
      if (key === 'messages') setCenterConversation(new URLSearchParams(location.search).get('conversation') ?? '');
      if (key === 'tasks') {
        setTaskRouteId(seg[1] ?? '');
        // 前进/后退到其他项目时，任务数据与当前项目要一起同步
        if (seg[1]) { setProjectId(seg[1]); setSelectedId(''); loadTasks(seg[1]).catch(() => {}); }
        if (applyCalendarDeepLink(new URLSearchParams(location.search))) {
          setNav('calendar'); setTaskRouteId(''); go('/calendar', true);
        }
      }
      if (key === 'calendar') {
        setTaskRouteId('');
        applyCalendarDeepLink(new URLSearchParams(location.search));
      }
    };
    window.addEventListener('popstate', onPop);
    const onExpired = () => { setMe(null); setTaskRouteId(''); setSelectedId(''); go('/login', true); };
    window.addEventListener('auth:expired', onExpired);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('auth:expired', onExpired);
    };
  }, []);
  const go = (path: string, replace = false) => {
    if (replace) history.replaceState({}, '', path); else history.pushState({}, '', path);
    setRoute(path);
  };
  const navigate = (key: NavKey) => {
    setNav(key);
    if (key === 'tasks' || key === 'calendar') setTaskRouteId('');
    if (key === 'messages') setCenterConversation('');
    go(key === 'home' ? '/' : `/${key}`);
  };

  // 消息中心两个 Tab 复用 /inbox 与 /messages 深链，手动切换时不带会话参数
  const changeCenterTab = (tab: MessageCenterTab) => {
    if (tab === 'chats') setCenterConversation('');
    navigate(tab === 'notices' ? 'inbox' : 'messages');
  };

  const openMyTasks = (filter: MyTaskFilter = 'open') => {
    setMyTaskFilter(filter); navigate('myTasks');
  };

  // 日历深链：?view=calendar&date=YYYY-MM-DD 定位到独立日历页周视图（兼容旧 /tasks 深链）
  const applyCalendarDeepLink = (qs: URLSearchParams): boolean => {
    if (qs.get('view') !== 'calendar') return false;
    const date = qs.get('date') ?? '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    setViewMode('calendar'); setCalendarMode('week'); setCalendarCursor(date);
    return true;
  };
  const openCalendarFromHome = (date?: string) => {
    const target = date && /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? date : (businessTodayStr || calendarCursor || new Date().toISOString().slice(0, 10));
    setViewMode('calendar'); setCalendarMode('week'); setCalendarCursor(target);
    setNav('calendar'); setTaskRouteId('');
    go(`/calendar?view=calendar&date=${target}`);
  };

  const enterApp = async (u: MeUser, replace = false) => {
    // 保留当前业务路径，刷新 /tasks/p-xxx 时仍停在对应项目
    const seg = location.pathname.split('/').filter(Boolean);
    const key = (seg[0] || 'home') as NavKey;
    const adminOnly = ADMIN_NAV_KEYS.includes(key);
    const valid = NAV_KEYS.includes(key) && !(adminOnly && u.role !== 'admin');
    const qs = new URLSearchParams(location.search);
    if (qs.get('error')) { setError(qs.get('error')!); autoLoginFlags().setSkip(true); }
    if (qs.get('ok')) setNotice(qs.get('ok')!);
    if (qs.has('error') || qs.has('ok')) history.replaceState({}, '', location.pathname);
    const flags = autoLoginFlags();
    flags.setAttempted(false);
    if (!qs.get('error')) flags.setSkip(false);
    setMe(u);
    setNav(valid ? key : 'home');
    setTaskRouteId(key === 'tasks' ? (seg[1] ?? '') : '');
    // 刷新 /messages?conversation=... 时仍停在对应会话
    const conversationParam = qs.get('conversation');
    if (conversationParam) { setCenterConversation(conversationParam); setNav('messages'); }
    if (adminOnly && u.role !== 'admin') setError('需要管理员权限');
    const path = valid ? `${location.pathname}${location.search}` : (adminOnly ? '/tasks' : '/');
    go(conversationParam && key !== 'messages' ? `/messages?conversation=${encodeURIComponent(conversationParam)}` : path, replace);
    if (qs.get('view') === 'reports' && ['day', 'week', 'month'].includes(qs.get('period') ?? '')) {
      setNav('reports'); go('/reports', true);
    }
    setLoading(true);
    try {
      const p = await reloadBase();
      if (p.length) {
        let saved: string | null = null;
        try { saved = localStorage.getItem('todo_project'); } catch { /* 隐私模式禁用存储 */ }
        const pid = p.find((x) => x.id === (key === 'tasks' ? seg[1] : ''))?.id
          ?? p.find((x) => x.id === saved)?.id ?? p[0].id;
        setProjectId(pid);
        await loadTasks(pid);
      }
      const deepCalendar = applyCalendarDeepLink(qs);
      const taskParam = qs.get('task');
      if (deepCalendar) { setNav('calendar'); setTaskRouteId(''); go('/calendar', true); }
      else if (taskParam) history.replaceState({}, '', location.pathname);
      if (taskParam) await openTaskById(taskParam);
      // 默认不打开任务详情，进入时只显示列表
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载失败');
      if (key === 'tasks' && seg[1]) { setTaskRouteId(''); setNav('tasks'); go('/tasks', true); }
    } finally { setLoading(false); }
  };

  useEffect(() => {
    if (location.pathname === '/bind') { setAuthChecked(true); setLoading(false); return; }
    (async () => {
      try {
        const u = await api.get<MeUser | null>('/auth/me');
        if (!u) {
          // 企微内打开且未登录：直接走 snsapi_base 静默授权，无需用户点击按钮
          if (shouldTryWeComAutoLogin()) {
            const cfg = await api.get<{ autoLogin?: boolean }>('/auth/wecom/config');
            if (cfg.autoLogin) {
              const silent = await api.get<{ url: string; enabled: boolean }>('/auth/wecom/auto-login/url');
              if (silent.enabled && silent.url) {
                autoLoginFlags().setAttempted(true);
                setAutoLoginPending(true);
                location.href = silent.url;
                return;
              }
            }
          }
          setMe(null); setAuthChecked(true); setLoading(false); return;
        }
        await enterApp(u, true);
      } catch (e) {
        setError(e instanceof Error ? e.message : '加载失败');
        setLoading(false);
      } finally { setAuthChecked(true); }
    })();
  }, []);

  const selected = tasks.find((t) => t.id === selectedId) ?? null;

  useEffect(() => {
    if (!selectedId) return;
    const id = selectedId;
    let alive = true;
    api.get<Comment[]>(`/tasks/${id}/comments`).then((v) => { if (alive) setComments(v); }).catch(() => { if (alive) setComments([]); });
    api.get<Attachment[]>(`/tasks/${id}/attachments`).then((v) => { if (alive) setAttachments(v); }).catch(() => { if (alive) setAttachments([]); });
    api.get<typeof activities>(`/tasks/${id}/activities`).then((v) => { if (alive) setActivities(v); }).catch(() => { if (alive) setActivities([]); });
    api.get<import('@shared/types').Note[]>(`/notes/by-task/${id}`).then((v) => { if (alive) setRelatedNotes(v); }).catch(() => { if (alive) setRelatedNotes([]); });
    return () => { alive = false; };
  }, [selectedId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((t) => {
      if (q && !(t.title.toLowerCase().includes(q) || t.code.toLowerCase().includes(q))) return false;
      if (quickFilter === 'todo' && t.status === 'DONE') return false;
      if (quickFilter === 'overdue' && !isOverdue(t.dueDate, t.status)) return false;
      if (quickFilter === 'dueSoon' && !isDueWithin(t.dueDate, t.status, 3)) return false;
      return true;
    });
  }, [tasks, query, quickFilter]);
  const undone = useMemo(() => filtered.filter((t) => t.status !== 'DONE'), [filtered]);
  const done = useMemo(() => filtered.filter((t) => t.status === 'DONE'), [filtered]);
  const userName = (id?: string | null) => users.find((u) => u.id === id)?.name ?? '未分配';

  useEffect(() => { if (businessTodayStr) setCalendarCursor((c) => c || businessTodayStr); }, [businessTodayStr]);
  const loadMyCalendar = async () => {
    if (!calendarCursor) return;
    if (nav !== 'calendar' && !showMyCalendar) return;
    const from = `${shiftCalendarMonth(calendarCursor, -1).slice(0, 7)}-01`;
    const to = `${shiftCalendarMonth(calendarCursor, 2).slice(0, 7)}-01`;
    const r = await api.get<{ today: string; items: HomeTask[] }>(`/calendar/my?from=${from}&to=${to}`);
    setMyCalendarTasks(r.items);
  };
  const calendarMonthKey = calendarCursor.slice(0, 7);
  useEffect(() => { void loadMyCalendar().catch(() => {}); }, [nav, showMyCalendar, calendarMonthKey, tasks]);
  const calendarTasks: CalendarTask[] = useMemo(() => {
    const map = new Map<string, CalendarTask>();
    for (const t of filtered) map.set(t.id, { ...t, source: 'project' });
    if (showMyCalendar) {
      for (const t of myCalendarTasks) {
        if (t.projectId === projectId) continue; // 当前项目始终遵循本页筛选口径
        if (!map.has(t.id)) map.set(t.id, { ...t, source: t.source ?? 'project' });
      }
    }
    return [...map.values()];
  }, [filtered, showMyCalendar, myCalendarTasks, projectId]);

  const switchProject = async (id: string, syncUrl = true) => {
    setProjectId(id); setSelectedId(''); setPicker(null);
    try { localStorage.setItem('todo_project', id); } catch { /* 隐私模式禁用存储 */ }
    if (syncUrl) { setNav('tasks'); setTaskRouteId(id); go(`/tasks/${id}`); }
    try { await loadTasks(id); }
    catch (e) {
      setError(e instanceof Error ? e.message : '加载项目失败');
      setTaskRouteId(''); setSelectedId(''); go('/tasks', true);
    }
  };
  const openProjectTasks = (id: string) => switchProject(id);

  const patchTaskById = async (id: string, patch: Omit<Partial<Task>, 'taskSetId'> & { taskSetId?: string | null }) => {
    const prev = tasks.find((t) => t.id === id);
    if (!prev) return;
    const { taskSetId, ...rest } = patch;
    const optimistic: Partial<Task> = { ...rest, ...(taskSetId !== undefined ? { taskSetId: taskSetId ?? undefined } : {}) };
    setTasks((ts) => ts.map((t) => t.id === id ? { ...t, ...optimistic } : t));
    try {
      const updated = await api.patch<Task>(`/tasks/${id}`, patch);
      setTasks((ts) => ts.map((t) => t.id === updated.id ? updated : t));
      api.get<typeof activities>(`/tasks/${id}/activities`).then((v) => { if (selectedIdRef.current === id) setActivities(v); }).catch(() => {});
    } catch (e) {
      setTasks((ts) => ts.map((t) => t.id === prev.id ? prev : t));
      setError(e instanceof Error && e.message ? `${e.message}（已回滚）` : '更新失败，已回滚');
    }
  };

  const patchTask = async (patch: Omit<Partial<Task>, 'taskSetId'> & { taskSetId?: string | null }) => {
    if (!selected) return;
    await patchTaskById(selected.id, patch);
    setPicker(null);
  };

  const toggleMyCalendar = (checked: boolean) => {
    setShowMyCalendar(checked);
    try { localStorage.setItem('xudian_calendar_show_my', checked ? '1' : '0'); } catch { /* 隐私模式禁用存储 */ }
  };
  const openCalendarTask = async (t: CalendarTask) => {
    if (t.source === 'personal' || !t.projectId) {
      setPersonalFocusId(t.id); navigate('personal'); return;
    }
    if (t.projectId !== projectId) await switchProject(t.projectId);
    setSelectedId(t.id);
  };
  const moveCalendarTask = async (t: CalendarTask, date: string | null) => {
    if (t.source === 'personal' || !t.projectId) {
      try {
        await api.patch(`/personal/tasks/${t.id}`, { dueDate: date });
        setNotice(date ? `已改期至 ${date}` : '已移至未排期');
        await loadMyCalendar();
      } catch (e) { setError(e instanceof Error ? e.message : '改期失败'); }
      return;
    }
    if (t.projectId !== projectId) {
      try {
        await api.patch(`/tasks/${t.id}`, { dueDate: date });
        setNotice(date ? `已改期至 ${date}` : '已移至未排期');
        await loadMyCalendar();
      } catch (e) { setError(e instanceof Error ? e.message : '改期失败'); }
      return;
    }
    await patchTaskById(t.id, { dueDate: date });
    setNotice(date ? `已改期至 ${date}` : '已移至未排期');
  };

  const openRecordDialog = async (p: Project) => {
    try {
      const list = await api.get<ProjectRecord[]>(`/projects/${p.id}/records`);
      setRecordFocusVersion(0); setRecordList(list); setRecordProject(p);
    } catch (e) { setError(e instanceof Error ? e.message : '读取记录单失败'); }
  };

  const updateSubtasks = (next: Subtask[]) => {
    if (!selected) return;
    try { void patchTask({ subtasks: normalizeSubtasks(next) }); }
    catch (e) { setError(e instanceof Error ? e.message : '子任务格式无效'); }
  };
  const addSubtask = () => {
    const title = subtaskDraft.trim();
    if (!title || !selected) return;
    updateSubtasks([...(selected.subtasks ?? []), { id: makeSubtaskId(), title, done: false }]);
    setSubtaskDraft('');
  };
  const toggleSubtask = (id: string) => {
    if (!selected) return;
    updateSubtasks((selected.subtasks ?? []).map((s) => s.id === id ? { ...s, done: !s.done } : s));
  };
  const removeSubtask = (id: string) => {
    if (!selected) return;
    updateSubtasks((selected.subtasks ?? []).filter((s) => s.id !== id));
  };
  const suggestByRule = async () => {
    if (!selected) return;
    setAiBusy(true);
    try {
      const res = await api.post<{ subtasks: Subtask[] }>('/tasks/suggest-subtasks', {
        title: selected.title, description: selected.description,
        projectId: selected.projectId, existing: selected.subtasks ?? [],
      });
      if (!res.subtasks.length) { setNotice('当前任务未命中子任务建议规则'); return; }
      setSuggestionSource('rule');
      setAiSuggestions(res.subtasks.map((s) => ({ title: s.title })));
      setAiPicked(new Set(res.subtasks.map((_, i) => i)));
    } catch (e) { setError(e instanceof Error ? e.message : '生成子任务草稿失败'); }
    finally { setAiBusy(false); }
  };

  const splitWithAi = async () => {
    if (!selected) return;
    setAiBusy(true);
    try {
      const res = await api.post<{ subtasks: { title: string; hint?: string }[] }>('/ai/tasks/split', {
        title: selected.title, description: selected.description, projectId: selected.projectId,
      });
      setSuggestionSource('ai');
      setAiSuggestions(res.subtasks);
      setAiPicked(new Set(res.subtasks.map((_, i) => i)));
    } catch (e) { setError(e instanceof Error ? e.message : 'AI 拆分失败'); }
    finally { setAiBusy(false); }
  };

  const aiDraft = async (kind: 'summarize_project') => {
    try {
      return await api.post<{ summary?: string; conclusion?: string; lessons?: string }>('/ai/summarize', {
        kind, projectId: recordProject?.id ?? projectId,
      });
    } catch (e) { setError(e instanceof Error ? e.message : 'AI 草稿生成失败'); return null; }
  };

  const quickCreateTag = async (groupId: string, name: string): Promise<Tag | null> => {
    try {
      const tag = await api.post<Tag>('/tags', { groupId, name });
      setTags((prev) => [...prev, tag]);
      return tag;
    } catch (e) { setError(e instanceof Error ? e.message : '新建标签失败'); return null; }
  };

  const saveTaskTags = async (tagIds: string[]) => {
    if (!selected) return;
    const prev = selected;
    const refs = tags.filter((t) => tagIds.includes(t.id));
    setTasks((ts) => ts.map((t) => t.id === selected.id ? { ...t, tagIds, tagRefs: refs } : t));
    try {
      const res = await api.put<{ tagIds: string[]; tags: Tag[] }>(`/tasks/${selected.id}/tags`, { tagIds });
      setTasks((ts) => ts.map((t) => t.id === selected.id ? { ...t, tagIds: res.tagIds, tagRefs: res.tags } : t));
    } catch (e) {
      setTasks((ts) => ts.map((t) => t.id === prev.id ? prev : t));
      setError(e instanceof Error ? e.message : '标签保存失败');
    }
    setDetailTagOpen(false);
  };

  const changeFilterTags = (ids: string[]) => {
    setSelectedTagIds(ids);
    selectedTagIdsRef.current = ids;
    if (projectId) loadTasks(projectId).catch((e) => setError(e instanceof Error ? e.message : '筛选失败'));
  };

  const sendComment = async () => {
    if (!selected || !message.trim()) return;
    const text = message.trim();
    setMessage('');
    const temp: Comment = { id: `tmp-${Date.now()}`, taskId: selected.id, authorId: me?.id ?? '', authorName: me?.name ?? '我', content: text, createdAt: new Date().toISOString() };
    setComments((cs) => [...cs, temp]);
    try {
      const saved = await api.post<Comment>(`/tasks/${selected.id}/comments`, { content: text });
      setComments((cs) => cs.map((c) => c.id === temp.id ? saved : c));
      api.get<typeof activities>(`/tasks/${selected.id}/activities`).then((v) => { if (selectedIdRef.current === selected.id) setActivities(v); }).catch(() => {});
    } catch {
      setComments((cs) => cs.filter((c) => c.id !== temp.id));
      setMessage(text);
      setError('留言发送失败，已回滚');
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && meRef.current) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        e.preventDefault(); setShowSearch(true);
      }
      if (e.key === 'Escape') {
        setShowSearch(false); setAnnotating(null); setShowTemplates(false); setShowTaskSets(false);
        setShowArchive(false); setShowNewTask(false); setShowProfile(false); setShowDeps(false); setAiSuggestions(null);
        setRecordProject(null); setDetailTagOpen(false); setTagFilterOpen(false); setToolsOpen(false);
        setMobileMore(false); setPicker(null); setSelectedId(''); setBatchConfirm(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const applyBatch = async (patch: { status?: string; assigneeId?: string; dueDate?: string; taskSetId?: string | null; archive?: boolean }) => {
    const ids = [...selectedRows];
    if (!ids.length) return;
    const submit = async () => {
      try {
        await api.post('/tasks/batch', { ids, patch });
        setSelectedRows(new Set());
        await loadTasks(projectId);
        setSelectedId('');
      } catch (e) { setError(e instanceof Error ? e.message : '批量操作失败'); }
    };
    if (patch.status) {
      const statuses = config?.task.statuses;
      const backward = tasks.filter((t) => selectedRows.has(t.id) && needsStatusConfirm(t.status, patch.status as TaskStatus, statuses)).length;
      if (backward > 0) {
        setBatchConfirm({ count: ids.length, backward, target: statusLabel(patch.status as TaskStatus, statuses), run: () => void submit() });
        return;
      }
    }
    await submit();
  };

  const moveStatus = async (id: string, status: TaskStatus) => {
    const current = tasks.find((t) => t.id === id);
    if (!current || current.status === status) return;
    setTasks((ts) => ts.map((t) => t.id === id ? { ...t, status } : t));
    try {
      const updated = await api.patch<Task>(`/tasks/${id}`, { status });
      setTasks((ts) => ts.map((t) => t.id === updated.id ? updated : t));
    } catch (e) { loadTasks(projectId); setError(e instanceof Error && e.message ? `${e.message}（已恢复）` : '状态更新失败，已恢复'); }
  };

  const moveTaskSet = async (id: string, taskSetId: string | null) => {
    setTasks((ts) => ts.map((t) => t.id === id ? { ...t, taskSetId: taskSetId ?? undefined } : t));
    try {
      const updated = await api.patch<Task>(`/tasks/${id}`, { taskSetId });
      setTasks((ts) => ts.map((t) => t.id === updated.id ? updated : t));
    } catch (e) { loadTasks(projectId); setError(e instanceof Error && e.message ? `${e.message}（已恢复）` : '分组更新失败，已恢复'); }
  };

  const uploadFile = async (file: File) => {
    if (!selected) return;
    const form = new FormData();
    form.append('file', file);
    try {
      await api.upload(`/tasks/${selected.id}/attachments`, form);
      const list = await api.get<Attachment[]>(`/tasks/${selected.id}/attachments`);
      setAttachments(list);
      api.get<typeof activities>(`/tasks/${selected.id}/activities`).then((v) => { if (selectedIdRef.current === selected.id) setActivities(v); }).catch(() => {});
    } catch (e) { setError(e instanceof Error ? e.message : '上传失败'); }
  };

  // 收件箱 / 全局搜索可能指向其他项目的任务，先切项目再选中
  const openTaskById = async (taskId: string) => {
    try {
      const t = await api.get<Task>(`/tasks/${taskId}`);
      setNav('tasks');
      await switchProject(t.projectId);
      setSelectedId(taskId);
    } catch (e) { setError(e instanceof Error ? e.message : '任务打开失败'); }
  };

  // 私信提醒直达消息中心的会话 Tab 并选中对应会话
  const openConversation = (conversationId: string) => {
    setCenterConversation(conversationId);
    setNav('messages');
    go(`/messages?conversation=${encodeURIComponent(conversationId)}`);
  };

  const saveConfig = async (next: AppConfig) => {
    const saved = await api.patch<AppConfig>('/config', next);
    setConfig(saved);
  };

  const createProjectTask = async (input: { projectId: string; title: string; assigneeId?: string; dueDate?: string; taskSetId?: string | null; tagIds?: string[]; subtasks?: Subtask[] }) => {
    const { projectId: pid, ...rest } = input;
    try {
      const task = await api.post<Task>('/tasks', { projectId: pid, ...rest });
      if (pid === projectIdRef.current) await loadTasks(pid);
      if (nav === 'tasks') setSelectedId(task.id);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败');
      return false;
    }
  };

  const createPersonalTask = async (input: { title: string; description?: string; dueDate?: string | null }) => {
    try {
      await api.post('/personal/tasks', input);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败');
      return false;
    }
  };

  if (autoLoginPending) return <div className="app"><div className="detail-empty">正在企业微信内自动登录…</div></div>;
  if (!authChecked) return <div className="app"><div className="detail-empty">加载中…</div></div>;
  if (route === '/bind') return <BindPage onBound={(u) => enterApp(u, true)} />;
  if (!me) return <LoginPage onLogin={(u) => enterApp(u, true)} />;
  if (loading) return <div className="app"><div className="detail-empty">加载中…</div></div>;

  const isAdmin = me.role === 'admin';
  // 项目能力由服务端按可见性/成员/合集负责人派生，仅用于收敛入口；写操作仍以后端守卫为准
  const currentPermission = projects.find((p) => p.id === projectId)?.myPermission;
  // 能力以服务端派生结果为准，仅在字段缺失（旧版本接口）时回退到管理员身份
  const canWriteProjectTasks = currentPermission ? currentPermission.canWriteTasks : isAdmin;
  const canEditProject = currentPermission ? currentPermission.canEditProject : isAdmin;
  const writableProjects = projects.filter((p) => p.myPermission ? p.myPermission.canWriteTasks : isAdmin);
  const statusOptions = config?.task.statuses ?? NO_STATUS_OPTIONS;
  const subtasksEnabled = config?.task.subtasks.enabled !== false;
  const selectedSubtaskStats = subtaskStats(selected?.subtasks ?? []);
  const doneAll = tasks.filter((t) => t.status === 'DONE').length;
  const overview = {
    todo: tasks.length - doneAll,
    overdue: tasks.filter((t) => isOverdue(t.dueDate, t.status)).length,
    dueSoon: tasks.filter((t) => isDueWithin(t.dueDate, t.status, 3)).length,
    completion: tasks.length ? Math.round(doneAll / tasks.length * 100) : 0,
  };
  const toggleQuick = (key: Exclude<QuickFilter, 'all'>) => setQuickFilter((f) => f === key ? 'all' : key);
  const logout = async () => {
    try { await api.post('/auth/logout', {}); } catch { /* 忽略网络错误 */ }
    autoLoginFlags().setSkip(true); // 避免企微内主动退出后又被静默登录
    setMe(null); setNav('home'); setTaskRouteId(''); setSelectedId(''); go('/login', true);
  };

  const createNoteForTask = async () => {
    if (!selected) return;
    setCardBusy(true);
    try {
      const n = await api.post<{ id: string }>('/notes', {
        title: `${selected.code} ${selected.title}`, content: '', projectId: selected.projectId, taskIds: [selected.id],
      });
      setNoteFocusId(n.id); navigate('notes');
    } catch (e) { setError(e instanceof Error ? e.message : '新建笔记失败'); }
    finally { setCardBusy(false); }
  };

  const pushTaskCard = async () => {
    if (!selected) return;
    setCardBusy(true);
    try {
      await api.post('/wecom/task-card', { taskId: selected.id });
      setNotice('企微「标记完成」卡片已推送给负责人');
    } catch (e) {
      setError(e instanceof Error ? e.message : '卡片推送失败');
    } finally { setCardBusy(false); }
  };

  return (
    <div className="app" style={{ '--primary': config?.brand.primaryColor ?? '#2563EB', '--primary-soft': softColor(config?.brand.primaryColor ?? '#2563EB') } as React.CSSProperties}>
      <header className="topbar">
        <div className="brand"><div className="brand-mark"><BrandLogo size={20} /></div>{config?.brand.name ?? '序点'}</div>
        <nav className="nav">
          <button className={nav === 'home' ? 'active' : ''} onClick={() => navigate('home')}>工作台</button>
          <button className={nav === 'myTasks' ? 'active' : ''} onClick={() => navigate('myTasks')}>我的任务</button>
          <button className={nav === 'calendar' ? 'active' : ''} onClick={() => navigate('calendar')}>日历</button>
          <button className={nav === 'tasks' ? 'active' : ''} onClick={() => navigate('tasks')}>项目任务</button>
          <button className={nav === 'personal' ? 'active' : ''} onClick={() => navigate('personal')}>个人空间</button>
          <button className={nav === 'notes' ? 'active' : ''} onClick={() => navigate('notes')}>笔记</button>
          <button className={nav === 'inbox' || nav === 'messages' ? 'active' : ''} onClick={() => navigate('inbox')}>
            消息{unread.total > 0 && <span className="nav-badge">{unread.total > 99 ? '99+' : unread.total}</span>}
          </button>
          <button className={nav === 'stats' ? 'active' : ''} onClick={() => { navigate('stats'); track('nav_stats'); }}>统计</button>
          <button className={nav === 'reports' ? 'active' : ''} onClick={() => { navigate('reports'); track('nav_reports'); }}>报告</button>
          <button className={nav === 'activities' ? 'active' : ''} onClick={() => { navigate('activities'); track('nav_activities'); }}>操作记录</button>
        </nav>
        <div className="topbar-right">
          {isAdmin && <div className="nav nav-admin">
            <button className={nav === 'projects' ? 'active' : ''} onClick={() => { navigate('projects'); track('nav_projects'); }}>项目</button>
            <button className={nav === 'users' ? 'active' : ''} onClick={() => { navigate('users'); track('nav_users'); }}>成员</button>
            <button className={nav === 'config' ? 'active' : ''} onClick={() => { navigate('config'); track('nav_config'); }}>设置</button>
          </div>}
          <span className="topbar-divider" />
          <button className="me-profile-btn" onClick={() => setShowProfile(true)} title="个人设置：修改姓名、绑定/解绑企业微信">
            <Avatar name={me.name} /><span className="me-name">{me.name}</span>
          </button>
          <button className="logout-btn" onClick={logout} title="退出登录">退出</button>
        </div>
      </header>

      {nav === 'home' && <HomePage
        name={me.name}
        onOpenTask={openTaskById}
        onOpenPersonal={() => navigate('personal')}
        onNavigate={navigate}
        onNewTask={() => setShowNewTask(true)}
        onOpenProject={(id) => { void openProjectTasks(id).catch(() => {}); }}
        onOpenCalendar={openCalendarFromHome}
        onOpenNote={(id) => { setNoteFocusId(id); navigate('notes'); }}
        onOpenMyTasks={openMyTasks}
        onOpenConversation={openConversation}
      />}
      {nav === 'myTasks' && <MyTasksPage filter={myTaskFilter} statuses={config?.task.statuses} onFilterChange={setMyTaskFilter}
        dueSoonDays={homeDueSoonDays}
        onOpenTask={(id, source) => {
          if (source === 'personal') { setPersonalFocusId(id); navigate('personal'); }
          else void openTaskById(id);
        }} />}
      {nav === 'calendar' && <div className="page calendar-page">
        <div className="page-card">
          <div className="page-card-head">
            <div className="calendar-page-title">
              <h2>我的日历</h2>
              <span className="home-head-hint">跨可见项目 + 个人空间 · 我的任务</span>
            </div>
            <div className="toolbar">
              <div className="segmented">
                <button className={calendarMode === 'month' ? 'on' : ''} onClick={() => setCalendarMode('month')}>月</button>
                <button className={calendarMode === 'week' ? 'on' : ''} onClick={() => setCalendarMode('week')}>周</button>
              </div>
              <button className="primary" onClick={() => { setNewTaskDueDate(businessTodayStr || calendarCursor || undefined); setShowNewTask(true); }}>+ 新任务</button>
            </div>
          </div>
          {calendarCursor ? <CalendarView tasks={myCalendarTasks} today={businessTodayStr || calendarCursor}
            mode={calendarMode} cursor={calendarCursor} focusDate={calendarCursor} config={config} onCursorChange={setCalendarCursor}
            showUnscheduled={false}
            onCreateOnDate={(date) => { setNewTaskDueDate(date); setShowNewTask(true); }}
            onOpenTask={(t) => void openCalendarTask(t)} onMoveDate={(t, date) => void moveCalendarTask(t, date)} />
            : <div className="empty">加载中…</div>}
        </div>
      </div>}
      {nav === 'tasks' && !taskRouteId && <ProjectHubPage
        projects={projects} collections={collections} users={users} meId={me.id}
        isAdmin={isAdmin} tagGroups={tagGroups} tags={tags}
        onOpen={(id) => { void openProjectTasks(id).catch(() => {}); }}
        onOpenTask={(id) => { void openTaskById(id); }}
        onBack={() => navigate('home')}
        onChange={() => { reloadBase().catch(() => {}); track('collection_changed'); }}
      />}
      {nav === 'personal' && <PersonalPage statuses={config?.task.statuses} focusId={personalFocusId} onFocusHandled={() => setPersonalFocusId('')} />}
      {nav === 'notes' && <NotesPage projects={projects} tasks={tasks} onOpenTask={(id) => void openTaskById(id)}
        initialNoteId={noteFocusId} onFocusHandled={() => setNoteFocusId('')} />}
      {(nav === 'inbox' || nav === 'messages') && <MessageCenterPage
        key={nav === 'messages' ? `chats:${centerConversation}` : 'notices'}
        tab={nav === 'inbox' ? 'notices' : 'chats'} onTabChange={changeCenterTab} unread={unread}
        users={users} meId={me.id} onOpenTask={openTaskById}
        onOpenConversation={openConversation} conversationId={centerConversation} onChanged={refreshUnread} />}
      {nav === 'activities' && <ActivitiesPage users={users} projects={projects} />}
      {nav === 'stats' && <StatsPage projects={projects} projectId={projectId} />}
      {nav === 'reports' && <ReportsPage isAdmin={isAdmin} onOpenTask={(id) => void openTaskById(id)}
        onOpenRecord={(pid, version) => {
          const p = projects.find((x) => x.id === pid);
          if (p) { void api.get<ProjectRecord[]>(`/projects/${pid}/records`).then((list) => { setRecordProject(p); setRecordList(list); setRecordFocusVersion(version ?? 0); }); }
        }} />}
      {isAdmin && nav === 'projects' && <ProjectsPage projects={projects} users={users} meId={me.id}
        onChange={() => { reloadBase().catch(() => {}); track('project_changed'); }}
        onRecord={(p) => { void openRecordDialog(p); }} />}
      {isAdmin && nav === 'users' && <UsersPage users={users} projects={projects} meId={me.id} onChange={() => { reloadBase().catch(() => {}); track('user_changed'); }} />}
      {isAdmin && nav === 'config' && config && <ConfigPage config={config} onSave={saveConfig} />}

      <div className={`workspace${selected ? ' detail-open' : ''}`} style={{ display: nav === 'tasks' && taskRouteId ? 'flex' : 'none' }}>
        <section className="list-pane">
          <div className="project-bar">
            <button className="hub-back" onClick={() => navigate('tasks')}>‹ 项目列表</button>
            <select className="project-select" value={projectId} onChange={(e) => switchProject(e.target.value)}>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <span className="breadcrumb">{projects.find((p) => p.id === projectId)?.name}{selected ? ` / ${selected.code}` : ''}</span>
            {canEditProject && <button className="link-btn" onClick={() => setShowProjectSettings(true)}>项目设置</button>}
          </div>
          <div className="list-head">
            <div className="list-title-row">
              <h1 className="list-title">{projects.find((p) => p.id === projectId)?.name ?? '任务'}</h1>
              <span className="list-subtitle">共 {tasks.length} 条任务</span>
            </div>
            <div className="toolbar">
              <div className="segmented">
                <button className={viewMode === 'list' ? 'on' : ''} onClick={() => setViewMode('list')}>列表</button>
                <button className={viewMode === 'kanban' ? 'on' : ''} onClick={() => setViewMode('kanban')}>看板</button>
                <button className={viewMode === 'calendar' ? 'on' : ''} onClick={() => setViewMode('calendar')}>日历</button>
                <button className={viewMode === 'notes' ? 'on' : ''} onClick={() => setViewMode('notes')}>笔记</button>
              </div>
              {viewMode === 'kanban' && <div className="segmented">
                <button className={kanbanBy === 'status' ? 'on' : ''} onClick={() => setKanbanBy('status')}>按状态</button>
                <button className={kanbanBy === 'taskSet' ? 'on' : ''} onClick={() => setKanbanBy('taskSet')}>按分组</button>
              </div>}
              {viewMode === 'calendar' && <>
                <div className="segmented">
                  <button className={calendarMode === 'month' ? 'on' : ''} onClick={() => setCalendarMode('month')}>月</button>
                  <button className={calendarMode === 'week' ? 'on' : ''} onClick={() => setCalendarMode('week')}>周</button>
                </div>
                <label className="cal-toggle"><input type="checkbox" checked={showMyCalendar}
                  onChange={(e) => toggleMyCalendar(e.target.checked)} /> 显示我的日历</label>
              </>}
              <input placeholder="本页筛选" value={query} onChange={(e) => setQuery(e.target.value)} />
              <div className="popover-wrap">
                <button className={selectedTagIds.length ? 'on' : ''} onClick={() => setTagFilterOpen(!tagFilterOpen)}>
                  标签{selectedTagIds.length ? ` (${selectedTagIds.length})` : ''} ▾
                </button>
                {tagFilterOpen && <div className="tag-filter-popover">
                  <TagPicker groups={tagGroups} tags={tags} selectedIds={selectedTagIds} onChange={changeFilterTags} />
                  <div className="tag-picker-foot"><button className="primary" onClick={() => setTagFilterOpen(false)}>完成</button></div>
                </div>}
              </div>
              {canWriteProjectTasks && <button className="primary" onClick={() => setShowNewTask(true)}>+ 新任务</button>}
              <div className="tools-menu">
                <button onClick={() => setToolsOpen(!toolsOpen)}>工具 ▾</button>
                {toolsOpen && <div className="tools-dropdown">
                  <button onClick={() => { setShowSearch(true); setToolsOpen(false); }}>🔍 全局搜索 <small>⌘K</small></button>
                  {canWriteProjectTasks && <button onClick={() => { setShowTaskSets(true); setToolsOpen(false); }}>任务分组</button>}
                  {canWriteProjectTasks && <button onClick={() => { setShowTemplates(true); setToolsOpen(false); }}>任务模板</button>}
                  <button onClick={() => { setShowArchive(true); setToolsOpen(false); }}>归档任务</button>
                  <button onClick={() => { navigate('stats'); setToolsOpen(false); }}>统计看板</button>
                  <button onClick={() => { setViewMode('notes'); setToolsOpen(false); }}>项目笔记</button>
                  {canEditProject && <button onClick={() => { setShowProjectSettings(true); setToolsOpen(false); }}>项目设置</button>}
                  {isAdmin && <button onClick={() => {
                    const p = projects.find((x) => x.id === projectId);
                    setToolsOpen(false);
                    if (p) void openRecordDialog(p);
                  }}>{projects.find((x) => x.id === projectId)?.status === 'CLOSED' ? '查看记录单' : '结项 / 记录单'}</button>}
                </div>}
              </div>
            </div>
          </div>
          <div className="overview-strip">
            <button className={`ov-card${quickFilter === 'todo' ? ' on' : ''}`} onClick={() => toggleQuick('todo')}>
              <div className="ov-label">未完成</div>
              <div className="ov-value">{overview.todo}</div>
              <div className="ov-hint">点击只看未完成</div>
            </button>
            <button className={`ov-card warn${quickFilter === 'overdue' ? ' on' : ''}`} onClick={() => toggleQuick('overdue')}>
              <div className="ov-label">已逾期</div>
              <div className="ov-value">{overview.overdue}</div>
              <div className="ov-hint">超过截止日期</div>
            </button>
            <button className={`ov-card${quickFilter === 'dueSoon' ? ' on' : ''}`} onClick={() => toggleQuick('dueSoon')}>
              <div className="ov-label">3 天内到期</div>
              <div className="ov-value">{overview.dueSoon}</div>
              <div className="ov-hint">临期任务</div>
            </button>
            <button className="ov-card" onClick={() => setQuickFilter('all')}>
              <div className="ov-label">完成率</div>
              <div className="ov-value">{overview.completion}%</div>
              <div className="ov-progress"><i style={{ width: `${overview.completion}%` }} /></div>
              <div className="ov-hint">{quickFilter === 'all' ? `共 ${tasks.length} 条任务` : '点击清除筛选'}</div>
            </button>
          </div>
          <BatchBar count={selectedRows.size} users={users} sets={taskSets} onApply={applyBatch} onClear={() => setSelectedRows(new Set())} />
          {viewMode === 'notes' ? (
            <NotesPage projects={projects} tasks={tasks} onOpenTask={(id) => void openTaskById(id)}
              fixedScope="project" fixedProjectId={projectId} embedded />
          ) : viewMode === 'calendar' ? (
            calendarCursor ? <CalendarView tasks={calendarTasks} today={businessTodayStr || calendarCursor}
              mode={calendarMode} cursor={calendarCursor} focusDate={calendarCursor} config={config} onCursorChange={setCalendarCursor}
              onCreateOnDate={(date) => { setNewTaskDueDate(date); setShowNewTask(true); }}
              onOpenTask={(t) => void openCalendarTask(t)} onMoveDate={(t, date) => void moveCalendarTask(t, date)} />
              : <div className="detail-empty">加载中…</div>
          ) : viewMode === 'kanban' ? (
            <Kanban tasks={filtered} config={config} users={users} sets={taskSets} groupBy={kanbanBy}
              onOpen={setSelectedId} onMove={moveStatus} onMoveSet={moveTaskSet} />
          ) : (
            <>
              <div className="table-head">
                <span className="th-code">编号</span><span>任务名称</span><span className="th-status">状态</span><span>负责人</span><span>截止日期</span>
              </div>
              <div className="task-scroll">
                <Group title={`未完成 ${undone.length}`} open={showTodo} onToggle={() => setShowTodo(!showTodo)}>
                  {undone.map((t) => <TaskRow key={t.id} task={t} wide statuses={statusOptions} selected={t.id === selectedId} userName={userName(t.assigneeId)} noteCount={noteCounts[t.id] ?? 0} checked={selectedRows.has(t.id)} onCheck={(c) => setSelectedRows((s) => { const n = new Set(s); c ? n.add(t.id) : n.delete(t.id); return n; })} onSelect={() => setSelectedId(t.id)} onToggleStatus={(status) => moveStatus(t.id, status)} subtasksEnabled={subtasksEnabled} />)}
                </Group>
                <Group title={`已完成 ${done.length}`} open={showDone} onToggle={() => setShowDone(!showDone)}>
                  {done.map((t) => <TaskRow key={t.id} task={t} wide statuses={statusOptions} selected={t.id === selectedId} userName={userName(t.assigneeId)} noteCount={noteCounts[t.id] ?? 0} checked={selectedRows.has(t.id)} onCheck={(c) => setSelectedRows((s) => { const n = new Set(s); c ? n.add(t.id) : n.delete(t.id); return n; })} onSelect={() => setSelectedId(t.id)} onToggleStatus={(status) => moveStatus(t.id, status)} subtasksEnabled={subtasksEnabled} />)}
                </Group>
              </div>
            </>
          )}
        </section>

        {selected && <section className="detail-pane">
          <>
              <div className="detail-head">
                <button className="detail-close" onClick={() => setSelectedId('')} title="关闭详情（Esc）">×</button>
                <button className="detail-back" onClick={() => setSelectedId('')}>‹ 返回</button>
                <div className="detail-code">{projects.find((p) => p.id === projectId)?.name} / {selected.code}</div>
                <h2>{selected.title}</h2>
                <button className="link-btn detail-note-btn" disabled={cardBusy} onClick={() => void createNoteForTask()}>＋ 笔记</button>
              </div>
              <div className="detail-body">
                <div className="prop-row">
                  <span className="prop-label">负责人</span>
                  <div className="popover-wrap">
                    <button className="clickable" onClick={() => { setDraftAssignee(selected.assigneeId ?? ''); setPicker(picker === 'assignee' ? null : 'assignee'); }}>
                      <Avatar name={userName(selected.assigneeId)} small />{userName(selected.assigneeId)} <span>▾</span>
                    </button>
                    {picker === 'assignee' && (
                      <div className="popover">
                        <div style={{ padding: '8px 10px', color: 'var(--muted)', fontSize: 12 }}>更换负责人</div>
                        {users.map((u) => (
                          <div key={u.id} className="item" onClick={() => setDraftAssignee(u.id)}>
                            <Avatar name={u.name} small />{u.name}
                            {u.id === selected.assigneeId && <span className="tag">当前</span>}
                            {u.id === draftAssignee && <span className="check">✓</span>}
                          </div>
                        ))}
                        <div className="actions">
                          <button onClick={() => setPicker(null)}>取消</button>
                          <button className="primary" onClick={() => patchTask({ assigneeId: draftAssignee })}>确定</button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
                <div className="prop-row">
                  <span className="prop-label">状态</span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <StatusSwitcher status={selected.status} statuses={statusOptions} title={selected.title}
                      onChange={(next) => void patchTask({ status: next })} />
                    <StatusQuickButton status={selected.status} statuses={statusOptions} title={selected.title}
                      onChange={(next) => void patchTask({ status: next })} />
                  </span>
                </div>
                <div className="prop-row">
                  <span className="prop-label">分组</span>
                  <div className="popover-wrap">
                    <button className="clickable" onClick={() => { setDraftTaskSet(selected.taskSetId ?? ''); setPicker(picker === 'taskSet' ? null : 'taskSet'); }}>
                      {taskSets.find((s) => s.id === selected.taskSetId)?.name ?? '未分组'} <span>▾</span>
                    </button>
                    {picker === 'taskSet' && (
                      <div className="popover">
                        <div className="item" onClick={() => setDraftTaskSet('')}>未分组{draftTaskSet === '' && <span className="check">✓</span>}</div>
                        {taskSets.map((s) => (
                          <div key={s.id} className="item" onClick={() => setDraftTaskSet(s.id)}>{s.name}{draftTaskSet === s.id && <span className="check">✓</span>}</div>
                        ))}
                        <div className="actions">
                          <button onClick={() => setPicker(null)}>取消</button>
                          <button className="primary" onClick={() => patchTask({ taskSetId: draftTaskSet || null })}>确定</button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
                <div className="prop-row"><span className="prop-label">截止日期</span><span>{formatDate(selected.dueDate)}</span></div>
                <div className="prop-row">
                  <span className="prop-label">标签</span>
                  <div className="popover-wrap tag-detail-wrap">
                    <div className="tag-chips">
                      {(selected.tagRefs ?? []).map((t) => (
                        <span key={t.id} className="tag-chip" style={{ '--tag-color': t.color ?? '#2563EB' } as React.CSSProperties}
                          title={`${t.groupName} / ${t.name}`}>{t.name}</span>
                      ))}
                      <button className="link-btn" onClick={() => setDetailTagOpen(!detailTagOpen)}>+ 设置标签</button>
                    </div>
                    {detailTagOpen && <div className="tag-detail-popover">
                      <TagPicker groups={tagGroups} tags={tags} selectedIds={selected.tagIds ?? []}
                        onChange={saveTaskTags} onQuickCreate={isAdmin ? quickCreateTag : undefined} />
                    </div>}
                  </div>
                </div>
                {subtasksEnabled && <div className="prop-row subtask-row">
                  <span className="prop-label">子任务</span>
                  <div className="subtask-panel">
                    <div className="subtask-head">
                      <span className="subtask-progress-text">完成 {selectedSubtaskStats.done}/{selectedSubtaskStats.total}</span>
                      <div className="subtask-progress"><i style={{ width: `${selectedSubtaskStats.percent}%` }} /></div>
                      {config?.task.subtasks.autoSuggest && (
                        <button className="link-btn" disabled={aiBusy} onClick={() => void suggestByRule()}>
                          {aiBusy ? '生成中…' : '按规则生成草稿'}
                        </button>
                      )}
                    </div>
                    {(selected.subtasks ?? []).length > 0 && <ul className="subtask-list">
                      {(selected.subtasks ?? []).map((s) => (
                        <li key={s.id} className={s.done ? 'done' : ''}>
                          <label><input type="checkbox" checked={s.done} onChange={() => toggleSubtask(s.id)} /><span>{s.title}</span></label>
                          <button type="button" className="subtask-del" title="删除子任务" onClick={() => removeSubtask(s.id)}>×</button>
                        </li>
                      ))}
                    </ul>}
                    <div className="subtask-add">
                      <input value={subtaskDraft} placeholder="添加子任务…" onChange={(e) => setSubtaskDraft(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') addSubtask(); }} />
                      <button type="button" disabled={!subtaskDraft.trim()} onClick={addSubtask}>添加</button>
                    </div>
                  </div>
                </div>}
                <div className="prop-row">
                  <span className="prop-label">AI 辅助</span>
                  <button className="link-btn" disabled={aiBusy} onClick={() => void splitWithAi()}>
                    {aiBusy ? '生成中…' : '拆分任务建议'}
                  </button>
                </div>
                {config?.notification.wecomEnabled && config?.notification.wecomCardEnabled !== false && (
                  <div className="prop-row">
                    <span className="prop-label">企微卡片</span>
                    <button className="link-btn" disabled={cardBusy} onClick={() => void pushTaskCard()}>
                      {cardBusy ? '推送中…' : '补发企微确认卡片'}
                    </button>
                  </div>
                )}
                <div className="prop-row">
                  <span className="prop-label">相关笔记</span>
                  <div className="dep-inline">
                    {relatedNotes.length ? relatedNotes.map((n) => (
                      <button key={n.id} className="link-btn" onClick={() => { setNoteFocusId(n.id); navigate('notes'); }}>{n.title}</button>
                    )) : <span className="muted">无</span>}
                    <button className="link-btn" disabled={cardBusy} onClick={() => void createNoteForTask()}>+ 新建并关联</button>
                  </div>
                </div>
                <div className="prop-row">
                  <span className="prop-label">前置任务</span>
                  <div className="dep-inline">
                    {(selected.dependsOn ?? []).length === 0 ? <span className="muted">无</span> : (
                      selected.dependsOn!.map((depId) => {
                        const dep = tasks.find((t) => t.id === depId);
                        return <span key={depId} className={`dep-chip${dep?.status === 'DONE' ? ' done' : ''}`} title={dep?.title}>
                          {dep?.code ?? depId}{dep?.status === 'DONE' ? ' ✓' : ' · 未完成'}
                        </span>;
                      })
                    )}
                    <button className="link-btn" onClick={() => setShowDeps(true)}>设置</button>
                  </div>
                </div>
                {config?.task.priority.enabled && selected.priority && (

                  <div className="prop-row"><span className="prop-label">优先级</span><span>{selected.priority}{selected.prioritySource === 'auto' && <small style={{ color: 'var(--muted)', marginLeft: 6 }}>自动</small>}</span></div>
                )}

                <div className="prop-row">
                  <span className="prop-label">附件</span>
                  <div className="attachment-list">
                    {attachments.map((a) => (
                      <div key={a.id} className="attachment-chip" title={`${a.fileName}（点击标注）`} onClick={() => a.mimeType.startsWith('image/') && setAnnotating(a)}>
                        {a.mimeType.startsWith('image/') ? <img src={a.url} alt={a.fileName} /> : <span className="file-icon">📄</span>}
                        <span className="chip-name">{a.fileName}</span>
                      </div>
                    ))}
                    <input ref={fileInputRef} type="file" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadFile(f); e.target.value = ''; }} />
                    <button className="add-attachment" onClick={() => fileInputRef.current?.click()}>+ 上传</button>
                  </div>
                </div>

                <div className="tabs">
                  <button className={tab === 'comments' ? 'active' : ''} onClick={() => setTab('comments')}>留言 {comments.length}</button>
                  <button className={tab === 'activity' ? 'active' : ''} onClick={() => setTab('activity')}>动态</button>
                </div>
                {tab === 'comments' ? (
                  comments.map((c) => (
                    <div className="comment" key={c.id}>
                      <Avatar name={c.authorName} small />
                      <div className="comment-body">
                        <div className="comment-meta"><span className="name">{c.authorName}</span><span className="time">{timeOf(c.createdAt)}</span></div>
                        <p>{c.content}</p>
                      </div>
                    </div>
                  ))
                ) : (
                  activities.map((a) => (
                    <div className="comment" key={a.id}>
                      <Avatar name={userName(a.actorId)} small />
                      <div className="comment-body">
                        <div className="comment-meta"><span className="name">{userName(a.actorId)}</span><span className="time">{timeOf(a.createdAt)}</span></div>
                        <p>{describeActivity(a.type, a.payload, users)}</p>
                      </div>
                    </div>
                  ))
                )}
              </div>
              <div className="composer">
                <input placeholder="写留言..." value={message} onChange={(e) => setMessage(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') sendComment(); }} />
                <button disabled={!message.trim()} onClick={sendComment}>发送</button>
              </div>
          </>
        </section>}

      </div>

      <nav className="mobile-nav">
        <button className={nav === 'home' ? 'active' : ''} onClick={() => navigate('home')}><span>⌂</span>工作台</button>
        <button className={nav === 'tasks' ? 'active' : ''} onClick={() => navigate('tasks')}><span>☰</span>任务</button>
        <button className={nav === 'personal' ? 'active' : ''} onClick={() => navigate('personal')}><span>☑</span>个人空间</button>
        <button className={nav === 'inbox' || nav === 'messages' ? 'active' : ''} onClick={() => navigate('inbox')}>
          <span>▣</span>消息{unread.total > 0 && <i className="mobile-nav-badge">{unread.total > 99 ? '99+' : unread.total}</i>}
        </button>
        <button className={mobileMore || ['calendar', 'stats', 'activities', 'projects', 'users', 'config'].includes(nav) ? 'active' : ''}
          onClick={() => setMobileMore(!mobileMore)}><span>⋯</span>更多</button>
        {mobileMore && <div className="mobile-more">
          <button onClick={() => { navigate('calendar'); setMobileMore(false); }}>日历</button>
          <button onClick={() => { navigate('messages'); setMobileMore(false); }}>会话消息</button>
          <button onClick={() => { navigate('stats'); setMobileMore(false); }}>统计看板</button>
          <button onClick={() => { navigate('reports'); setMobileMore(false); }}>报告中心</button>
          <button onClick={() => { navigate('notes'); setMobileMore(false); }}>笔记</button>
          <button onClick={() => { navigate('myTasks'); setMobileMore(false); }}>我的任务</button>
          <button onClick={() => { navigate('activities'); setMobileMore(false); }}>操作记录</button>
          {isAdmin && <>
            <button onClick={() => { navigate('projects'); setMobileMore(false); }}>项目管理</button>
            <button onClick={() => { navigate('users'); setMobileMore(false); }}>成员管理</button>
            <button onClick={() => { navigate('config'); setMobileMore(false); }}>系统设置</button>
          </>}
        </div>}
      </nav>
      {annotating && <Annotator attachment={annotating} onClose={() => setAnnotating(null)} onSaved={() => selected && api.get<Attachment[]>(`/tasks/${selected.id}/attachments`).then((v) => { if (selectedIdRef.current === selected.id) setAttachments(v); })} />}
      {showTemplates && <TemplatesPanel projectId={projectId} onCreated={() => loadTasks(projectId)} onClose={() => setShowTemplates(false)} />}
      {showTaskSets && <TaskSetsPanel projectId={projectId} sets={taskSets} onChange={() => loadTasks(projectId)} onClose={() => setShowTaskSets(false)} />}
      {showArchive && <ArchivePanel projectId={projectId} canRestore={canWriteProjectTasks} onClose={() => setShowArchive(false)} onRestored={() => loadTasks(projectId)} />}
      {showSearch && <GlobalSearch projects={projects} onClose={() => setShowSearch(false)} onOpenTask={openTaskById} />}
      {showDeps && selected && <DependencyPicker task={selected} tasks={tasks} onClose={() => setShowDeps(false)} onSave={(deps) => { patchTask({ dependsOn: deps }); track('set_dependency'); }} />}
      {batchConfirm && <StatusConfirmDialog
        message={`选中的 ${batchConfirm.count} 条任务中有 ${batchConfirm.backward} 条将回退/重开状态，确定统一改为「${batchConfirm.target}」？`}
        confirmLabel="确认切换"
        onConfirm={() => { const run = batchConfirm.run; setBatchConfirm(null); run(); }}
        onCancel={() => setBatchConfirm(null)} />}
      {showProfile && <ProfileDialog me={me} onClose={() => setShowProfile(false)}
        onUpdated={async (u) => {
          if (u) setMe(u);
          else setMe(await api.get<MeUser>('/auth/me'));
          await reloadBase().catch(() => {});
        }} />}
      {showNewTask && <NewTaskDialog users={users} projects={writableProjects} sets={taskSets}
        tagGroups={tagGroups} tags={tags} onQuickCreateTag={isAdmin ? quickCreateTag : undefined}
        defaultProjectId={canWriteProjectTasks ? projectId : undefined} defaultTarget={nav === 'home' ? 'personal' : 'project'}
        initialDueDate={newTaskDueDate} defaultAssigneeId={me.id}
        subtasksEnabled={subtasksEnabled} subtasksAutoSuggest={!!config?.task.subtasks.autoSuggest}
        onCreatePersonal={createPersonalTask} onCreateProject={createProjectTask}
        onClose={() => { setNewTaskDueDate(undefined); setShowNewTask(false); }} />}
      {aiSuggestions && <div className="modal-backdrop" onClick={() => setAiSuggestions(null)}>
        <div className="modal" onClick={(e) => e.stopPropagation()}>
          <div className="modal-head"><h3>{suggestionSource === 'ai' ? 'AI 任务拆分建议' : '子任务草稿建议'}</h3><button onClick={() => setAiSuggestions(null)}>×</button></div>
          <div className="modal-body">
            <div className="rec-notice">{suggestionSource === 'ai'
              ? '以下为 AI 生成的草稿建议，不会自动写入任务；勾选后确认才会添加为子任务。'
              : '以下为按自动建议规则生成的子任务草稿，勾选后确认才会添加，不会自动写库。'}</div>
            {aiSuggestions.length === 0 ? <div className="empty">未获得有效建议</div> : aiSuggestions.map((s, i) => (
              <label key={i} className="ai-suggest-row">
                <input type="checkbox" checked={aiPicked.has(i)} onChange={(e) => setAiPicked((prev) => {
                  const n = new Set(prev); e.target.checked ? n.add(i) : n.delete(i); return n;
                })} />
                <div><strong>{s.title}</strong>{s.hint && <small>{s.hint}</small>}</div>
              </label>
            ))}
          </div>
          <div className="modal-foot">
            <button onClick={() => setAiSuggestions(null)}>取消</button>
            <button className="primary" disabled={!aiPicked.size} onClick={() => {
              const picked = aiSuggestions.filter((_, i) => aiPicked.has(i));
              const extra = picked.map((s) => ({ id: makeSubtaskId(), title: s.title.trim(), done: false }));
              void patchTask({ subtasks: [...(selected?.subtasks ?? []), ...extra] });
              setAiSuggestions(null);
            }}>添加 {aiPicked.size} 条子任务</button>
          </div>
        </div>
      </div>}
      {showProjectSettings && canEditProject && projects.find((p) => p.id === projectId) && <ProjectDialog
        mode="settings" title="项目设置" submitLabel="保存项目信息"
        project={projects.find((p) => p.id === projectId)!} projects={projects} users={users} meId={me.id}
        canManageOwner={isAdmin || projects.find((p) => p.id === projectId)!.ownerId === me.id}
        onClose={() => setShowProjectSettings(false)}
        onSaved={() => { void reloadBase().catch(() => {}); setNotice('项目信息已更新'); }} />}
      {recordProject && <EventRecordDialog project={recordProject} existingRecords={recordList} focusVersion={recordFocusVersion}
        onOpenTask={(id) => { setRecordProject(null); void openTaskById(id); }}
        onClose={() => setRecordProject(null)}
        onAiDraft={aiDraft}
        onClosed={() => {
          void reloadBase().then((ps) => {
            const fresh = ps.find((x) => x.id === recordProject.id);
            if (fresh) setRecordProject(fresh);
            return api.get<ProjectRecord[]>(`/projects/${recordProject.id}/records`);
          }).then(setRecordList).catch(() => {});
        }} />}
      {notice && <div role="status" onClick={() => setNotice('')} style={{ position: 'fixed', bottom: 62, right: 20, background: '#15803D', color: '#fff', padding: '10px 16px', borderRadius: 8, cursor: 'pointer', zIndex: 200 }}>{notice} · 点击关闭</div>}
      {error && <div role="alert" aria-live="assertive" onClick={() => setError('')} style={{ position: 'fixed', bottom: 20, right: 20, background: '#DC2626', color: '#fff', padding: '10px 16px', borderRadius: 8, cursor: 'pointer', zIndex: 200 }}>{error} · 点击关闭</div>}
    </div>
  );
}

function Group({ title, open, onToggle, children }: { title: string; open: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <div>
      <div className="group-head" onClick={onToggle}><span className={`chev${open ? '' : ' collapsed'}`}>⌄</span>{title}</div>
      {open && children}
    </div>
  );
}

const TaskRow = memo(function TaskRow({ task, selected, wide, statuses, userName, onSelect, checked, onCheck, onToggleStatus, noteCount = 0, subtasksEnabled = true }: {
  task: Task; selected: boolean; wide?: boolean; statuses: StatusConfig[]; userName: string;
  onSelect: () => void; checked: boolean; onCheck: (c: boolean) => void; onToggleStatus: (status: TaskStatus) => void;
  noteCount?: number; subtasksEnabled?: boolean;
}) {
  const subStats = subtaskStats(task.subtasks ?? []);
  return (
    <div className={`task-row${selected ? ' selected' : ''}`} onClick={onSelect}>
      {wide && <div className="cell-code">{task.code}</div>}
      <div className="task-name">
        <input type="checkbox" checked={checked} onClick={(e) => e.stopPropagation()} onChange={(e) => onCheck(e.target.checked)} />
        <StatusSwitcher compact status={task.status} statuses={statuses} title={task.title}
          onChange={onToggleStatus} />
        <StatusQuickButton status={task.status} statuses={statuses} title={task.title}
          onChange={onToggleStatus} />
        <span>{task.title}</span>
        {noteCount > 0 && <button type="button" className="note-count-badge" title={`${noteCount} 篇相关笔记`}
          onClick={(e) => { e.stopPropagation(); onSelect(); }}>笔记 {noteCount}</button>}
        {subtasksEnabled && subStats.total > 0 && <span className="subtask-count-badge" title={`子任务完成 ${subStats.done}/${subStats.total}`}>
          子任务 {subStats.done}/{subStats.total}</span>}
        {(task.tagRefs ?? []).slice(0, 3).map((t) => (
          <span key={t.id} className="tag-chip mini" style={{ '--tag-color': t.color ?? '#2563EB' } as React.CSSProperties}>{t.name}</span>
        ))}
      </div>
      {wide && <div className="cell-status">
        <span className={`state-mark ${task.status}`} />{statuses.find((s) => s.key === task.status)?.label ?? STATUS_LABEL[task.status]}
      </div>}
      <div className="cell-user"><Avatar name={userName} small />{userName}</div>
      <div className={`cell-date${isOverdue(task.dueDate, task.status) ? ' overdue' : ''}`}>{formatDate(task.dueDate)}</div>
    </div>
  );
});

const PRIORITY_LABEL: Record<string, string> = { HIGH: '高', MEDIUM: '中', LOW: '低', URGENT: '紧急' };

function describeActivity(type: string, payload: Record<string, unknown>, users: User[] = []) {
  const nameOf = (id: unknown) => users.find((u) => u.id === String(id))?.name ?? String(id ?? '未分配');
  switch (type) {
    case 'STATUS_CHANGED': return `将状态从 ${STATUS_LABEL[String(payload.from)] ?? String(payload.from)} 改为 ${STATUS_LABEL[String(payload.to)] ?? String(payload.to)}`;
    case 'ASSIGNEE_CHANGED': return `将负责人从 ${nameOf(payload.from)} 改为 ${nameOf(payload.to)}`;
    case 'COMMENT_ADDED': return `留言：${String(payload.content)}`;
    case 'TASK_CREATED': return `创建了任务 ${String(payload.code)}`;
    case 'TASK_DELETED': return `删除了任务 ${String(payload.code ?? '')}`;
    case 'DUE_DATE_CHANGED': return `调整截止日期：${String(payload.from ?? '—')} → ${String(payload.to ?? '—')}`;
    case 'PRIORITY_CHANGED': return `调整优先级为 ${PRIORITY_LABEL[String(payload.to)] ?? String(payload.to)}`;
    case 'DEPENDENCY_CHANGED': return '调整了前置任务';
    case 'ATTACHMENT_ADDED': return `上传了附件 ${String(payload.fileName ?? '')}`;
    case 'BATCH_CHANGED': return '批量修改了任务';
    case 'CONFIG_CHANGED': return '更新了系统配置';
    case 'SUBTASK_CHANGED': return '更新了子任务';
    case 'PROJECT_CLOSED': return '结项并生成事件折叠记录单';
    case 'PROJECT_REOPENED': return '重新开放了项目';
    default: return type;
  }
}
