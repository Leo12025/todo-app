-- 项目内任务分组（任务集）：支持排序与按分组归属查询
ALTER TABLE task_sets ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_tasks_task_set ON tasks(task_set_id);
