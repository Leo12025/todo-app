-- 019: 字段级权限 —— 敏感任务的可见范围（默认 normal 完全兼容既有行为）
ALTER TABLE tasks ADD COLUMN sensitivity TEXT NOT NULL DEFAULT 'normal';

CREATE TABLE IF NOT EXISTS task_viewers (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  granted_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_task_viewers_user ON task_viewers(user_id, task_id);
CREATE INDEX IF NOT EXISTS idx_tasks_sensitivity ON tasks(project_id, sensitivity, archived);
