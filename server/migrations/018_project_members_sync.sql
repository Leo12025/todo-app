-- 018: project_members 由触发器自动对账 projects.member_ids / owner_id。
-- 这样所有既有与未来的项目成员写入路径都不需要额外埋点，也不会出现真相源与物化表漂移。
CREATE TRIGGER IF NOT EXISTS trg_projects_members_insert AFTER INSERT ON projects BEGIN
  INSERT OR IGNORE INTO project_members (user_id, project_id, source)
    SELECT NEW.owner_id, NEW.id, 'owner' WHERE NEW.owner_id IS NOT NULL AND NEW.owner_id <> '';
  INSERT OR IGNORE INTO project_members (user_id, project_id, source)
    SELECT je.value, NEW.id, 'member'
    FROM json_each(CASE WHEN json_valid(NEW.member_ids) THEN NEW.member_ids ELSE '[]' END) je
    WHERE typeof(je.value) = 'text' AND je.value <> '';
END;

CREATE TRIGGER IF NOT EXISTS trg_projects_members_update AFTER UPDATE OF member_ids, owner_id ON projects BEGIN
  DELETE FROM project_members WHERE project_id = NEW.id;
  INSERT OR IGNORE INTO project_members (user_id, project_id, source)
    SELECT NEW.owner_id, NEW.id, 'owner' WHERE NEW.owner_id IS NOT NULL AND NEW.owner_id <> '';
  INSERT OR IGNORE INTO project_members (user_id, project_id, source)
    SELECT je.value, NEW.id, 'member'
    FROM json_each(CASE WHEN json_valid(NEW.member_ids) THEN NEW.member_ids ELSE '[]' END) je
    WHERE typeof(je.value) = 'text' AND je.value <> '';
END;

CREATE TRIGGER IF NOT EXISTS trg_projects_members_delete AFTER DELETE ON projects BEGIN
  DELETE FROM project_members WHERE project_id = OLD.id;
END;
