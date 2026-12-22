-- 个人空间：任务独立于 projects / tasks 与正式编号体系，仅本人可见
CREATE TABLE IF NOT EXISTS personal_tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'TODO',
  due_date TEXT,
  priority TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_personal_tasks_user ON personal_tasks(user_id, status, due_date);

-- 正式项目编号前缀全局唯一（大小写不敏感），避免任务编号体系撞车
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_code_prefix ON projects(UPPER(code_prefix));
