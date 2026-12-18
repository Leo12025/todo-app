-- 任务依赖：前置任务 id 列表（JSON 数组）
ALTER TABLE tasks ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]';

-- 轻量埋点：功能使用事件
CREATE TABLE IF NOT EXISTS telemetry (
  id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  user_id TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_telemetry_event ON telemetry(event, created_at);
CREATE INDEX IF NOT EXISTS idx_telemetry_time ON telemetry(created_at);
