// 前后端共享类型 —— 唯一数据源

export type TaskStatus = 'TODO' | 'IN_PROGRESS' | 'DONE' | 'ON_HOLD' | 'ABANDONED';
/** active=待办（参与提醒/逾期/依赖），done=已完成，inactive=暂缓/放弃（不参与提醒与活跃统计） */
export type StatusKind = 'active' | 'done' | 'inactive';
export type Priority = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
export type ProjectVisibility = 'public' | 'private' | 'member';
export type ProjectStatus = 'ACTIVE' | 'CLOSED';

export interface TagGroup {
  id: string;
  code: string;
  name: string;
  color: string | null;
  sortOrder: number;
  isSystem: boolean;
  ownerId: string | null;
  tagCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface Tag {
  id: string;
  groupId: string;
  groupName: string;
  groupCode: string;
  name: string;
  code: string | null;
  color: string | null;
  sortOrder: number;
  isSystem: boolean;
  ownerId: string | null;
  taskCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface User {
  id: string;
  name: string;
  avatar?: string;
  wecomUserId?: string;
  username?: string;
  role: 'admin' | 'member';
  projectIds: string[];
  createdAt: string;
  taskCount?: number;
}

/** 当前登录用户在某项目上的派生权限（与 server/visibility.ts 守卫同源，仅用于展示） */
export type ProjectPermissionRole = 'admin' | 'owner' | 'member' | 'collectionOwner' | 'viewer';
export interface ProjectPermission {
  role: ProjectPermissionRole;
  /** 因负责这些合集而获得的查看/任务操作权 */
  viaCollections: string[];
  canWriteTasks: boolean;
  canEditProject: boolean;
  readOnlyReason: 'closed' | 'public' | null;
}

export interface Project {
  id: string;
  name: string;
  codePrefix: string;
  nextSeq: number;
  description?: string;
  ownerId: string;
  memberIds: string[];
  createdAt: string;
  taskCount?: number;
  // 项目中心用：以当前登录用户为视角的聚合
  myOpen?: number;
  myDone?: number;
  myOverdue?: number;
  memberCount?: number;
  visibility?: ProjectVisibility;
  visibilityUpdatedAt?: string | null;
  visibilityUpdatedBy?: string | null;
  status?: ProjectStatus;
  closedAt?: string | null;
  closedBy?: string | null;
  closureSummary?: string | null;
  closureMeta?: Record<string, unknown>;
  recordCount?: number;
  collections?: { id: string; name: string }[];
  myPermission?: ProjectPermission;
}

export interface TaskSet {
  id: string;
  projectId: string;
  name: string;
  sortOrder?: number;
  taskCount?: number;
  createdAt: string;
}

export interface Subtask {
  id: string;
  title: string;
  done: boolean;
}

export type TaskSensitivity = 'normal' | 'sensitive' | 'confidential';

/** 任务级可见范围：normal 项目可见即可；sensitive 限创建人/负责人/授权人/管理员/项目负责人；confidential 限管理员/项目负责人/授权人 */
export interface TaskVisibilityInfo {
  sensitivity: TaskSensitivity;
  viewerIds: string[];
  canManage: boolean;
}

export interface Task {
  id: string;
  code: string;
  projectId: string;
  taskSetId?: string;
  title: string;
  description?: string;
  status: TaskStatus;
  assigneeId: string | null;
  dueDate: string | null;
  /** 计划时间档案：UTC ISO 时间戳；耗时由起止派生 */
  plannedStartAt?: string | null;
  plannedEndAt?: string | null;
  plannedDurationMinutes?: number | null;
  actualStartAt?: string | null;
  actualDurationMinutes?: number | null;
  order: number;
  priority?: Priority | null;
  prioritySource?: 'manual' | 'auto';
  tags?: string[]; // 兼容旧字段：标签名称数组
  tagIds?: string[];
  tagRefs?: Tag[];
  subtasks?: Subtask[];
  dependsOn?: string[]; // 前置任务 id 列表
  sensitivity?: TaskSensitivity;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
  // 联表字段
  assigneeName?: string | null;
}

export interface Comment {
  id: string;
  taskId: string;
  authorId: string;
  authorName: string;
  content: string;
  createdAt: string;
}

export interface Attachment {
  id: string;
  taskId: string;
  fileName: string;
  url: string;
  mimeType: string;
  size: number;
  uploadedBy: string;
  createdAt: string;
}

export type ActivityType =
  | 'TASK_CREATED' | 'STATUS_CHANGED' | 'ASSIGNEE_CHANGED'
  | 'DUE_DATE_CHANGED' | 'PRIORITY_CHANGED' | 'COMMENT_ADDED'
  | 'ATTACHMENT_ADDED' | 'SUBTASK_CHANGED' | 'TASK_DELETED'
  | 'CONFIG_CHANGED' | 'DEPENDENCY_CHANGED' | 'PROJECT_CLOSED' | 'PROJECT_REOPENED'
  | 'CALENDAR_LINK_CHANGED';

export interface Activity {
  id: string;
  taskId?: string;
  projectId?: string;
  actorId: string;
  actorName?: string;
  type: ActivityType;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface AutoRule {
  id: string;
  field: 'priority' | 'tags' | 'subtasks';
  keyword: string[];
  value: string;
  enabled: boolean;
}

export interface StatusConfig {
  key: TaskStatus;
  label: string;
  color: string;
  icon: string;
  /** 语义分类；缺省时按内置状态推断（DONE→done，ON_HOLD/ABANDONED→inactive，其余→active） */
  kind?: StatusKind;
}

/** AI 能力预留配置：密钥只从 apiKeyEnv 指定的环境变量读取，不入库、不下发 */
export interface AiConfig {
  enabled: boolean;
  provider: 'none' | 'openai-compatible';
  endpoint: string;
  model: string;
  apiKeyEnv: string;
  timeoutMs: number;
  maxTokens: number;
  temperature: number;
}

export type AiJobKind = 'split_tasks' | 'summarize_project' | 'summarize_task' | 'suggest_tags' | 'test';
export type AiJobStatus = 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'DISABLED';

export interface AiJob {
  id: string;
  kind: AiJobKind;
  status: AiJobStatus;
  inputRef?: string | null;
  output: unknown;
  error?: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 事件折叠记录单快照：字段与正面/背面三折版式一一对应 */
export interface EventRecordPayload {
  projectId: string;
  version: number;
  generatedAt: string;
  generatedBy: string;
  index: {
    eventNo: string;
    projectName: string;
    occurredDate: string;
    category: string;
    location: string;
    level: string;
    source: string;
    reporter: string;
    closureStatus: string;
    responseDuration: string;
    closureDuration: string;
    handlerSign: string;
    archivist: string;
    archiveDate: string;
  };
  summary: string;
  conclusion: string;
  process: { time: string; action: string; executor: string; result: string }[];
  memo: {
    relatedPeople: string;
    relatedSource: string;
    todos: string[];
    risks: string[];
    evidenceKinds: string[];
    handoverOut: string;
    handoverIn: string;
    noteSummary?: { title: string; authorName: string; updatedAt: string }[];
  };
  handovers: { time: string; from: string; to: string; note: string }[];
  attachments: { name: string; kind: string; location: string }[];
  checklist: string[];
  confidentiality: string;
  retention: string;
  timeline: { time: string; text: string }[];
  leftover: { taskId?: string; problem: string; owner: string; nextStep: string; deadline: string }[];
  communications: { time: string; target: string; summary: string; conclusion: string }[];
  lessons: string;
  seal: { sealedBy: string; sealedDate: string; openedBy: string; openedDate: string };
  stats: { total: number; done: number; open: number; overdue: number; completionRate: number };
}

export interface ProjectRecord {
  id: string;
  projectId: string;
  version: number;
  payload: EventRecordPayload;
  generatedBy: string;
  generatedAt: string;
}

export type ReportPeriodType = 'day' | 'week' | 'month';
export interface FoldedEvent {
  taskId: string; code: string; title: string; day: string;
  from: string; to: string; action: string; actors: string[]; count: number;
}
export interface ReportPayload {
  periodType: ReportPeriodType;
  periodKey: string;
  from: string; to: string;
  scope: string;
  generatedAt: string;
  overview: {
    total: number; done: number; open: number; overdue: number;
    created: number; completed: number; completionRate: number;
    prevCreated: number; prevCompleted: number;
    createdDelta: number; completedDelta: number;
    closedProjects: number; leftoverTotal: number; leftoverClosed: number; leftoverClosureRate: number;
  };
  byProject: { id: string; name: string; codePrefix: string; total: number; done: number; created: number; completed: number; overdue: number }[];
  byMember: { id: string; name: string; total: number; done: number; created: number; completed: number; overdue: number }[];
  risks: { taskId: string; code: string; title: string; kind: 'OVERDUE' | 'STALLED' | 'BLOCKED'; detail: string; assigneeName: string }[];
  highlights: FoldedEvent[];
  events: FoldedEvent[];
  recordVersions: { projectId: string; projectName: string; version: number; eventNo: string; generatedAt: string }[];
}
export interface ReportRecord {
  id: string; periodType: ReportPeriodType; periodKey: string; scope: string;
  payload: ReportPayload; generatedBy: string; generatedAt: string;
}

export interface Note {
  id: string;
  authorId: string;
  authorName?: string;
  projectId: string | null;
  projectName?: string | null;
  title: string;
  content: string;
  pinned: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  taskIds?: string[];
  isMine?: boolean;
  canEdit?: boolean;
}
export interface NoteRevision {
  id: string; noteId: string; title: string; content: string;
  savedBy: string; savedByName?: string; createdAt: string;
}

export type WecomWorkbenchMetric = 'mine' | 'overdue' | 'dueSoon' | 'doneToday' | 'unread';
export interface WecomWorkbenchItem { key: string; metric: WecomWorkbenchMetric; }
export type WecomMessageType = 'text' | 'markdown' | 'textcard' | 'news' | 'template_card';
export const WECOM_MESSAGE_TYPES: readonly WecomMessageType[] = ['text', 'markdown', 'textcard', 'news', 'template_card'];

export interface AppConfig {
  id: 'default';
  ai?: AiConfig;
  brand: {
    name: string;
    logoUrl?: string;
    primaryColor: string;
    fontFamily: string;
  };
  task: {
    statuses: StatusConfig[];
    priority: { enabled: boolean; mode: 'manual' | 'auto' | 'both'; rules: AutoRule[] };
    tags: { enabled: boolean; options: string[]; mode: 'manual' | 'auto' | 'both'; rules: AutoRule[] };
    subtasks: { enabled: boolean; autoSuggest: boolean; rules: AutoRule[] };
  };
  notification: {
    wecomEnabled: boolean;
    wecomCorpId: string;
    wecomAgentId: string;
    wecomSecret: string;
    wecomCallbackToken?: string;
    wecomCallbackAesKey?: string;
    wecomWorkbenchEnabled?: boolean;
    wecomWorkbenchItems?: WecomWorkbenchItem[];
    wecomMessageType?: WecomMessageType;
    wecomAutoLogin?: boolean;
    wecomCardEnabled?: boolean;
    wecomCardAutoPush?: boolean;
    groupRobotWebhook?: string;
    events: Record<string, boolean>;
    remindBeforeDays: number;
    dueTodayRemindTime?: string;
    reportDailyEnabled?: boolean;
    reportWeeklyEnabled?: boolean;
    reportMonthlyEnabled?: boolean;
  };
  home?: HomeLayout;
  /** 系统与扩展能力开关（由管理员在设置页配置，缺省值见 server/config.ts） */
  features?: SystemFeatures;
  updatedAt: string;
  updatedBy: string;
}

/** 系统级能力配置 */
export interface SystemFeatures {
  /** SSE 实时推送 */
  realtime: boolean;
  /** 回收站保留天数（0 表示不自动清理） */
  trashRetentionDays: number;
  /** 列表接口默认分页大小 */
  pageSize: number;
  /** 周期任务自动生成 */
  recurrence: boolean;
  /** 允许成员导出/导入任务数据 */
  dataTransfer: boolean;
  /** 全局写接口限流（次/分钟/用户） */
  writeRateLimit: number;
}

/** 统一分页响应 */
export interface Paged<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

/** 周期任务规则 */
export type RecurrenceRule = 'daily' | 'weekly' | 'monthly' | 'weekdays' | 'custom';
export interface TaskRecurrence {
  id: string;
  projectId: string;
  taskId: string | null;
  title: string;
  description: string | null;
  assigneeId: string | null;
  priority: string | null;
  tags: string[];
  subtasks: unknown[];
  taskSetId: string | null;
  rule: RecurrenceRule;
  interval: number;
  weekdays: number[];
  monthDay: number | null;
  startDate: string;
  endDate: string | null;
  nextRun: string;
  lastRun: string | null;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
}

/** 个人通知偏好 */
export interface NotificationPreferences {
  channels: { inbox: boolean; wecom: boolean };
  mutedTypes: string[];
  quietHours: { start: string; end: string } | null;
}

/** 新建任务默认值（个人偏好） */
export type TaskDefaultDueDate = 'today' | 'tomorrow' | 'none';
export type TaskDefaultAssignee = 'me' | 'projectOwner' | 'none';
export interface TaskCreateDefaults {
  dueDate: TaskDefaultDueDate;
  assignee: TaskDefaultAssignee;
}

/** 回收站条目 */
export interface TrashItem {
  id: string;
  code: string;
  projectId: string;
  projectName: string;
  title: string;
  status: string;
  deletedAt: string;
  deletedBy: string;
  deletedByName: string;
}

/** 备份文件信息 */
export interface BackupInfo {
  name: string;
  size: number;
  createdAt: string;
  includesAttachments: boolean;
}

/** SSE 实时事件 */
export interface LiveEvent {
  id: string;
  type: 'task' | 'inbox' | 'message' | 'config' | 'project' | 'ping';
  action: string;
  userIds?: string[];
  payload?: unknown;
  createdAt: string;
}

/** 访问日志条目 */
export interface AccessLogEntry {
  requestId: string;
  userId: string | null;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  createdAt: string;
}

export interface ApiResponse<T> {
  code: number;
  data: T;
  message: string;
}

export interface TaskListQuery {
  status?: TaskStatus;
  assignee?: string;
  q?: string;
  sort?: 'dueDate' | 'order';
}

// 工作台主页：一次请求聚合「与我相关 + 跨项目 + 今天」的信息
export interface HomeTask {
  id: string;
  code: string;
  title: string;
  status: TaskStatus;
  dueDate: string | null;
  projectId: string;
  projectName: string;
  source?: 'project' | 'personal';
  assigneeId?: string | null;
}

// 日程事件：时间轴日历与点击弹出的邀请卡片
export type EventResponse = 'pending' | 'accepted' | 'tentative' | 'declined';
export type CalendarEventColor = 'blue' | 'purple' | 'amber' | 'green' | 'pink' | 'teal';
/** 日程可关联的实体类型；新增类型须同步服务端 eventLinks.ts 的解析器 */
export type CalendarLinkKind = 'task' | 'note' | 'conversation';
export type CalendarLinkStatus = 'ok' | 'hidden' | 'missing';
export interface CalendarEventLink {
  kind: CalendarLinkKind;
  refId: string;
  /** 按当前查看者权限解析：ok 可跳转、hidden 无权查看、missing 目标已失效 */
  status: CalendarLinkStatus;
  title: string;
  subtitle: string;
  url: string;
  createdBy: string;
  createdAt: string;
}
export interface CalendarLinkInput { kind: CalendarLinkKind; refId: string }
/** 反向查询「相关日程」用的精简引用 */
export interface CalendarEventRef {
  id: string;
  title: string;
  date: string;
  startMinute: number;
  endMinute: number;
  color: CalendarEventColor;
  myResponse: EventResponse;
}
export interface CalendarEventAttendee {
  userId: string;
  name: string;
  response: EventResponse;
  respondedAt?: string | null;
}
/** startMinute / endMinute 为业务时区当天 00:00 起的分钟数，范围 0 ~ 1440 */
export interface CalendarEvent {
  id: string;
  title: string;
  description: string;
  date: string;
  startMinute: number;
  endMinute: number;
  location: string;
  color: CalendarEventColor;
  organizerId: string;
  organizerName: string;
  attendees: CalendarEventAttendee[];
  myResponse: EventResponse;
  canManage: boolean;
  links: CalendarEventLink[];
  createdAt: string;
  updatedAt: string;
}
export interface CalendarEventInput {
  title: string;
  description?: string;
  date: string;
  startMinute: number;
  endMinute: number;
  location?: string;
  color?: CalendarEventColor;
  attendeeIds: string[];
  links?: CalendarLinkInput[];
}
export interface CalendarEventList {
  today: string;
  items: CalendarEvent[];
}
export interface HomeNotice {
  id: string;
  type: string;
  taskId?: string;
  conversationId?: string;
  senderId?: string;
  title: string;
  code?: string;
  createdAt: string;
}
// 消息中心统一未读口径：通知未读 + 会话未读
export interface UnreadSummary {
  notices: number;
  chats: number;
  total: number;
}
export interface HomeActivity {
  id: string;
  actorName: string;
  projectName: string;
  taskId?: string;
  description: string;
  createdAt: string;
}
export type HomeModule = 'metrics' | 'attention' | 'schedule' | 'notes' | 'notices' | 'projectLoad' | 'recent';
export type HomeMetric = 'mine' | 'overdue' | 'dueSoon' | 'doneToday' | 'unread' | 'completionRate';
export interface HomeLayout {
  modules: HomeModule[];
  metrics: HomeMetric[];
  attentionLimit: number;
  noticeLimit: number;
  recentLimit: number;
  dueSoonDays: number;
  showActions: boolean;
}
export interface HomeLayoutInfo {
  layout: HomeLayout;
  source: 'default' | 'custom';
}
export interface HomeData {
  generatedAt: string;
  today: string;
  layout: HomeLayoutInfo;
  summary: {
    mine: number; overdue: number; dueSoon: number;
    doneToday: number; unread: number; completionRate: number;
  };
  attention: HomeTask[];
  schedule: HomeTask[];
  recentNotes: Note[];
  notices: HomeNotice[];
  recent: HomeActivity[];
  projectLoad: { id: string; name: string; codePrefix: string; open: number; total: number }[];
}

// 项目合集：部门口径归档容器，仅对项目做多对多分组，不改变项目本身的权限与编号
export interface ProjectCollection {
  id: string;
  name: string;
  code: string | null;
  description: string | null;
  ownerId: string;
  memberIds: string[];
  visibility: ProjectVisibility;
  color: string | null;
  sortOrder: number;
  archivedAt: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  canManage?: boolean;
  canCreateProject?: boolean;
  // 以下仅统计当前用户可见的项目，不泄露不可见项目
  projects?: Project[];
  summary?: {
    projectCount: number;
    activeCount: number;
    closedCount: number;
    myOpen: number;
    myOverdue: number;
    recordCount: number;
  };
}
