-- 022: 附件版本元数据与检索索引
ALTER TABLE attachment_versions ADD COLUMN size INTEGER NOT NULL DEFAULT 0;
ALTER TABLE attachment_versions ADD COLUMN mime_type TEXT NOT NULL DEFAULT 'image/png';
CREATE INDEX IF NOT EXISTS idx_attachments_url ON attachments(url);
CREATE INDEX IF NOT EXISTS idx_attachment_versions_url ON attachment_versions(url);
CREATE INDEX IF NOT EXISTS idx_attachments_file_name ON attachments(file_name);
