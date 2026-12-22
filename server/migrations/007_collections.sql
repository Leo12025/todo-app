-- 项目合集：部门口径的项目归档容器（多对多归属，不层级嵌套）

CREATE TABLE IF NOT EXISTS project_collections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  code TEXT UNIQUE,
  description TEXT,
  owner_id TEXT NOT NULL REFERENCES users(id),
  member_ids TEXT NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'private',
  color TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collections_visibility ON project_collections(visibility);
CREATE INDEX IF NOT EXISTS idx_collections_owner ON project_collections(owner_id);

CREATE TABLE IF NOT EXISTS collection_projects (
  collection_id TEXT NOT NULL REFERENCES project_collections(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  added_by TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (collection_id, project_id)
);
CREATE INDEX IF NOT EXISTS idx_collection_projects_project ON collection_projects(project_id);
