-- 支持已登录用户发起企微绑定：OAuth state 关联发起绑定的用户
ALTER TABLE oauth_states ADD COLUMN bind_user_id TEXT;
CREATE INDEX IF NOT EXISTS idx_wecom_contacts_bound ON wecom_contacts(bound_user_id);
