-- 020: 日程事件（时间轴日历）与参与人回复
-- 时间统一用业务时区自然日 + 当天分钟数表示，避免跨时区 UTC 偏移
CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL,
  start_minute INTEGER NOT NULL,
  end_minute INTEGER NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT 'blue',
  organizer_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_calendar_events_date ON calendar_events(date, start_minute);

-- 组织者同时写入参与人表（默认 accepted），回复状态与邀请关系落同一张表
CREATE TABLE IF NOT EXISTS calendar_event_attendees (
  event_id TEXT NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  response TEXT NOT NULL DEFAULT 'pending',
  responded_at TEXT,
  PRIMARY KEY (event_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_calendar_event_attendees_user ON calendar_event_attendees(user_id, event_id);
