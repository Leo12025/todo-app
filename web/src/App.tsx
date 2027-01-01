import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppConfig, Attachment, CalendarEvent, CalendarEventLink, CalendarEventList, Comment, HomeTask, Paged, Project, ProjectCollection, ProjectRecord, StatusConfig, Tag, TagGroup, Task, TaskCreateDefaults, TaskSensitivity, TaskSet, TaskStatus, TaskVisibilityInfo, UnreadSummary, User } from '@shared/types';
import { DEFAULT_TASK_CREATE_DEFAULTS, resolveDefaultDueDate } from '@shared/taskDefaults';
import { api, ApiError, isAbortError } from './api';
import { useLiveEvents, type LiveKind } from './hooks/useLiveEvents';
import { ActivitiesPage, MessageCenterPage, type MessageCenterTab } from './pages/Pages';
import { ConfigPage } from './pages/AdminSettings';
import { StatsPage, DependencyPicker } from './pages/Analytics';
import { ReportsPage } from './pages/Reports';
import { NotesPage } from './pages/Notes';
import { MyTasksPage, type MyTaskFilter } from './pages/MyTasks';
import { ProjectsPage, UsersPage } from './pages/Admin';
import { PersonalPage } from './pages/Personal';
import { LoginPage, BindPage, type MeUser } from './pages/Auth';
import { BrandLogo, applyBrandChrome } from './components/BrandLogo';
import { HomePage } from './pages/Home';
import { ProjectHubPage } from './pages/ProjectHub';
import Annotator from './components/Annotator';
import AttachmentPreview, { AttachmentThumb } from './components/AttachmentPreview';
import { ATTACHMENT_ACCEPT, MAX_ATTACHMENT_BYTES, formatFileSize, isInlineImageUrl } from '@shared/attachments';
import { addCalendarDays, shiftCalendarMonth } from '@shared/datePhrase';
import { chinaDate, chinaDayEndMs, formatChinaTime } from '@shared/timezone';
import { makeSubtaskId, normalizeSubtasks, subtaskStats } from '@shared/subtasks';
import type { Subtask } from '@shared/types';
import { Kanban, CalendarView, type CalendarTask,
  BatchBar, TemplatesPanel, ArchivePanel, GlobalSearch, NewTaskDialog, TaskSetsPanel, useBusinessToday } from './components/Views';
import { CalendarTimeline, RelatedEvents, type EventDraft } from './components/CalendarTimeline';
import { TagPicker } from './components/TagPicker';
import { ActualTimeSummary, isoToLocalInput, localInputToIso } from './components/TaskTimeFields';
import { chinaDateTimeLabel } from '@shared/timezone';
import { formatDurationMinutes, plannedDurationMinutes } from '@shared/taskTime';
import { ProfileDialog } from './components/ProfileDialog';
import { EventRecordDialog } from './components/EventRecordDialog';
import { PageShell } from './components/PageShell';
import { readPref, writePref } from './components/userPrefs';
import { ProjectDialog } from './components/ProjectDialog';
import { VirtualList } from './components/VirtualList';
import { StatusSwitcher, StatusQuickButton, StatusConfirmDialog, InactiveStatusActions, STATUS_LABEL, needsStatusConfirm, statusLabel } from './components/StatusSwitcher';
import { isActiveStatus, isDoneStatus, isInactiveStatus } from '@shared/status';

type NavKey = 'home' | 'tasks' | 'calendar' | 'myTasks' | 'personal' | 'notes' | 'inbox' | 'messages' | 'activities' | 'stats' | 'reports' | 'projects' | 'users' | 'config';
const NAV_KEYS: NavKey[] = ['home', 'tasks', 'calendar', 'myTasks', 'personal', 'notes', 'inbox', 'messages', 'activities', 'stats', 'reports', 'projects', 'users', 'config'];
const ADMIN_NAV_KEYS: NavKey[] = ['projects', 'users', 'config'];
const NAV_LABEL: Record<NavKey, string> = {
  home: '工作台', tasks: '项目任务', calendar: '日历', myTasks: '我的任务',
  personal: '个人空间', notes: '笔记', inbox: '消息中心', messages: '会话消息',
  activities: '操作记录', stats: '统计看板', reports: '报告中心',
  projects: '项目管理', users: '成员管理', config: '系统设置',
};
const SECONDARY_NAV_KEYS: NavKey[] = ['calendar', 'myTasks', 'personal', 'notes', 'inbox', 'messages', 'activities', 'stats', 'reports'];
const MORE_GROUPS: { title: string; keys: NavKey[] }[] = [
  { title: '个人效率', keys: ['myTasks', 'calendar', 'personal', 'notes'] },
  { title: '消息与归档', keys: ['inbox', 'messages', 'stats', 'reports', 'activities'] },
  { title: '管理', keys: ['projects', 'users', 'config'] },
];

type TaskWithVersion = Task & { version?: number };
/** 游标分页响应（后端 keyset 分页，不走 COUNT） */
type CursorPaged<T> = { items: T[]; nextCursor: string | null; hasMore: boolean; limit: number };
type ListEntry = { kind: 'group'; key: string; title: string; open: boolean; onToggle: () => void }
  | { kind: 'task'; key: string; task: TaskWithVersion };
type ViewMode = 'list' | 'kanban' | 'calendar' | 'notes';
const SENSITIVITY_LABEL: Record<TaskSensitivity, string> = { normal: '普通', sensitive: '敏感', confidential: '机密' };
const MAX_UPLOAD_BYTES = MAX_ATTACHMENT_BYTES;
const ALLOWED_UPLOAD_EXTS = new RegExp(`(${ATTACHMENT_ACCEPT.split(',')
  .map((e) => e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|')})$`, 'i');
const CAMERA_EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
};
/** 后端 keyset 游标需显式带 cursor 参数才命中（避免 COUNT）；空 due 起始游标覆盖全部非空截止日任务 */
const encodeCursor = (v: { id: string; due: string | null }) =>
  btoa(JSON.stringify(v)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const CURSOR_START = encodeCursor({ id: '', due: '' });
/** 首屏为空时兜底：覆盖全部未排期（due_date IS NULL）任务 */
const CURSOR_START_NULL = encodeCursor({ id: '', due: null });

const DEV = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV)
  || /^(localhost|127\.0\.0\.1|0\.0\.0\.0)$/.test(location.hostname);
// 模块级守卫：StrictMode 双调用 / HMR 重挂载时只启动一次引导流程
let appBootStarted = false;
function devWarn(label: string, e?: unknown) { if (DEV) console.warn(`[todo] ${label}`, e); }
/** 静默失败只在开发环境留痕，不打扰用户也不影响主流程 */
const swallow = (label: string) => (e: unknown) => devWarn(label, e);

// URL 查询参数 → 界面状态（刷新 / 前进后退时恢复）
interface UrlSyncState {
  viewMode: ViewMode; query: string; selectedTagIds: string[]; quickFilter: QuickFilter;
  myTaskFilter: MyTaskFilter; selectedId: string;
}
const MY_TASK_FILTERS: MyTaskFilter[] = ['open', 'overdue', 'dueSoon', 'doneToday'];
function readUrlState(qs: URLSearchParams) {
  const vm = qs.get('mode');
  const qf = qs.get('quick');
  const mf = qs.get('myFilter');
  return {
    viewMode: (vm === 'list' || vm === 'kanban' || vm === 'calendar' || vm === 'notes' ? vm : null) as ViewMode | null,
    query: qs.get('q') ?? '',
    selectedTagIds: (qs.get('tags') ?? '').split(',').filter(Boolean),
    quickFilter: (['all', 'todo', 'overdue', 'dueSoon'].includes(qf ?? '') ? qf : 'all') as QuickFilter,
    myTaskFilter: (MY_TASK_FILTERS.includes(mf as MyTaskFilter) ? mf : 'open') as MyTaskFilter,
    task: qs.get('task') ?? '',
  };
}
/** 保留目标地址已有的深链参数（conversation / view / date 等），只覆盖同步状态的键 */
function withSyncedState(target: string, state: UrlSyncState) {
  const u = new URL(target, location.href);
  const set = (k: string, v: string) => v ? u.searchParams.set(k, v) : u.searchParams.delete(k);
  set('mode', state.viewMode === 'list' ? '' : state.viewMode);
  set('q', state.query.trim());
  set('tags', state.selectedTagIds.join(','));
  set('quick', state.quickFilter === 'all' ? '' : state.quickFilter);
  set('myFilter', state.myTaskFilter === 'open' ? '' : state.myTaskFilter);
  set('task', state.selectedId);
  const search = u.searchParams.toString();
  return `${u.pathname}${search ? `?${search}` : ''}`;
}

// 轻量埋点：失败静默（开发环境留痕），不影响主流程
function track(event: string, payload?: Record<string, unknown>) {
  api.post('/telemetry', { event, payload }).catch(swallow('埋点上报失败'));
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

function isOverdue(date: string | null, status: TaskStatus, statuses?: StatusConfig[]) {
  if (!date || !isActiveStatus(status, statuses)) return false;
  return chinaDayEndMs(date) < Date.now();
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
function isDueWithin(date: string | null, status: TaskStatus, days: number, statuses?: StatusConfig[]) {
  if (!date || !isActiveStatus(status, statuses)) return false;
  const left = chinaDayEndMs(date) - Date.now();
  return left >= 0 && left <= days * 86400000;
}

type QuickFilter = 'all' | 'todo' | 'overdue' | 'dueSoon';
const NO_STATUS_OPTIONS: StatusConfig[] = [];

function timeOf(iso: string) {
  return formatChinaTime(iso, { hour: '2-digit', minute: '2-digit' });
}

export default function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [collections, setCollections] = useState<ProjectCollection[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [config, setConfig] = useState<AppConfig | null>(null);
  // 品牌名/主色随后台配置变化（含设置页保存后），同步标签标题与移动端主题色
  const brandName = config?.brand.name;
  const brandColor = config?.brand.primaryColor;
  useEffect(() => {
    if (brandName || brandColor) applyBrandChrome({ name: brandName, primaryColor: brandColor });
  }, [brandName, brandColor]);
  const [projectId, setProjectId] = useState('');
  const projectIdRef = useRef('');
  projectIdRef.current = projectId;
  // /tasks 为项目中心，/tasks/:id 为具体项目；空串表示停留在项目中心
  const [taskRouteId, setTaskRouteId] = useState('');
  const [tasks, setTasks] = useState<TaskWithVersion[]>([]);
  const projectsRef = useRef<Project[]>([]);
  projectsRef.current = projects;
  const [taskSets, setTaskSets] = useState<TaskSet[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const selectedIdRef = useRef('');
  selectedIdRef.current = selectedId;
  const [comments, setComments] = useState<Comment[]>([]);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [tab, setTab] = useState<'comments' | 'activity'>('comments');
  const [activities, setActivities] = useState<{ id: string; type: string; payload: Record<string, unknown>; createdAt: string; actorId: string }[]>([]);
  const [query, setQuery] = useState(() => readUrlState(new URLSearchParams(location.search)).query);
  const [debouncedQuery, setDebouncedQuery] = useState(query);
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(query), 250);
    return () => window.clearTimeout(t);
  }, [query]);
  const [quickFilter, setQuickFilter] = useState<QuickFilter>(() => readUrlState(new URLSearchParams(location.search)).quickFilter);
  const [showDone, setShowDone] = useState(true);
  const [showTodo, setShowTodo] = useState(true);
  const [showInactive, setShowInactive] = useState(false);
  const [picker, setPicker] = useState<'assignee' | 'taskSet' | null>(null);
  const [draftAssignee, setDraftAssignee] = useState('');
  const [draftTaskSet, setDraftTaskSet] = useState<string>('');
  const [planTimeOpen, setPlanTimeOpen] = useState(false);
  const [draftPlanStart, setDraftPlanStart] = useState('');
  const [draftPlanEnd, setDraftPlanEnd] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [nav, setNav] = useState<NavKey>('tasks');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const [viewMode, setViewMode] = useState<ViewMode>(() => readUrlState(new URLSearchParams(location.search)).viewMode ?? 'list');
  const [kanbanBy, setKanbanBy] = useState<'status' | 'taskSet'>('status');
  const [calendarMode, setCalendarMode] = useState<'month' | 'week' | 'timeline'>('month');
  const businessTodayStr = useBusinessToday();
  const [calendarCursor, setCalendarCursor] = useState('');
  const [showMyCalendar, setShowMyCalendar] = useState(() => {
    try { return localStorage.getItem('xudian_calendar_show_my') === '1'; } catch { return false; }
  });
  const [myCalendarTasks, setMyCalendarTasks] = useState<HomeTask[]>([]);
  const [calendarEvents, setCalendarEvents] = useState<CalendarEvent[]>([]);
  // 反向入口（任务详情「+ 建日程」）传入时间轴的预填草稿
  const [calendarDraft, setCalendarDraft] = useState<EventDraft | null>(null);
  // 只有真正影响日历的操作才递增，避免每次 tasks 变化都重发三个月范围的请求
  const [calendarVersion, setCalendarVersion] = useState(0);
  const bumpCalendar = useCallback(() => setCalendarVersion((v) => v + 1), []);
  const calendarReqRef = useRef(0);
  const calendarAbortRef = useRef<AbortController | null>(null);
  const [newTaskDueDate, setNewTaskDueDate] = useState<string | undefined>(undefined);
  const [personalFocusId, setPersonalFocusId] = useState('');
  const [noteFocusId, setNoteFocusId] = useState('');
  const [relatedNotes, setRelatedNotes] = useState<import('@shared/types').Note[]>([]);
  const [noteCounts, setNoteCounts] = useState<Record<string, number>>({});
  const [selectedRows, setSelectedRows] = useState<Set<string>>(new Set());
  const [batchConfirm, setBatchConfirm] = useState<{ count: number; backward: number; target: string; run: () => void } | null>(null);
  const [annotating, setAnnotating] = useState<Attachment | null>(null);
  const [previewing, setPreviewing] = useState<Attachment | null>(null);
  const [attachmentDragOver, setAttachmentDragOver] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [showTaskSets, setShowTaskSets] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [showDeps, setShowDeps] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [showNewTask, setShowNewTask] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [mobileMore, setMobileMore] = useState(false);
  const [topbarMenu, setTopbarMenu] = useState<'more' | 'user' | 'msg' | null>(null);
  const topbarRef = useRef<HTMLElement>(null);
  const [recentNav, setRecentNav] = useState<NavKey[]>(() =>
    readPref<NavKey[]>('xudian_recent_nav', []).filter((k): k is NavKey => NAV_KEYS.includes(k)),
  );
  const navHistoryRef = useRef<NavKey[]>([]);
  const goBackRef = useRef<() => void>(() => {});
  const [me, setMe] = useState<MeUser | null>(null);
  const meRef = useRef<MeUser | null>(null);
  meRef.current = me;
  const [authChecked, setAuthChecked] = useState(false);
  const [autoLoginPending, setAutoLoginPending] = useState(false);
  const [cardBusy, setCardBusy] = useState(false);
  const [tagGroups, setTagGroups] = useState<TagGroup[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>(() => readUrlState(new URLSearchParams(location.search)).selectedTagIds);
  // 服务端分页：筛选与页码都下推，使 total 与列表口径一致
  const [taskPage, setTaskPage] = useState(1);
  const [taskPageSize, setTaskPageSize] = useState(200);
  const [taskTotal, setTaskTotal] = useState(0);
  // 游标模式：不需要总数与页码，用本地游标栈支持「返回上一页」
  const [cursorMode, setCursorMode] = useState(false);
  const cursorModeRef = useRef(false);
  cursorModeRef.current = cursorMode;
  const [cursorStack, setCursorStack] = useState<(string | null)[]>([]);
  const cursorStackRef = useRef<(string | null)[]>([]);
  cursorStackRef.current = cursorStack;
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMoreCursor, setHasMoreCursor] = useState(false);
  const [visibilityInfo, setVisibilityInfo] = useState<TaskVisibilityInfo | null>(null);
  const [visibilityOpen, setVisibilityOpen] = useState(false);
  const [visibilityDraft, setVisibilityDraft] = useState<{ sensitivity: TaskSensitivity; viewerIds: string[] }>({ sensitivity: 'normal', viewerIds: [] });
  const [visibilityBusy, setVisibilityBusy] = useState(false);
  const taskPageRef = useRef(1);
  taskPageRef.current = taskPage;
  const taskPageSizeRef = useRef(200);
  taskPageSizeRef.current = taskPageSize;
  const queryRef = useRef(debouncedQuery);
  queryRef.current = debouncedQuery;
  const quickFilterRef = useRef(quickFilter);
  quickFilterRef.current = quickFilter;
  const filterLoadKeyRef = useRef('');
  const loadedProjectRef = useRef('');
  const [tagFilterOpen, setTagFilterOpen] = useState(false);
  const [detailTagOpen, setDetailTagOpen] = useState(false);
  const [recordProject, setRecordProject] = useState<Project | null>(null);
  const [recordList, setRecordList] = useState<ProjectRecord[]>([]);
  const [recordFocusVersion, setRecordFocusVersion] = useState(0);
  const [showProjectSettings, setShowProjectSettings] = useState(false);
  const [myTaskFilter, setMyTaskFilter] = useState<MyTaskFilter>(() => {
    const qsMy = new URLSearchParams(location.search).get('myFilter');
    return MY_TASK_FILTERS.includes(qsMy as MyTaskFilter)
      ? qsMy as MyTaskFilter
      : readPref<MyTaskFilter>('xudian_my_tasks_filter', 'open', MY_TASK_FILTERS);
  });
  const changeMyTaskFilter = (f: MyTaskFilter) => { setMyTaskFilter(f); writePref('xudian_my_tasks_filter', f); };
  const [homeDueSoonDays, setHomeDueSoonDays] = useState(3);
  const [taskDefaults, setTaskDefaults] = useState<TaskCreateDefaults>(DEFAULT_TASK_CREATE_DEFAULTS);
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
  const openTaskByIdRef = useRef<(id: string) => Promise<void>>(async () => {});
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = localStorage.getItem('todo:theme');
      if (saved === 'dark' || saved === 'light') return saved;
    } catch { /* 隐私模式禁用存储 */ }
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });
  const themeExplicitRef = useRef(false);
  try { themeExplicitRef.current = localStorage.getItem('todo:theme') === 'dark' || localStorage.getItem('todo:theme') === 'light'; } catch { /* 忽略 */ }
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => { if (!themeExplicitRef.current) setTheme(e.matches ? 'dark' : 'light'); };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const toggleTheme = useCallback(() => {
    setTheme((t) => {
      const next = t === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem('todo:theme', next); } catch { /* 隐私模式禁用存储 */ }
      return next;
    });
  }, []);

  const tasksReqRef = useRef(0);
  const tasksAbortRef = useRef<AbortController | null>(null);
  const baseReqRef = useRef(0);
  const baseAbortRef = useRef<AbortController | null>(null);
  const unreadReqRef = useRef(0);

  const loadTasks = useCallback(async (id: string, opts?: { page?: number; pageSize?: number }): Promise<TaskWithVersion[]> => {
    const token = ++tasksReqRef.current;
    tasksAbortRef.current?.abort();
    const ctrl = new AbortController();
    tasksAbortRef.current = ctrl;
    const tf = selectedTagIdsRef.current;
    let page = opts?.page ?? taskPageRef.current;
    if (loadedProjectRef.current !== id) {
      loadedProjectRef.current = id;
      page = 1;
      cursorStackRef.current = [];
      setCursorStack([]);
      setNextCursor(null);
      setHasMoreCursor(false);
    }
    const pageSize = opts?.pageSize ?? taskPageSizeRef.current;
    const q = queryRef.current.trim();
    const quick = quickFilterRef.current;
    const useCursor = cursorModeRef.current;
    const stack = cursorStackRef.current;
    const cursor = (stack.length ? stack[stack.length - 1] : null) ?? CURSOR_START;
    const params = new URLSearchParams({ sort: 'dueDate', limit: String(pageSize) });
    if (useCursor) {
      params.set('cursor', cursor);
    } else {
      params.set('offset', String((page - 1) * pageSize));
    }
    if (tf.length) params.set('tagIds', tf.join(','));
    if (q) params.set('q', q);
    if (quick !== 'all') params.set('quick', quick);
    try {
      let [listData, sets, noteData] = await Promise.all([
        api.get<TaskWithVersion[] | Paged<TaskWithVersion> | CursorPaged<TaskWithVersion>>(`/projects/${id}/tasks?${params}`, ctrl.signal),
        api.get<TaskSet[]>(`/projects/${id}/tasksets`, ctrl.signal),
        api.get<{ counts: Record<string, number> }>(`/notes/counts?projectId=${id}`, ctrl.signal).catch((e) => { devWarn('笔记数量读取失败', e); return { counts: {} }; }),
      ]);
      // 无已排期任务时（全部 dueDate 为空），首屏回退到未排期起始游标
      if (useCursor && !stack.length && !Array.isArray(listData) && 'nextCursor' in listData && listData.items.length === 0 && token === tasksReqRef.current) {
        const fallback = new URLSearchParams(params);
        fallback.set('cursor', CURSOR_START_NULL);
        listData = await api.get<CursorPaged<TaskWithVersion>>(`/projects/${id}/tasks?${fallback}`, ctrl.signal);
      }
      const list = Array.isArray(listData) ? listData : listData.items;
      const total = Array.isArray(listData) ? listData.length : 'total' in listData ? listData.total : 0;
      const next = !Array.isArray(listData) && 'nextCursor' in listData ? listData.nextCursor : null;
      const more = !Array.isArray(listData) && 'hasMore' in listData ? listData.hasMore : false;
      // 快速切换项目/筛选时，过期响应不得覆盖当前项目列表
      if (token !== tasksReqRef.current) return list;
      setTasks(list); setTaskSets(sets); setNoteCounts(noteData.counts ?? {});
      setTaskTotal(total);
      if (useCursor) {
        setNextCursor(next); setHasMoreCursor(more);
        taskPageRef.current = 1; setTaskPage(1);
      } else {
        taskPageRef.current = page; setTaskPage(page);
      }
      return list;
    } finally {
      if (tasksAbortRef.current === ctrl) tasksAbortRef.current = null;
    }
  }, []);

  const reloadBase = useCallback(async (): Promise<Project[]> => {
    const token = ++baseReqRef.current;
    baseAbortRef.current?.abort();
    const ctrl = new AbortController();
    baseAbortRef.current = ctrl;
    const s = ctrl.signal;
    // 9 个请求互不牵连：只把成功的结果写入界面
    const results = await Promise.allSettled([
      api.get<Project[]>('/projects', s),
      api.get<ProjectCollection[]>('/collections', s),
      api.get<User[]>('/users', s),
      api.get<AppConfig>('/config', s),
      api.get<TagGroup[]>('/tag-groups', s),
      api.get<Tag[]>('/tags', s),
      api.get<{ layout: { dueSoonDays: number } }>('/home/layout', s),
      api.get<UnreadSummary>('/message-center/unread', s),
      api.get<TaskCreateDefaults>('/task-defaults', s),
    ]);
    if (token !== baseReqRef.current) return projectsRef.current;
    const value = <T,>(i: number): T | undefined => results[i].status === 'fulfilled' ? results[i].value as T : undefined;
    results.forEach((r, i) => { if (r.status === 'rejected' && !isAbortError(r.reason)) devWarn(`基础数据请求失败 #${i}`, r.reason); });
    const p = value<Project[]>(0); const col = value<ProjectCollection[]>(1); const u = value<User[]>(2);
    const c = value<AppConfig>(3); const tg = value<TagGroup[]>(4); const ts = value<Tag[]>(5);
    const homeLayout = value<{ layout: { dueSoonDays: number } }>(6); const unreadSummary = value<UnreadSummary>(7);
    const defaults = value<TaskCreateDefaults>(8);
    if (p) setProjects(p);
    if (col) setCollections(col);
    if (u) setUsers(u);
    if (c) setConfig(c);
    if (tg) setTagGroups(tg);
    if (ts) setTags(ts);
    if (homeLayout) setHomeDueSoonDays(homeLayout?.layout?.dueSoonDays ?? 3);
    if (unreadSummary) setUnread(unreadSummary);
    if (defaults) setTaskDefaults(defaults);
    if (!p) throw new ApiError('基础数据加载失败，请重试', 0, 0, results[0].status === 'rejected' ? (results[0].reason as ApiError)?.reason ?? 'network' : 'network');
    return p;
  }, []);

  // 筛选或每页条数变化时重置到第 1 页并重新请求服务端（首屏由引导流程加载，避免重复）
  useEffect(() => {
    if (!projectId || !authChecked) return;
    const key = `${debouncedQuery}|${quickFilter}|${selectedTagIds.join(',')}|${taskPageSize}`;
    const first = filterLoadKeyRef.current === '';
    if (filterLoadKeyRef.current === key) return;
    filterLoadKeyRef.current = key;
    if (first) return;
    taskPageRef.current = 1;
    setTaskPage(1);
    cursorStackRef.current = [];
    setCursorStack([]);
    setNextCursor(null);
    setHasMoreCursor(false);
    loadTasks(projectId).catch(swallow('筛选加载失败'));
  }, [projectId, authChecked, debouncedQuery, quickFilter, selectedTagIds, taskPageSize, loadTasks]);

  const refreshUnread = useCallback(() => {
    const token = ++unreadReqRef.current;
    api.get<UnreadSummary>('/message-center/unread')
      .then((v) => { if (token === unreadReqRef.current) setUnread(v); })
      .catch(swallow('未读数量刷新失败'));
  }, []);

  /** 409 乐观锁冲突：提示后自动重载，不用整表强制覆盖其它成功结果 */
  const onConflictReload = useCallback(() => {
    setNotice('任务已被他人更新，正在刷新…');
    window.setTimeout(() => {
      if (projectIdRef.current) void loadTasks(projectIdRef.current).catch(swallow('冲突后重载失败'));
      void reloadBase().catch(swallow('冲突后基础数据重载失败'));
      bumpCalendar();
    }, 400);
  }, [loadTasks, reloadBase, bumpCalendar]);
  const handleOptimisticError = useCallback((e: unknown, label: string) => {
    const conflict = e instanceof ApiError && e.status === 409;
    setError(conflict
      ? `${e.message}（已回滚并自动刷新）`
      : `${e instanceof Error && e.message ? e.message : label}（已回滚）`);
    if (conflict) onConflictReload();
    else if (!isAbortError(e)) devWarn(label, e);
  }, [onConflictReload]);

  // SSE 只触发数据刷新（GET），不发起写请求，避免广播造成无限刷新循环
  const liveRefresh = useCallback((kinds: LiveKind[]) => {
    const needBase = kinds.some((k) => k === 'config' || k === 'project' || k === 'inbox' || k === 'message');
    if (needBase || kinds.includes('task')) void reloadBase().catch(swallow('实时刷新基础数据失败'));
    if (kinds.includes('task') || kinds.includes('project') || kinds.includes('config')) {
      if (projectIdRef.current) void loadTasks(projectIdRef.current).catch(swallow('实时刷新任务失败'));
      bumpCalendar();
    }
    if (kinds.includes('inbox') || kinds.includes('message')) refreshUnread();
  }, [reloadBase, loadTasks, refreshUnread, bumpCalendar]);
  useLiveEvents(!!me && authChecked && (config?.features?.realtime ?? true), liveRefresh);

  const [route, setRoute] = useState(location.pathname);
  const urlSyncRef = useRef<UrlSyncState>({ viewMode, query, selectedTagIds, quickFilter, myTaskFilter, selectedId });
  urlSyncRef.current = { viewMode, query, selectedTagIds, quickFilter, myTaskFilter, selectedId };

  /** 从 URL 恢复界面状态（popstate / 刷新深链） */
  const applyUrlState = useCallback((qs: URLSearchParams, withTask = true) => {
    const s = readUrlState(qs);
    if (s.viewMode) setViewMode(s.viewMode);
    setQuery(s.query);
    setSelectedTagIds(s.selectedTagIds);
    setQuickFilter(s.quickFilter);
    const mf = qs.get('myFilter');
    if (MY_TASK_FILTERS.includes(mf as MyTaskFilter)) setMyTaskFilter(mf as MyTaskFilter);
    if (!withTask) return;
    if (s.task && s.task !== selectedIdRef.current) void openTaskByIdRef.current(s.task);
    else if (!s.task && selectedIdRef.current) setSelectedId('');
  }, []);

  useEffect(() => {
    const onPop = () => {
      // popstate 时绝不 replaceState，否则会破坏前进/后退链
      setRoute(`${location.pathname}${location.search}`);
      const seg = location.pathname.split('/').filter(Boolean);
      const key = (seg[0] || 'home') as NavKey;
      const qs = new URLSearchParams(location.search);
      if (ADMIN_NAV_KEYS.includes(key) && meRef.current?.role !== 'admin') {
        setNav('tasks'); go('/tasks'); return;
      }
      if (NAV_KEYS.includes(key)) setNav(key);
      if (key === 'messages') setCenterConversation(qs.get('conversation') ?? '');
      if (key === 'tasks') {
        setTaskRouteId(seg[1] ?? '');
        // 前进/后退到其他项目时，任务数据与当前项目要一起同步
        if (seg[1]) { setProjectId(seg[1]); setSelectedId(''); loadTasks(seg[1]).catch(swallow('返回项目时加载失败')); }
        if (applyCalendarDeepLink(qs)) { setNav('calendar'); setTaskRouteId(''); }
      }
      if (key === 'calendar') {
        setTaskRouteId('');
        applyCalendarDeepLink(qs);
      }
      applyUrlState(qs);
      // 前进/后退改变标签筛选时，服务端筛选口径也要同步
      const nextTags = readUrlState(qs).selectedTagIds;
      if (projectIdRef.current && nextTags.join(',') !== selectedTagIdsRef.current.join(',')) {
        selectedTagIdsRef.current = nextTags;
        loadTasks(projectIdRef.current).catch(swallow('返回时标签筛选加载失败'));
      }
    };
    window.addEventListener('popstate', onPop);
    const onExpired = () => { setMe(null); setTaskRouteId(''); setSelectedId(''); go('/login', true); };
    window.addEventListener('auth:expired', onExpired);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('auth:expired', onExpired);
    };
  }, [applyUrlState, loadTasks]);

  const go = (path: string, replace = false) => {
    // 导航时保留已同步的筛选/视图/详情参数，避免 URL 状态被清掉
    const target = withSyncedState(path, urlSyncRef.current);
    if (replace) history.replaceState(history.state, '', target); else history.pushState(history.state, '', target);
    setRoute(target);
  };

  // 界面状态 → URL（replaceState，不新增历史记录、不破坏前进/后退链）
  useEffect(() => {
    if (!authChecked || !me || loading) return;
    if (location.pathname === '/login' || location.pathname === '/bind') return;
    const current = `${location.pathname}${location.search}`;
    const next = withSyncedState(current, urlSyncRef.current);
    if (next === current) return;
    history.replaceState(history.state, '', next);
    setRoute(next);
  }, [viewMode, query, selectedTagIds, quickFilter, myTaskFilter, selectedId, route, authChecked, me, loading]);
  const navigate = (key: NavKey, record = true) => {
    setTopbarMenu(null);
    if (record && key !== nav) navHistoryRef.current = [...navHistoryRef.current, nav].slice(-20);
    setNav(key);
    if (key === 'tasks' || key === 'calendar') setTaskRouteId('');
    if (key === 'messages') setCenterConversation('');
    go(key === 'home' ? '/' : `/${key}`);
  };
  const goBack = () => {
    const prev = navHistoryRef.current.pop();
    if (prev) navigate(prev, false);
  };
  goBackRef.current = goBack;

  useEffect(() => {
    if (!SECONDARY_NAV_KEYS.includes(nav) && !ADMIN_NAV_KEYS.includes(nav)) return;
    setRecentNav((prev) => {
      const next = [nav, ...prev.filter((k) => k !== nav)].slice(0, 5);
      writePref('xudian_recent_nav', next);
      return next;
    });
  }, [nav]);

  useEffect(() => {
    if (!topbarMenu) return;
    const onDown = (e: MouseEvent) => {
      if (topbarRef.current && e.target instanceof Node && !topbarRef.current.contains(e.target)) setTopbarMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setTopbarMenu(null); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [topbarMenu]);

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
    setViewMode('calendar');
    setCalendarMode(qs.get('schedule') === 'timeline' ? 'timeline' : 'week');
    setCalendarCursor(date);
    return true;
  };
  const openCalendarFromHome = (date?: string) => {
    const target = date && /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? date : (businessTodayStr || calendarCursor || chinaDate());
    setViewMode('calendar'); setCalendarMode('week'); setCalendarCursor(target);
    setNav('calendar'); setTaskRouteId('');
    go(`/calendar?view=calendar&date=${target}`);
  };

  const enterApp = async (u: MeUser, replace = false) => {
    // 401 时由 api.ts 记下的原地址：登录成功后回跳并清理
    let returnTo: string | null = null;
    try { returnTo = sessionStorage.getItem('todo:returnTo'); sessionStorage.removeItem('todo:returnTo'); } catch { /* 隐私模式禁用存储 */ }
    if (returnTo && location.pathname === '/login') history.replaceState(history.state, '', returnTo);
    // 保留当前业务路径，刷新 /tasks/p-xxx 时仍停在对应项目
    const seg = location.pathname.split('/').filter(Boolean);
    const key = (seg[0] || 'home') as NavKey;
    const adminOnly = ADMIN_NAV_KEYS.includes(key);
    const valid = NAV_KEYS.includes(key) && !(adminOnly && u.role !== 'admin');
    const qs = new URLSearchParams(location.search);
    applyUrlState(qs, false);
    if (qs.get('error')) { setError(qs.get('error')!); autoLoginFlags().setSkip(true); }
    if (qs.get('ok')) setNotice(qs.get('ok')!);
    if (qs.has('error') || qs.has('ok')) {
      const cleaned = new URLSearchParams(location.search);
      cleaned.delete('error'); cleaned.delete('ok');
      history.replaceState(history.state, '', withSyncedState(`${location.pathname}${cleaned.toString() ? `?${cleaned}` : ''}`, urlSyncRef.current));
    }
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
    setLoadFailed(false);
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
      const noteParam = qs.get('note');
      if (noteParam) setNoteFocusId(noteParam);
      if (deepCalendar) { setNav('calendar'); setTaskRouteId(''); go('/calendar', true); }
      // ?task=xxx 深链保留在 URL 中，关闭详情时由 URL 同步移除
      if (taskParam) await openTaskById(taskParam);
      // 默认不打开任务详情，进入时只显示列表
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载失败');
      setLoadFailed(true);
      if (key === 'tasks' && seg[1]) { setTaskRouteId(''); setNav('tasks'); go('/tasks', true); }
    } finally { setLoading(false); }
  };

  useEffect(() => {
    if (appBootStarted) return; // StrictMode 下 effect 会执行两次，这里保证只发一次启动请求
    appBootStarted = true;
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
    setVisibilityOpen(false);
    setVisibilityInfo(null);
    if (!selectedId) return;
    const id = selectedId;
    let alive = true;
    const ctrl = new AbortController();
    const s = ctrl.signal;
    const get = <T,>(path: string) => api.get<T>(path, s).catch(swallow(`任务详情数据加载失败 ${path}`));
    void get<Comment[]>(`/tasks/${id}/comments`).then((v) => { if (alive && v) setComments(v); });
    void get<Attachment[]>(`/tasks/${id}/attachments`).then((v) => { if (alive && v) setAttachments(v); });
    void get<typeof activities>(`/tasks/${id}/activities`).then((v) => { if (alive && v) setActivities(v); });
    void get<import('@shared/types').Note[]>(`/notes/by-task/${id}`).then((v) => { if (alive && v) setRelatedNotes(v); });
    void get<TaskVisibilityInfo>(`/tasks/${id}/visibility`).then((v) => { if (alive && v) setVisibilityInfo(v); });
    return () => { alive = false; ctrl.abort(); };
  }, [selectedId]);

  // 搜索、快捷筛选与标签筛选已下推服务端，与分页 total 同口径；此处只做稳定引用
  const filtered = tasks;
  const statusOptions = config?.task.statuses ?? NO_STATUS_OPTIONS;
  const undone = useMemo(() => filtered.filter((t) => isActiveStatus(t.status, statusOptions)), [filtered, statusOptions]);
  const done = useMemo(() => filtered.filter((t) => isDoneStatus(t.status, statusOptions)), [filtered, statusOptions]);
  const inactive = useMemo(() => filtered.filter((t) => isInactiveStatus(t.status, statusOptions)), [filtered, statusOptions]);
  const listEntries = useMemo<ListEntry[]>(() => [
    { kind: 'group', key: 'g-todo', title: `未完成 ${undone.length}`, open: showTodo, onToggle: () => setShowTodo(!showTodo) },
    ...(showTodo ? undone.map((t) => ({ kind: 'task' as const, key: t.id, task: t })) : []),
    { kind: 'group', key: 'g-done', title: `已完成 ${done.length}`, open: showDone, onToggle: () => setShowDone(!showDone) },
    ...(showDone ? done.map((t) => ({ kind: 'task' as const, key: t.id, task: t })) : []),
    ...(inactive.length ? [
      { kind: 'group' as const, key: 'g-inactive', title: `暂缓/放弃 ${inactive.length}`, open: showInactive, onToggle: () => setShowInactive(!showInactive) },
      ...(showInactive ? inactive.map((t) => ({ kind: 'task' as const, key: t.id, task: t })) : []),
    ] : []),
  ], [undone, done, inactive, showTodo, showDone, showInactive]);
  const goPage = useCallback((p: number) => {
    if (!projectId) return;
    const totalPages = Math.max(1, Math.ceil(taskTotal / taskPageSize));
    const next = Math.min(Math.max(1, p), totalPages);
    taskPageRef.current = next;
    setTaskPage(next);
    loadTasks(projectId).catch(swallow('翻页加载失败'));
  }, [projectId, taskTotal, taskPageSize, loadTasks]);
  const resetCursor = useCallback(() => {
    cursorStackRef.current = [];
    setCursorStack([]);
    setNextCursor(null);
    setHasMoreCursor(false);
  }, []);
  const toggleCursorMode = useCallback((on: boolean) => {
    cursorModeRef.current = on;
    setCursorMode(on);
    taskPageRef.current = 1; setTaskPage(1);
    resetCursor();
    if (projectId) loadTasks(projectId).catch(swallow('切换分页模式失败'));
  }, [projectId, loadTasks, resetCursor]);
  const goCursorNext = useCallback(() => {
    if (!projectId || !nextCursor) return;
    const stack = [...cursorStackRef.current, nextCursor];
    cursorStackRef.current = stack;
    setCursorStack(stack);
    loadTasks(projectId).catch((e) => {
      cursorStackRef.current = stack.slice(0, -1);
      setCursorStack(cursorStackRef.current);
      swallow('游标翻页失败')(e);
    });
  }, [projectId, nextCursor, loadTasks]);
  const goCursorPrev = useCallback(() => {
    if (!projectId || cursorStack.length === 0) return;
    const stack = cursorStack.slice(0, -1);
    cursorStackRef.current = stack;
    setCursorStack(stack);
    loadTasks(projectId).catch(swallow('游标返回失败'));
  }, [projectId, cursorStack, loadTasks]);
  const doneAll = useMemo(() => tasks.filter((t) => isDoneStatus(t.status, statusOptions)).length, [tasks, statusOptions]);
  const activeAll = useMemo(() => tasks.filter((t) => isActiveStatus(t.status, statusOptions)).length, [tasks, statusOptions]);
  const overview = useMemo(() => ({
    todo: activeAll,
    overdue: tasks.filter((t) => isOverdue(t.dueDate, t.status, statusOptions)).length,
    dueSoon: tasks.filter((t) => isDueWithin(t.dueDate, t.status, 3, statusOptions)).length,
    completion: activeAll + doneAll ? Math.round(doneAll / (activeAll + doneAll) * 100) : 0,
  }), [tasks, activeAll, doneAll, statusOptions]);
  const userName = (id?: string | null) => users.find((u) => u.id === id)?.name ?? '未分配';

  useEffect(() => { if (businessTodayStr) setCalendarCursor((c) => c || businessTodayStr); }, [businessTodayStr]);
  const loadMyCalendar = useCallback(async () => {
    if (!calendarCursor) return;
    if (nav !== 'calendar' && !showMyCalendar) return;
    const token = ++calendarReqRef.current;
    const from = `${shiftCalendarMonth(`${calendarCursor.slice(0, 7)}-01`, -1).slice(0, 7)}-01`;
    const to = `${shiftCalendarMonth(`${calendarCursor.slice(0, 7)}-01`, 2).slice(0, 7)}-01`;
    const r = await api.get<{ today: string; items: HomeTask[] }>(`/calendar/my?from=${from}&to=${to}`);
    if (token === calendarReqRef.current) setMyCalendarTasks(r.items);
  }, [calendarCursor, nav, showMyCalendar]);
  const calendarMonthKey = calendarCursor.slice(0, 7);
  useEffect(() => {
    if (!calendarMonthKey) return;
    if (nav !== 'calendar' && !showMyCalendar) return;
    calendarAbortRef.current?.abort();
    const ctrl = new AbortController();
    calendarAbortRef.current = ctrl;
    const token = ++calendarReqRef.current;
    const monthStart = `${calendarMonthKey}-01`;
    const from = `${shiftCalendarMonth(monthStart, -1).slice(0, 7)}-01`;
    const to = `${shiftCalendarMonth(monthStart, 2).slice(0, 7)}-01`;
    api.get<{ today: string; items: HomeTask[] }>(`/calendar/my?from=${from}&to=${to}`, ctrl.signal)
      .then((r) => { if (token === calendarReqRef.current) setMyCalendarTasks(r.items); })
      .catch(swallow('我的日历加载失败'));
    return () => { ctrl.abort(); };
    // 只由日历相关状态与显式的变更计数器驱动，不再跟着 tasks 每次变化重发
  }, [nav, showMyCalendar, calendarMonthKey, calendarVersion]);
  // 日程事件与任务排期分开取数：日程以游标为中心取前后 40 天，导航到远处时重新请求
  useEffect(() => {
    if (nav !== 'calendar' || !calendarCursor) return;
    const ctrl = new AbortController();
    const from = addCalendarDays(calendarCursor, -40);
    const to = addCalendarDays(calendarCursor, 40);
    api.get<CalendarEventList>(`/calendar/events?from=${from}&to=${to}`, ctrl.signal)
      .then((r) => setCalendarEvents(r.items))
      .catch(swallow('日程加载失败'));
    return () => { ctrl.abort(); };
  }, [nav, calendarCursor, calendarVersion]);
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

  const patchTaskById = async (id: string, patch: Omit<Partial<Task>, 'taskSetId'> & { taskSetId?: string | null; statusReason?: string }) => {
    const prev = tasks.find((t) => t.id === id);
    if (!prev) return;
    const { taskSetId, ...rest } = patch;
    const optimistic: Partial<Task> = { ...rest, ...(taskSetId !== undefined ? { taskSetId: taskSetId ?? undefined } : {}) };
    setTasks((ts) => ts.map((t) => t.id === id ? { ...t, ...optimistic } : t));
    try {
      const updated = await api.patch<TaskWithVersion>(`/tasks/${id}`, { ...patch, version: prev.version });
      setTasks((ts) => ts.map((t) => t.id === updated.id ? updated : t));
      if ('dueDate' in patch) bumpCalendar();
      api.get<typeof activities>(`/tasks/${id}/activities`).then((v) => { if (selectedIdRef.current === id) setActivities(v); }).catch(swallow('任务动态刷新失败'));
    } catch (e) {
      setTasks((ts) => ts.map((t) => t.id === prev.id ? prev : t));
      handleOptimisticError(e, '更新失败');
    }
  };

  const patchTask = async (patch: Omit<Partial<Task>, 'taskSetId'> & { taskSetId?: string | null; statusReason?: string }) => {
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
        bumpCalendar();
        await loadMyCalendar().catch(swallow('我的日历刷新失败'));
      } catch (e) { setError(e instanceof Error ? e.message : '改期失败'); }
      return;
    }
    if (t.projectId !== projectId) {
      try {
        await api.patch(`/tasks/${t.id}`, { dueDate: date });
        setNotice(date ? `已改期至 ${date}` : '已移至未排期');
        bumpCalendar();
        await loadMyCalendar().catch(swallow('我的日历刷新失败'));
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
      const res = await api.put<{ tagIds: string[]; tags: Tag[] }>(`/tasks/${selected.id}/tags`, { tagIds, version: prev.version });
      setTasks((ts) => ts.map((t) => t.id === selected.id ? { ...t, tagIds: res.tagIds, tagRefs: res.tags } : t));
    } catch (e) {
      setTasks((ts) => ts.map((t) => t.id === prev.id ? prev : t));
      handleOptimisticError(e, '标签保存失败');
    }
    setDetailTagOpen(false);
  };

  const changeFilterTags = (ids: string[]) => {
    setSelectedTagIds(ids);
    selectedTagIdsRef.current = ids;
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
      api.get<typeof activities>(`/tasks/${selected.id}/activities`).then((v) => { if (selectedIdRef.current === selected.id) setActivities(v); }).catch(swallow('任务动态刷新失败'));
    } catch (e) {
      setComments((cs) => cs.filter((c) => c.id !== temp.id));
      setMessage(text);
      setError('留言发送失败，已回滚');
      devWarn('留言发送失败', e);
    }
  };

  // Esc 分层关闭：一次只关最上层弹窗，全部弹窗关完才关详情/浮层
  const closeTopLayerRef = useRef<() => void>(() => {});
  closeTopLayerRef.current = () => {
    const layers: [boolean, () => void][] = [
      [visibilityOpen, () => setVisibilityOpen(false)],
      [!!batchConfirm, () => setBatchConfirm(null)],
      [!!annotating, () => setAnnotating(null)],
      [!!previewing, () => setPreviewing(null)],
      [!!recordProject, () => setRecordProject(null)],
      [showProjectSettings, () => setShowProjectSettings(false)],
      [showNewTask, () => { setNewTaskDueDate(undefined); setShowNewTask(false); }],
      [showProfile, () => setShowProfile(false)],
      [!!aiSuggestions, () => setAiSuggestions(null)],
      [showSearch, () => setShowSearch(false)],
      [showDeps, () => setShowDeps(false)],
      [showTemplates, () => setShowTemplates(false)],
      [showTaskSets, () => setShowTaskSets(false)],
      [showArchive, () => setShowArchive(false)],
      [toolsOpen, () => setToolsOpen(false)],
      [mobileMore, () => setMobileMore(false)],
      [tagFilterOpen, () => setTagFilterOpen(false)],
      [detailTagOpen, () => setDetailTagOpen(false)],
      [picker !== null, () => setPicker(null)],
      [!!selectedId, () => setSelectedId('')],
    ];
    const top = layers.find(([open]) => open);
    if (top) top[1]();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && meRef.current) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        e.preventDefault(); setShowSearch(true);
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'n' && meRef.current) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        e.preventDefault(); setNewTaskDueDate(undefined); setShowNewTask(true);
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '[' && meRef.current) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        e.preventDefault(); goBackRef.current();
      }
      if (e.key === 'Escape') closeTopLayerRef.current();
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
        bumpCalendar();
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
    const prev = tasks.find((t) => t.id === id);
    if (!prev || prev.status === status) return;
    setTasks((ts) => ts.map((t) => t.id === id ? { ...t, status } : t));
    try {
      const updated = await api.patch<TaskWithVersion>(`/tasks/${id}`, { status, version: prev.version });
      setTasks((ts) => ts.map((t) => t.id === updated.id ? updated : t));
    } catch (e) {
      setTasks((ts) => ts.map((t) => t.id === prev.id ? prev : t));
      handleOptimisticError(e, '状态更新失败');
    }
  };

  const moveTaskSet = async (id: string, taskSetId: string | null) => {
    const prev = tasks.find((t) => t.id === id);
    if (!prev) return;
    setTasks((ts) => ts.map((t) => t.id === id ? { ...t, taskSetId: taskSetId ?? undefined } : t));
    try {
      const updated = await api.patch<TaskWithVersion>(`/tasks/${id}`, { taskSetId, version: prev.version });
      setTasks((ts) => ts.map((t) => t.id === updated.id ? updated : t));
    } catch (e) {
      setTasks((ts) => ts.map((t) => t.id === prev.id ? prev : t));
      handleOptimisticError(e, '分组更新失败');
    }
  };

  // 按任务 id 缓存稳定回调，避免内联箭头击穿 TaskRow 的 memo
  type RowHandlers = { onSelect: () => void; onCheck: (c: boolean) => void; onToggleStatus: (status: TaskStatus) => void };
  const rowHandlersRef = useRef(new Map<string, RowHandlers>());
  const moveStatusRef = useRef<(id: string, status: TaskStatus) => Promise<void>>(async () => {});
  moveStatusRef.current = moveStatus;
  const rowHandlers = useCallback((id: string): RowHandlers => {
    const cache = rowHandlersRef.current;
    let h = cache.get(id);
    if (!h) {
      h = {
        onSelect: () => setSelectedId(id),
        onCheck: (c) => setSelectedRows((s) => { const n = new Set(s); c ? n.add(id) : n.delete(id); return n; }),
        onToggleStatus: (status) => { void moveStatusRef.current(id, status); },
      };
      cache.set(id, h);
    }
    return h;
  }, []);

  const refreshAttachments = useCallback((taskId: string) => {
    api.get<Attachment[]>(`/tasks/${taskId}/attachments`).then((v) => {
      if (selectedIdRef.current === taskId) setAttachments(v);
    }).catch(swallow('附件刷新失败'));
    api.get<typeof activities>(`/tasks/${taskId}/activities`).then((v) => {
      if (selectedIdRef.current === taskId) setActivities(v);
    }).catch(swallow('任务动态刷新失败'));
  }, []);

  const uploadFiles = async (files: FileList | File[]) => {
    if (!selected) return;
    const taskId = selected.id;
    const errors: string[] = [];
    let uploaded = 0;
    for (const file of Array.from(files)) {
      if (file.size > MAX_UPLOAD_BYTES) {
        errors.push(`${file.name}：超过 20MB 上限`);
        continue;
      }
      // 部分移动端相机返回的 Blob 没有扩展名；仅在完全缺少扩展名时按 MIME 补齐，仍由服务端做魔数校验
      let payload = file;
      if (!/\.[^./\\]+$/.test(file.name)) {
        const ext = CAMERA_EXT_BY_MIME[file.type];
        if (ext) payload = new File([file], `${file.name || 'photo'}${ext}`, { type: file.type, lastModified: file.lastModified });
      }
      if (!ALLOWED_UPLOAD_EXTS.test(payload.name)) {
        errors.push(`${payload.name}：文件类型不支持`);
        continue;
      }
      const form = new FormData();
      form.append('file', payload);
      try {
        await api.upload(`/tasks/${taskId}/attachments`, form);
        uploaded++;
      } catch (e) {
        errors.push(`${payload.name}：${e instanceof Error ? e.message : '上传失败'}`);
      }
    }
    if (uploaded) refreshAttachments(taskId);
    if (errors.length) setError(errors.join('；'));
  };

  const deleteAttachment = async (a: Attachment) => {
    if (!selected || !window.confirm(`确定删除附件「${a.fileName}」？该操作不可恢复。`)) return;
    const taskId = selected.id;
    try {
      await api.delete(`/attachments/${a.id}`);
      setPreviewing((cur) => cur?.id === a.id ? null : cur);
      refreshAttachments(taskId);
    } catch (e) { setError(e instanceof Error ? e.message : '删除附件失败'); }
  };

  const openVisibilityDialog = async () => {
    if (!selected) return;
    try {
      const info = await api.get<TaskVisibilityInfo>(`/tasks/${selected.id}/visibility`);
      setVisibilityInfo(info);
      if (!info.canManage) return;
      setVisibilityDraft({ sensitivity: info.sensitivity, viewerIds: info.viewerIds });
      setVisibilityOpen(true);
    } catch (e) { setError(e instanceof Error ? e.message : '可见范围读取失败'); }
  };

  const saveVisibility = async () => {
    if (!selected || visibilityBusy) return;
    setVisibilityBusy(true);
    try {
      const saved = await api.put<TaskVisibilityInfo>(`/tasks/${selected.id}/visibility`, visibilityDraft);
      setVisibilityInfo(saved);
      setVisibilityOpen(false);
      setNotice('可见范围已更新');
      await loadTasks(projectId);
    } catch (e) { setError(e instanceof Error ? e.message : '可见范围保存失败'); }
    finally { setVisibilityBusy(false); }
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
  openTaskByIdRef.current = openTaskById;

  // 私信提醒直达消息中心的会话 Tab 并选中对应会话
  const openConversation = (conversationId: string) => {
    setCenterConversation(conversationId);
    setNav('messages');
    go(`/messages?conversation=${encodeURIComponent(conversationId)}`);
  };

  /** 日程卡片关联 chip：按类型跳任务详情 / 笔记 / 会话，无权或失效的链接不可点 */
  const openCalendarLink = (link: CalendarEventLink) => {
    if (link.status !== 'ok') return;
    if (link.kind === 'task') void openTaskById(link.refId);
    else if (link.kind === 'conversation') openConversation(link.refId);
    else { setNoteFocusId(link.refId); navigate('notes'); }
  };

  /** 从任务按截止日一键建日程：预填标题、日期、负责人与本人为参与人，并自动关联该任务 */
  const createEventFromTask = (t: Task) => {
    const date = t.dueDate || businessTodayStr || calendarCursor;
    setCalendarDraft({
      date, startMinute: 540, title: t.title,
      attendeeIds: [...new Set([t.assigneeId, me?.id].filter((x): x is string => !!x))],
      links: [{ kind: 'task', refId: t.id }],
    });
    setCalendarCursor(date);
    setCalendarMode('timeline');
    navigate('calendar');
  };

  // 配置保存由设置页按分区发起 PATCH，这里只同步前端状态
  const applyConfig = (saved: AppConfig) => setConfig(saved);

  const createProjectTask = async (input: { projectId: string; title: string; assigneeId?: string; dueDate?: string; taskSetId?: string | null; tagIds?: string[]; subtasks?: Subtask[]; plannedStartAt?: string | null; plannedEndAt?: string | null }) => {
    const { projectId: pid, ...rest } = input;
    try {
      const task = await api.post<TaskWithVersion>('/tasks', { projectId: pid, ...rest });
      if (pid === projectIdRef.current) await loadTasks(pid);
      bumpCalendar();
      if (nav === 'tasks') setSelectedId(task.id);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败');
      return false;
    }
  };

  const createProjectTasksBatch = async (input: { projectId: string; titles: string[]; assigneeId?: string; dueDate?: string; taskSetId?: string | null; tagIds?: string[]; plannedStartAt?: string | null; plannedEndAt?: string | null }) => {
    try {
      const r = await api.post<{ count: number; codes: string[] }>('/tasks/batch-create', input);
      if (input.projectId === projectIdRef.current) await loadTasks(input.projectId);
      bumpCalendar();
      setNotice(`已批量创建 ${r.count} 条任务（${r.codes[0]}…${r.codes[r.codes.length - 1]}）`);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : '批量创建失败');
      return false;
    }
  };

  const createPersonalTask = async (input: { title: string; description?: string; dueDate?: string | null; plannedStartAt?: string | null; plannedEndAt?: string | null }) => {
    try {
      await api.post('/personal/tasks', input);
      bumpCalendar();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败');
      return false;
    }
  };

  if (autoLoginPending) return <div className="app"><div className="detail-empty">正在企业微信内自动登录…</div></div>;
  if (!authChecked) return <div className="app"><div className="detail-empty">加载中…</div></div>;
  if (location.pathname === '/bind') return <BindPage onBound={(u) => enterApp(u, true)} />;
  if (!me) return <LoginPage onLogin={(u) => enterApp(u, true)} />;
  if (loading) return <div className="app"><div className="detail-empty">加载中…</div></div>;
  if (loadFailed) return <div className="app"><div className="detail-empty">数据加载失败，请检查网络后重试　<button className="primary" onClick={() => void enterApp(me, true)}>重试</button></div></div>;

  const isAdmin = me.role === 'admin';
  // 项目能力由服务端按可见性/成员/合集负责人派生，仅用于收敛入口；写操作仍以后端守卫为准
  const currentPermission = projects.find((p) => p.id === projectId)?.myPermission;
  // 能力以服务端派生结果为准，仅在字段缺失（旧版本接口）时回退到管理员身份
  const canWriteProjectTasks = currentPermission ? currentPermission.canWriteTasks : isAdmin;
  const canEditProject = currentPermission ? currentPermission.canEditProject : isAdmin;
  const writableProjects = projects.filter((p) => p.myPermission ? p.myPermission.canWriteTasks : isAdmin);
  const subtasksEnabled = config?.task.subtasks.enabled !== false;
  const selectedSubtaskStats = subtaskStats(selected?.subtasks ?? []);
  const toggleQuick = (key: Exclude<QuickFilter, 'all'>) => setQuickFilter((f) => f === key ? 'all' : key);
  const logout = async () => {
    try { await api.post('/auth/logout', {}); } catch (e) { devWarn('退出登录请求失败', e); }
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
      <header className="topbar" ref={topbarRef}>
        <div className="brand"><div className="brand-mark"><BrandLogo size={20} /></div>{config?.brand.name ?? '序点'}</div>
        <nav className="nav" aria-label="主导航">
          <button className={nav === 'home' ? 'active' : SECONDARY_NAV_KEYS.includes(nav) ? 'ancestor' : ''} onClick={() => navigate('home')}>工作台</button>
          <button className={nav === 'tasks' ? 'active' : ''} onClick={() => navigate('tasks')}>项目任务</button>
        </nav>
        {SECONDARY_NAV_KEYS.includes(nav) && <div className="topbar-crumb">
          <button className="topbar-back-btn" onClick={goBack} title="返回上一页 (⌘/Ctrl + [)" aria-label="返回上一页">‹</button>
          <button className="topbar-crumb-link" onClick={() => navigate('home')}>工作台</button><i>/</i><strong>{NAV_LABEL[nav]}</strong>
        </div>}
        <div className="topbar-right">
          <button className="topbar-new-btn" onClick={() => { setNewTaskDueDate(undefined); setShowNewTask(true); }}
            title="新建任务 (⌘/Ctrl + N)"><span>+ 新建任务</span></button>
          <button className="topbar-icon-btn" onClick={() => setShowSearch(true)}
            title="全局搜索 (⌘/Ctrl + K)" aria-label="全局搜索"><span aria-hidden="true">⌕</span></button>
          <div className="topbar-menu-wrap">
            <button className={`topbar-icon-btn${nav === 'inbox' || nav === 'messages' ? ' active' : ''}`}
              aria-expanded={topbarMenu === 'msg'} aria-haspopup="menu"
              onClick={() => setTopbarMenu((m) => m === 'msg' ? null : 'msg')}
              title="消息中心" aria-label={`消息中心${unread.total > 0 ? `，${unread.total} 条未读` : ''}`}>
              <span aria-hidden="true">▣</span>
              {unread.total > 0 && <span className="nav-badge">{unread.total > 99 ? '99+' : unread.total}</span>}
            </button>
            {topbarMenu === 'msg' && <div className="topbar-dropdown" role="menu">
              <div className="topbar-group-title">消息中心 · 未读 {unread.total}</div>
              <button role="menuitem" className="topbar-menu-item" onClick={() => { navigate('inbox'); track('nav_inbox'); }}>
                通知{unread.notices > 0 && <span className="topbar-menu-count">{unread.notices > 99 ? '99+' : unread.notices}</span>}
              </button>
              <button role="menuitem" className="topbar-menu-item" onClick={() => { navigate('messages'); track('nav_messages'); }}>
                会话{unread.chats > 0 && <span className="topbar-menu-count">{unread.chats > 99 ? '99+' : unread.chats}</span>}
              </button>
            </div>}
          </div>
          <div className="topbar-menu-wrap">
            <button className={`topbar-menu-btn${topbarMenu === 'more' ? ' on' : ''}`}
              aria-expanded={topbarMenu === 'more'} aria-haspopup="menu"
              onClick={() => setTopbarMenu((m) => m === 'more' ? null : 'more')}>更多 ▾</button>
            {topbarMenu === 'more' && <div className="topbar-dropdown" role="menu">
              {recentNav.length > 0 && <div className="topbar-menu-group">
                <div className="topbar-group-title">最近访问</div>
                {recentNav.slice(0, 3).map((k) => <button key={k} role="menuitem"
                  className={`topbar-menu-item${nav === k ? ' on' : ''}`}
                  onClick={() => { navigate(k); track(`nav_${k}`); }}>{NAV_LABEL[k]}</button>)}
              </div>}
              {MORE_GROUPS.map((g) => {
                const keys = g.title === '管理' ? (isAdmin ? g.keys : []) : g.keys;
                if (!keys.length) return null;
                return <div key={g.title} className="topbar-menu-group">
                  <div className="topbar-group-title">{g.title}</div>
                  {keys.map((k) => <button key={k} role="menuitem"
                    className={`topbar-menu-item${nav === k ? ' on' : ''}`}
                    onClick={() => { navigate(k); track(`nav_${k}`); }}>{NAV_LABEL[k]}</button>)}
                </div>;
              })}
            </div>}
          </div>
          <span className="topbar-divider" />
          <div className="topbar-menu-wrap">
            <button className="me-profile-btn" aria-expanded={topbarMenu === 'user'} aria-haspopup="menu"
              onClick={() => setTopbarMenu((m) => m === 'user' ? null : 'user')} title="个人设置与主题">
              <Avatar name={me.name} /><span className="me-name">{me.name}</span>
            </button>
            {topbarMenu === 'user' && <div className="topbar-dropdown" role="menu">
              <button role="menuitem" className="topbar-menu-item" onClick={() => { setTopbarMenu(null); setShowProfile(true); }}>个人设置</button>
              <button role="menuitem" className="topbar-menu-item" onClick={() => { setTopbarMenu(null); toggleTheme(); }}>
                {theme === 'dark' ? '切换到浅色模式 ☀' : '切换到深色模式 ☾'}
              </button>
              <div className="topbar-menu-sep" />
              <button role="menuitem" className="topbar-menu-item danger" onClick={() => { setTopbarMenu(null); logout(); }}>退出登录</button>
            </div>}
          </div>
        </div>
      </header>

      {nav === 'home' && <HomePage
        name={me.name}
        recentNav={recentNav}
        onOpenTask={openTaskById}
        onOpenPersonal={() => navigate('personal')}
        onNavigate={navigate}
        onNewTask={() => setShowNewTask(true)}
        onOpenProject={(id) => { void openProjectTasks(id).catch(swallow('请求失败')); }}
        onOpenCalendar={openCalendarFromHome}
        onOpenNote={(id) => { setNoteFocusId(id); navigate('notes'); }}
        onOpenMyTasks={openMyTasks}
        onOpenConversation={openConversation}
      />}
      {nav === 'myTasks' && <MyTasksPage filter={myTaskFilter} statuses={config?.task.statuses} onFilterChange={changeMyTaskFilter}
        dueSoonDays={homeDueSoonDays}
        onOpenTask={(id, source) => {
          if (source === 'personal') { setPersonalFocusId(id); navigate('personal'); }
          else void openTaskById(id);
        }} />}
      {nav === 'calendar' && <PageShell title="我的日历" subtitle="任务排期 · 日程邀请 · 接受 / 暂定 / 拒绝"
        className="calendar-page"
        actions={<div className="toolbar">
          <div className="segmented">
            <button className={calendarMode === 'month' ? 'on' : ''} onClick={() => setCalendarMode('month')}>月</button>
            <button className={calendarMode === 'week' ? 'on' : ''} onClick={() => setCalendarMode('week')}>周</button>
            <button className={calendarMode === 'timeline' ? 'on' : ''} onClick={() => setCalendarMode('timeline')}>日程</button>
          </div>
          {calendarMode !== 'timeline' && <button className="primary" onClick={() => { setNewTaskDueDate(businessTodayStr || calendarCursor || undefined); setShowNewTask(true); }}>+ 新任务</button>}
        </div>}>
        <div className="page-card">
          {!calendarCursor ? <div className="empty">加载中…</div>
            : calendarMode === 'timeline'
              ? <CalendarTimeline events={calendarEvents} today={businessTodayStr || calendarCursor}
                cursor={calendarCursor} users={users} meId={me.id}
                initialDraft={calendarDraft} onDraftHandled={() => setCalendarDraft(null)}
                onCursorChange={setCalendarCursor} onChanged={bumpCalendar}
                onNotice={setNotice} onError={setError} onOpenLink={openCalendarLink} />
              : <CalendarView tasks={myCalendarTasks} today={businessTodayStr || calendarCursor}
                mode={calendarMode} cursor={calendarCursor} focusDate={calendarCursor} config={config} onCursorChange={setCalendarCursor}
                showUnscheduled={false}
                onCreateOnDate={(date) => { setNewTaskDueDate(date); setShowNewTask(true); }}
                onOpenTask={(t) => void openCalendarTask(t)} onMoveDate={(t, date) => void moveCalendarTask(t, date)} />}
        </div>
      </PageShell>}
      {nav === 'tasks' && !taskRouteId && <ProjectHubPage
        projects={projects} collections={collections} users={users} meId={me.id}
        isAdmin={isAdmin} tagGroups={tagGroups} tags={tags}
        onOpen={(id) => { void openProjectTasks(id).catch(swallow('请求失败')); }}
        onOpenTask={(id) => { void openTaskById(id); }}
        onBack={() => navigate('home')}
        onChange={() => { reloadBase().catch(swallow('请求失败')); track('collection_changed'); }}
      />}
      {nav === 'personal' && <PersonalPage statuses={config?.task.statuses} focusId={personalFocusId}
        defaultDueDate={resolveDefaultDueDate(taskDefaults.dueDate, businessTodayStr)}
        onFocusHandled={() => setPersonalFocusId('')} onCreateTask={createPersonalTask} />}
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
        onChange={() => { reloadBase().catch(swallow('请求失败')); track('project_changed'); }}
        onRecord={(p) => { void openRecordDialog(p); }} />}
      {isAdmin && nav === 'users' && <UsersPage users={users} projects={projects} meId={me.id} onChange={() => { reloadBase().catch(swallow('请求失败')); track('user_changed'); }} />}
      {isAdmin && nav === 'config' && config && <ConfigPage config={config} onSave={applyConfig} />}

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
              <span className="list-subtitle">{cursorMode ? `已加载 ${tasks.length} 条` : `共 ${tasks.length} 条任务`}</span>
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
              <input placeholder="搜索任务" value={query} onChange={(e) => setQuery(e.target.value)} />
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
              <div className="ov-hint">{cursorMode ? '游标模式（不统计总数）' : quickFilter === 'all' ? `共 ${taskTotal} 条任务` : '点击清除筛选'}</div>
            </button>
          </div>
          <BatchBar count={selectedRows.size} users={users} sets={taskSets} onApply={applyBatch} onClear={() => setSelectedRows(new Set())} />
          <div className={`pager-bar${cursorMode ? ' cursor-mode' : ''}`}>
            <label className="cursor-toggle"><input type="checkbox" checked={cursorMode}
              onChange={(e) => toggleCursorMode(e.target.checked)} />游标模式</label>
            <select aria-label="每页条数" value={taskPageSize} onChange={(e) => {
              const size = Number(e.target.value);
              taskPageSizeRef.current = size; setTaskPageSize(size); taskPageRef.current = 1; setTaskPage(1);
              resetCursor();
            }}>
              {[100, 200, 500, 1000].map((n) => <option key={n} value={n}>{n} 条/页</option>)}
            </select>
            {cursorMode ? (
              <>
                <span className="cursor-page-info">第 {cursorStack.length + 1} 页</span>
                <button disabled={cursorStack.length === 0} onClick={goCursorPrev}>返回上一页</button>
                <button disabled={!hasMoreCursor || !nextCursor} onClick={goCursorNext}>下一页</button>
              </>
            ) : (
              <>
                <span>共 {taskTotal} 条 · 第 {taskPage}/{Math.max(1, Math.ceil(taskTotal / taskPageSize))} 页</span>
                <button disabled={taskPage <= 1} onClick={() => goPage(taskPage - 1)}>上一页</button>
                <button disabled={taskPage * taskPageSize >= taskTotal} onClick={() => goPage(taskPage + 1)}>下一页</button>
              </>
            )}
          </div>
          {viewMode === 'notes' ? (
            <NotesPage projects={projects} tasks={tasks} onOpenTask={(id) => void openTaskById(id)}
              fixedScope="project" fixedProjectId={projectId} embedded />
          ) : viewMode === 'calendar' ? (
            calendarCursor ? <CalendarView tasks={calendarTasks} today={businessTodayStr || calendarCursor}
              mode={calendarMode === 'timeline' ? 'week' : calendarMode} cursor={calendarCursor} focusDate={calendarCursor} config={config} onCursorChange={setCalendarCursor}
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
              <div className={`task-scroll${listEntries.length > 60 ? ' virtualized' : ''}`}>
                {listEntries.length > 60 ? (
                  <VirtualList dynamic items={listEntries} itemHeight={52}
                    estimateHeight={(i) => listEntries[i].kind === 'group' ? 38 : 52}
                    getKey={(e) => e.key} height="100%" ariaLabel="项目任务列表"
                    renderItem={(e) => e.kind === 'group'
                      ? <Group title={e.title} open={e.open} onToggle={e.onToggle} />
                      : <TaskRow key={e.key} task={e.task} wide statuses={statusOptions} selected={e.task.id === selectedId}
                        userName={userName(e.task.assigneeId)} noteCount={noteCounts[e.task.id] ?? 0}
                        checked={selectedRows.has(e.task.id)} {...rowHandlers(e.task.id)} subtasksEnabled={subtasksEnabled} />} />
                ) : (
                  <>
                    <Group title={`未完成 ${undone.length}`} open={showTodo} onToggle={() => setShowTodo(!showTodo)}>
                      {undone.map((t) => <TaskRow key={t.id} task={t} wide statuses={statusOptions} selected={t.id === selectedId} userName={userName(t.assigneeId)} noteCount={noteCounts[t.id] ?? 0} checked={selectedRows.has(t.id)} {...rowHandlers(t.id)} subtasksEnabled={subtasksEnabled} />)}
                    </Group>
                    <Group title={`已完成 ${done.length}`} open={showDone} onToggle={() => setShowDone(!showDone)}>
                      {done.map((t) => <TaskRow key={t.id} task={t} wide statuses={statusOptions} selected={t.id === selectedId} userName={userName(t.assigneeId)} noteCount={noteCounts[t.id] ?? 0} checked={selectedRows.has(t.id)} {...rowHandlers(t.id)} subtasksEnabled={subtasksEnabled} />)}
                    </Group>
                    {inactive.length > 0 && (
                      <Group title={`暂缓/放弃 ${inactive.length}`} open={showInactive} onToggle={() => setShowInactive(!showInactive)}>
                        {inactive.map((t) => <TaskRow key={t.id} task={t} wide statuses={statusOptions} selected={t.id === selectedId} userName={userName(t.assigneeId)} noteCount={noteCounts[t.id] ?? 0} checked={selectedRows.has(t.id)} {...rowHandlers(t.id)} subtasksEnabled={subtasksEnabled} />)}
                      </Group>
                    )}
                  </>
                )}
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
                    <InactiveStatusActions status={selected.status} statuses={statusOptions} title={selected.title}
                      onChange={(next, reason) => void patchTask({ status: next, ...(reason ? { statusReason: reason } : {}) })} />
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
                  <span className="prop-label">计划时段</span>
                  {planTimeOpen ? (
                    <div className="popover-wrap">
                      <div className="popover time-edit">
                        <label className="field"><span>计划开始</span>
                          <input type="datetime-local" value={draftPlanStart} onChange={(e) => setDraftPlanStart(e.target.value)} /></label>
                        <label className="field"><span>预计完成</span>
                          <input type="datetime-local" value={draftPlanEnd} onChange={(e) => setDraftPlanEnd(e.target.value)} /></label>
                        <div className="actions">
                          <button onClick={() => setPlanTimeOpen(false)}>取消</button>
                          <button onClick={() => {
                            const s = localInputToIso(draftPlanStart);
                            const e = localInputToIso(draftPlanEnd);
                            if (draftPlanStart && !s) { setError('计划开始时间无效'); return; }
                            if (draftPlanEnd && !e) { setError('预计完成时间无效'); return; }
                            if (s && e && Date.parse(e) <= Date.parse(s)) { setError('预计完成时间必须晚于计划开始时间'); return; }
                            void patchTask({ plannedStartAt: s, plannedEndAt: e }).then(() => setPlanTimeOpen(false));
                          }}>确定</button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <button className="clickable" onClick={() => {
                      setDraftPlanStart(isoToLocalInput(selected.plannedStartAt));
                      setDraftPlanEnd(isoToLocalInput(selected.plannedEndAt));
                      setPlanTimeOpen(true);
                    }}>
                      {selected.plannedStartAt
                        ? `${chinaDateTimeLabel(selected.plannedStartAt).slice(5)}${selected.plannedEndAt ? ` – ${chinaDateTimeLabel(selected.plannedEndAt).slice(5)}` : ' 开始'}${plannedDurationMinutes(selected.plannedStartAt, selected.plannedEndAt) !== null ? `（预计 ${formatDurationMinutes(plannedDurationMinutes(selected.plannedStartAt, selected.plannedEndAt))}）` : ''}`
                        : '+ 设置计划时段'} ▾
                    </button>
                  )}
                </div>
                <ActualTimeSummary actualStartAt={selected.actualStartAt} completedAt={selected.completedAt} />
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
                <div className="prop-row">
                  <span className="prop-label">可见范围</span>
                  {(() => {
                    const level: TaskSensitivity = selected.sensitivity ?? visibilityInfo?.sensitivity ?? 'normal';
                    const viewerCount = visibilityInfo?.viewerIds.length ?? 0;
                    const body = <>
                      <span className={`sensitivity-badge ${level}`}>{SENSITIVITY_LABEL[level]}</span>
                      <span className="visibility-count">授权 {viewerCount} 人</span>
                    </>;
                    return visibilityInfo?.canManage ? (
                      <button className="clickable visibility-trigger" onClick={() => void openVisibilityDialog()}>
                        {body}<span>▾</span>
                      </button>
                    ) : (
                      <span className="visibility-readonly">{body}</span>
                    );
                  })()}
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
                  <span className="prop-label">相关日程</span>
                  <div className="dep-inline">
                    <RelatedEvents kind="task" refId={selected.id} />
                    <button className="link-btn" onClick={() => createEventFromTask(selected)}>+ 建日程</button>
                  </div>
                </div>
                <div className="prop-row">
                  <span className="prop-label">前置任务</span>
                  <div className="dep-inline">
                    {(selected.dependsOn ?? []).length === 0 ? <span className="muted">无</span> : (
                      selected.dependsOn!.map((depId) => {
                        const dep = tasks.find((t) => t.id === depId);
                        const depDone = dep ? isDoneStatus(dep.status, statusOptions) : false;
                        const depActive = dep ? isActiveStatus(dep.status, statusOptions) : false;
                        return <span key={depId} className={`dep-chip${depDone ? ' done' : ''}`} title={dep?.title}>
                          {dep?.code ?? depId}{depDone ? ' ✓' : depActive ? ' · 未完成' : ` · ${dep ? statusLabel(dep.status, statusOptions) : '未知'}`}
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
                  <div className={`attachment-list${attachmentDragOver ? ' drag-over' : ''}`}
                    onDragOver={canWriteProjectTasks ? (e) => { e.preventDefault(); setAttachmentDragOver(true); } : undefined}
                    onDragLeave={canWriteProjectTasks ? () => setAttachmentDragOver(false) : undefined}
                    onDrop={canWriteProjectTasks ? (e) => {
                      e.preventDefault(); setAttachmentDragOver(false);
                      if (e.dataTransfer.files.length) void uploadFiles(e.dataTransfer.files);
                    } : undefined}>
                    {attachments.map((a) => (
                      <div key={a.id} className="attachment-item">
                        <button type="button" className="attachment-chip" title={`${a.fileName} · ${formatFileSize(a.size)}（点击预览）`}
                          onClick={() => setPreviewing(a)}>
                          <AttachmentThumb attachment={a} />
                          <span className="chip-name">{a.fileName}</span>
                        </button>
                        {canWriteProjectTasks && <button type="button" className="chip-remove" title={`删除 ${a.fileName}`}
                          aria-label={`删除 ${a.fileName}`} onClick={() => void deleteAttachment(a)}>×</button>}
                      </div>
                    ))}
                    {canWriteProjectTasks && <>
                      <input ref={fileInputRef} type="file" multiple accept={ATTACHMENT_ACCEPT} hidden
                        onChange={(e) => { if (e.target.files?.length) void uploadFiles(e.target.files); e.target.value = ''; }} />
                      <button className="add-attachment" onClick={() => fileInputRef.current?.click()}>+ 上传 / 拖入</button>
                      <input ref={photoInputRef} type="file" accept="image/*" capture="environment" hidden
                        onChange={(e) => { if (e.target.files?.length) void uploadFiles(e.target.files); e.target.value = ''; }} />
                      <button className="photo-upload-btn" onClick={() => photoInputRef.current?.click()}>📷 拍照上传</button>
                    </>}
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
        <button className={mobileMore || ['calendar', 'myTasks', 'notes', 'stats', 'reports', 'activities', 'projects', 'users', 'config'].includes(nav) ? 'active' : ''}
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
      {previewing && <AttachmentPreview attachment={previewing} canWrite={canWriteProjectTasks}
        onClose={() => setPreviewing(null)}
        onAnnotate={() => { const a = previewing; setPreviewing(null); if (isInlineImageUrl(a.url)) setAnnotating(a); }}
        onDelete={() => void deleteAttachment(previewing)} />}
      {annotating && <Annotator attachment={annotating} onClose={() => setAnnotating(null)}
        onSaved={() => { if (selected) refreshAttachments(selected.id); }} />}
      {showTemplates && <TemplatesPanel projectId={projectId} onCreated={() => { void loadTasks(projectId).catch(swallow('模板创建后刷新失败')); bumpCalendar(); }} onClose={() => setShowTemplates(false)} />}
      {showTaskSets && <TaskSetsPanel projectId={projectId} sets={taskSets} onChange={() => loadTasks(projectId).catch(swallow('任务分组刷新失败'))} onClose={() => setShowTaskSets(false)} />}
      {showArchive && <ArchivePanel projectId={projectId} canRestore={canWriteProjectTasks} onClose={() => setShowArchive(false)} onRestored={() => { void loadTasks(projectId).catch(swallow('归档恢复后刷新失败')); bumpCalendar(); }} />}
      {showSearch && <GlobalSearch projects={projects} onClose={() => setShowSearch(false)} onOpenTask={openTaskById} />}
      {showDeps && selected && <DependencyPicker task={selected} tasks={tasks} onClose={() => setShowDeps(false)} onSave={(deps) => { patchTask({ dependsOn: deps }); track('set_dependency'); }} />}
      {batchConfirm && <StatusConfirmDialog
        message={`选中的 ${batchConfirm.count} 条任务中有 ${batchConfirm.backward} 条将回退/重开状态，确定统一改为「${batchConfirm.target}」？`}
        confirmLabel="确认切换"
        onConfirm={() => { const run = batchConfirm.run; setBatchConfirm(null); run(); }}
        onCancel={() => setBatchConfirm(null)} />}
      {showProfile && <ProfileDialog me={me} taskDefaults={taskDefaults} onDefaultsSaved={setTaskDefaults}
        onClose={() => setShowProfile(false)}
        onUpdated={async (u) => {
          if (u) setMe(u);
          else setMe(await api.get<MeUser>('/auth/me'));
          await reloadBase().catch(swallow('请求失败'));
        }} />}
      {showNewTask && <NewTaskDialog users={users} projects={writableProjects} sets={taskSets}
        tagGroups={tagGroups} tags={tags} onQuickCreateTag={isAdmin ? quickCreateTag : undefined}
        defaultProjectId={canWriteProjectTasks ? projectId : undefined} defaultTarget={nav === 'home' ? 'personal' : 'project'}
        initialDueDate={newTaskDueDate} meId={me.id} taskDefaults={taskDefaults}
        subtasksEnabled={subtasksEnabled} subtasksAutoSuggest={!!config?.task.subtasks.autoSuggest}
        onCreatePersonal={createPersonalTask} onCreateProject={createProjectTask} onCreateBatch={createProjectTasksBatch}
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
      {visibilityOpen && selected && <div className="modal-backdrop" onClick={() => setVisibilityOpen(false)}>
        <div className="modal visibility-modal" onClick={(e) => e.stopPropagation()}>
          <div className="modal-head"><h3>可见范围 · {selected.code}</h3><button onClick={() => setVisibilityOpen(false)}>×</button></div>
          <div className="modal-body">
            <div className="field">
              <span>敏感级别</span>
              <div className="visibility-levels">
                {(['normal', 'sensitive', 'confidential'] as TaskSensitivity[]).map((level) => (
                  <label key={level} className={`visibility-level${visibilityDraft.sensitivity === level ? ' on' : ''}`}>
                    <input type="radio" name="sensitivity" value={level}
                      checked={visibilityDraft.sensitivity === level}
                      onChange={() => setVisibilityDraft((d) => ({ ...d, sensitivity: level }))} />
                    <span className={`sensitivity-badge ${level}`}>{SENSITIVITY_LABEL[level]}</span>
                    <small>{level === 'normal' ? '项目成员可见' : level === 'sensitive' ? '负责人 / 创建人 / 授权成员 / 管理员可见' : '仅管理员 / 项目负责人 / 授权成员可见'}</small>
                  </label>
                ))}
              </div>
            </div>
            <div className="field">
              <span>授权成员（已选 {visibilityDraft.viewerIds.length} 人）</span>
              <div className="visibility-viewers">
                {users.map((u) => {
                  const checked = visibilityDraft.viewerIds.includes(u.id);
                  return <label key={u.id} className={`visibility-viewer${checked ? ' checked' : ''}`}>
                    <input type="checkbox" checked={checked} onChange={(e) => setVisibilityDraft((d) => ({
                      ...d,
                      viewerIds: e.target.checked ? [...d.viewerIds, u.id] : d.viewerIds.filter((id) => id !== u.id),
                    }))} />
                    <Avatar name={u.name} small /><span>{u.name}</span>
                  </label>;
                })}
              </div>
            </div>
          </div>
          <div className="modal-foot">
            <button onClick={() => setVisibilityOpen(false)}>取消</button>
            <button className="primary" disabled={visibilityBusy} onClick={() => void saveVisibility()}>{visibilityBusy ? '保存中…' : '保存'}</button>
          </div>
        </div>
      </div>}
      {showProjectSettings && canEditProject && projects.find((p) => p.id === projectId) && <ProjectDialog
        mode="settings" title="项目设置" submitLabel="保存项目信息"
        project={projects.find((p) => p.id === projectId)!} projects={projects} users={users} meId={me.id}
        canManageOwner={isAdmin || projects.find((p) => p.id === projectId)!.ownerId === me.id}
        onClose={() => setShowProjectSettings(false)}
        onSaved={() => { void reloadBase().catch(swallow('请求失败')); setNotice('项目信息已更新'); }} />}
      {recordProject && <EventRecordDialog project={recordProject} existingRecords={recordList} focusVersion={recordFocusVersion}
        onOpenTask={(id) => { setRecordProject(null); void openTaskById(id); }}
        onClose={() => setRecordProject(null)}
        onAiDraft={aiDraft}
        onClosed={() => {
          void reloadBase().then((ps) => {
            const fresh = ps.find((x) => x.id === recordProject.id);
            if (fresh) setRecordProject(fresh);
            return api.get<ProjectRecord[]>(`/projects/${recordProject.id}/records`);
          }).then(setRecordList).catch(swallow('请求失败'));
        }} />}
      {notice && <div role="status" onClick={() => setNotice('')} style={{ position: 'fixed', bottom: 62, right: 20, background: '#15803D', color: '#fff', padding: '10px 16px', borderRadius: 8, cursor: 'pointer', zIndex: 200 }}>{notice} · 点击关闭</div>}
      {error && <div role="alert" aria-live="assertive" onClick={() => setError('')} style={{ position: 'fixed', bottom: 20, right: 20, background: '#DC2626', color: '#fff', padding: '10px 16px', borderRadius: 8, cursor: 'pointer', zIndex: 200 }}>{error} · 点击关闭</div>}
    </div>
  );
}

function Group({ title, open, onToggle, children }: { title: string; open: boolean; onToggle: () => void; children?: React.ReactNode }) {
  return (
    <div>
      <div className="group-head" role="button" tabIndex={0}
        onClick={onToggle} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); } }}>
        <span className={`chev${open ? '' : ' collapsed'}`}>⌄</span>{title}
      </div>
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
        {task.sensitivity && task.sensitivity !== 'normal' && (
          <span className={`sensitivity-badge ${task.sensitivity}`}>{SENSITIVITY_LABEL[task.sensitivity]}</span>
        )}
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
      <div className={`cell-date${isOverdue(task.dueDate, task.status, statuses) ? ' overdue' : ''}`}>{formatDate(task.dueDate)}</div>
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
    case 'TASK_TIME_CHANGED': return '调整了计划时段或实际开始时间';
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
