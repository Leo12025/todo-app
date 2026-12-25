-- 日 / 周 / 月报归档：按周期与范围唯一，重算时 UPSERT 覆盖
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  period_type TEXT NOT NULL,
  period_key TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'all',
  payload_json TEXT NOT NULL,
  generated_by TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  UNIQUE(period_type, period_key, scope)
);
CREATE INDEX IF NOT EXISTS idx_reports_period ON reports(period_type, period_key DESC);
