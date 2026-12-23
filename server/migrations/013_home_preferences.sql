-- 工作台自定义显示：每个用户的布局偏好（全局默认仍存于 app_config.home）
CREATE TABLE IF NOT EXISTS user_home_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  layout_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
