-- 权限关联历史数据修复：users.project_ids 与 projects.member_ids 曾各自维护，
-- 导致成员页显示的所属项目与实际可见性不一致。以 projects.member_ids（可见性判断的真相源）
-- 为准重建冗余字段；项目已删除或从未真正加入的 ID 一并清除。

UPDATE users
SET project_ids = COALESCE((
  SELECT json_group_array(p.id)
  FROM projects p
  WHERE EXISTS (
    SELECT 1 FROM json_each(p.member_ids) je WHERE je.value = users.id
  )
), '[]');
