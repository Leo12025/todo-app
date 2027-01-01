-- 022: 任务时间档案（计划开始、预计完成、实际开始；实际完成复用 completed_at，耗时由起止派生）
-- 统一存 UTC ISO 8601 时间戳，展示按Asia/Shanghai业务时区换算
ALTER TABLE tasks ADD COLUMN planned_start_at TEXT;
ALTER TABLE tasks ADD COLUMN planned_end_at TEXT;
ALTER TABLE tasks ADD COLUMN actual_start_at TEXT;
ALTER TABLE personal_tasks ADD COLUMN planned_start_at TEXT;
ALTER TABLE personal_tasks ADD COLUMN planned_end_at TEXT;
ALTER TABLE personal_tasks ADD COLUMN actual_start_at TEXT;
CREATE INDEX IF NOT EXISTS idx_tasks_planned_start ON tasks(planned_start_at);
CREATE INDEX IF NOT EXISTS idx_personal_tasks_planned_start ON personal_tasks(user_id, planned_start_at);
