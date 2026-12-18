-- 附件版本历史
CREATE TABLE IF NOT EXISTS attachment_versions (
  id TEXT PRIMARY KEY,
  attachment_id TEXT NOT NULL REFERENCES attachments(id),
  version INTEGER NOT NULL,
  url TEXT NOT NULL,
  annotated INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_att_versions ON attachment_versions(attachment_id, version);

-- 任务模板
CREATE TABLE IF NOT EXISTS task_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  items TEXT NOT NULL DEFAULT '[]',  -- [{title, assigneeId, dueOffsetDays, priority}]
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 归档字段（软删除/归档）
ALTER TABLE tasks ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_tasks_archived ON tasks(archived);

-- 企微通讯录同步状态
CREATE TABLE IF NOT EXISTS wecom_contacts (
  wecom_user_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  department TEXT,
  synced_at TEXT NOT NULL,
  bound_user_id TEXT
);
