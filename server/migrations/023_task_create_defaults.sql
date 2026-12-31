-- 新建任务默认值：每个用户独立的预填偏好
CREATE TABLE IF NOT EXISTS user_task_create_defaults (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  due_date TEXT NOT NULL,
  assignee TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
