// 前后端共享类型 —— 唯一数据源

export type TaskStatus = 'TODO' | 'IN_PROGRESS' | 'DONE';
export type Priority = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';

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
}

export interface TaskSet {
  id: string;
  projectId: string;
  name: string;
  createdAt: string;
}

export interface Subtask {
  id: string;
  title: string;
  done: boolean;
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
  order: number;
  priority?: Priority | null;
  prioritySource?: 'manual' | 'auto';
  tags?: string[];
  subtasks?: Subtask[];
  dependsOn?: string[]; // 前置任务 id 列表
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
  | 'CONFIG_CHANGED' | 'DEPENDENCY_CHANGED';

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
}

export interface AppConfig {
  id: 'default';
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
    groupRobotWebhook?: string;
    events: Record<string, boolean>;
    remindBeforeDays: number;
  };
  updatedAt: string;
  updatedBy: string;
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
}
export interface HomeNotice {
  id: string;
  type: string;
  taskId?: string;
  title: string;
  code?: string;
  createdAt: string;
}
export interface HomeActivity {
  id: string;
  actorName: string;
  projectName: string;
  taskId?: string;
  description: string;
  createdAt: string;
}
export interface HomeData {
  generatedAt: string;
  today: string;
  summary: {
    mine: number; overdue: number; dueSoon: number;
    doneToday: number; unread: number; completionRate: number;
  };
  attention: HomeTask[];
  notices: HomeNotice[];
  recent: HomeActivity[];
  projectLoad: { id: string; name: string; codePrefix: string; open: number; total: number }[];
}
