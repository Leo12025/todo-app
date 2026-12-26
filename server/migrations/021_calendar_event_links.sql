-- 021: 日程与任务 / 笔记 / 会话的关联（异构链接，kind 由服务端白名单约束）
-- 不设外键级联：目标异构且可能软删除，由 resolveEventLink 判定失效、pruneDanglingEventLinks 定时清理
CREATE TABLE IF NOT EXISTS calendar_event_links (
  event_id TEXT NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (event_id, kind, ref_id)
);
CREATE INDEX IF NOT EXISTS idx_calendar_event_links_ref ON calendar_event_links(kind, ref_id, event_id);
