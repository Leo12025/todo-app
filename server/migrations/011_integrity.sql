-- 数据完整性、唯一性与常用查询索引加固
ALTER TABLE migrations ADD COLUMN checksum TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_task_sets_project_name ON task_sets(project_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_attachment_versions_unique ON attachment_versions(attachment_id, version);
CREATE INDEX IF NOT EXISTS idx_tasks_remind ON tasks(archived, status, due_date);
CREATE INDEX IF NOT EXISTS idx_tasks_project_due ON tasks(project_id, archived, due_date);
CREATE INDEX IF NOT EXISTS idx_inbox_user_read ON inbox(user_id, is_read, created_at);
CREATE INDEX IF NOT EXISTS idx_wecom_sync_logs_created ON wecom_sync_logs(created_at);
