-- 登录账号：用户名 + 密码哈希（scrypt$salt$hash），企微绑定字段 users.wecom_user_id 已在 001 中存在
ALTER TABLE users ADD COLUMN username TEXT;
ALTER TABLE users ADD COLUMN password_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wecom ON users(wecom_user_id);

-- 会话（httpOnly Cookie 中的 token）
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- 企微扫码后待绑定的短期票据
CREATE TABLE IF NOT EXISTS wecom_bind_tickets (
  ticket TEXT PRIMARY KEY,
  wecom_user_id TEXT NOT NULL,
  wecom_name TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  bound_user_id TEXT
);
