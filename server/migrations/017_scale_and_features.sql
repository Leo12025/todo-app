-- 017: 规模扩展性 + 新增能力的存储地基
-- 1) project_members：把 projects.member_ids 的 JSON 关系物化，替代逐项目 json_each / 全表扫描的可见性判定。
--    owner 与 member 均落表；合集负责人因涉及 collection_projects 动态关系，仍由 EXISTS 子查询判定。
CREATE TABLE IF NOT EXISTS project_members (
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'member',
  PRIMARY KEY (user_id, project_id)
);
CREATE INDEX IF NOT EXISTS idx_project_members_project ON project_members(project_id, user_id);

INSERT OR IGNORE INTO project_members (user_id, project_id, source)
  SELECT owner_id, id, 'owner' FROM projects WHERE owner_id IS NOT NULL AND owner_id <> '';
INSERT OR IGNORE INTO project_members (user_id, project_id, source)
  SELECT je.value, p.id, 'member' FROM projects p,
    json_each(CASE WHEN json_valid(p.member_ids) THEN p.member_ids ELSE '[]' END) je
  WHERE typeof(je.value) = 'text' AND je.value <> '';

-- 2) 任务表扩展：乐观锁版本、软删除（回收站）、周期任务关联
ALTER TABLE tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN deleted_at TEXT;
ALTER TABLE tasks ADD COLUMN deleted_by TEXT;
ALTER TABLE tasks ADD COLUMN recurrence_id TEXT;

-- 3) 覆盖主要查询条件的索引
CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_completed ON tasks(completed_at);
CREATE INDEX IF NOT EXISTS idx_tasks_project_sort ON tasks(project_id, archived, sort_order);
CREATE INDEX IF NOT EXISTS idx_tasks_project_assignee ON tasks(project_id, assignee_id, archived);
CREATE INDEX IF NOT EXISTS idx_tasks_project_due2 ON tasks(project_id, archived, due_date, status);
CREATE INDEX IF NOT EXISTS idx_tasks_deleted ON tasks(deleted_at, project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_recurrence ON tasks(recurrence_id);
CREATE INDEX IF NOT EXISTS idx_activities_project_created ON activities(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activities_type_created ON activities(type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wecom_sync_scope ON wecom_sync_logs(target, target_id, created_at);
CREATE INDEX IF NOT EXISTS idx_notes_author_updated ON notes(author_id, pinned DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at DESC);

-- 4) 周期/重复任务规则
CREATE TABLE IF NOT EXISTS task_recurrences (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  task_id TEXT,
  title TEXT NOT NULL,
  description TEXT,
  assignee_id TEXT,
  priority TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  subtasks TEXT NOT NULL DEFAULT '[]',
  task_set_id TEXT,
  rule TEXT NOT NULL DEFAULT 'daily',
  interval INTEGER NOT NULL DEFAULT 1,
  weekdays TEXT NOT NULL DEFAULT '[]',
  month_day INTEGER,
  start_date TEXT NOT NULL,
  end_date TEXT,
  next_run TEXT NOT NULL,
  last_run TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recurrences_due ON task_recurrences(enabled, next_run);
CREATE INDEX IF NOT EXISTS idx_recurrences_project ON task_recurrences(project_id, enabled);

-- 5) 用户级通知偏好（渠道 / 免打扰类型 / 免打扰时段）
CREATE TABLE IF NOT EXISTS user_notification_preferences (
  user_id TEXT PRIMARY KEY,
  channels TEXT NOT NULL DEFAULT '{"inbox":true,"wecom":true}',
  muted_types TEXT NOT NULL DEFAULT '[]',
  quiet_hours TEXT,
  updated_at TEXT NOT NULL
);

-- 6) 访问日志：请求 ID / 耗时 / 状态码，供可观测性查询与慢请求定位
CREATE TABLE IF NOT EXISTS access_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  user_id TEXT,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_access_logs_created ON access_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_access_logs_slow ON access_logs(duration_ms DESC, created_at DESC);
