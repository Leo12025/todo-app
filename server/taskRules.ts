import { db } from './db.js';
import type { AuthUser } from './auth.js';
import { canViewProject, projectRow, visibleTaskWhere } from './visibility.js';

// 任务依赖公共规则：单条更新与批量操作共用，避免校验被绕过
export function depsOf(id: string): string[] {
  const row = db.prepare('SELECT depends_on FROM tasks WHERE id=? AND deleted_at IS NULL').get(id) as { depends_on: string } | undefined;
  if (!row) return [];
  try { return JSON.parse(row.depends_on ?? '[]') as string[]; } catch { return []; }
}

export function normalizeDeps(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((d): d is string => typeof d === 'string' && !!d.trim()))];
}

/** 设置 dependsOn 后，检测从 taskId 出发是否会形成环 */
export function wouldCycle(taskId: string, dependsOn: string[]): boolean {
  const seen = new Set<string>();
  const visit = (id: string): boolean => {
    if (id === taskId) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return depsOf(id).some(visit);
  };
  return dependsOn.some(visit);
}

/** 前置未完成任务数量（不返回任务编号，避免跨项目探测私密任务）；传入 user 时按字段级权限过滤 */
export function unfinishedDeps(dependsOn: string[], user?: AuthUser): number {
  if (!dependsOn.length) return 0;
  const placeholders = dependsOn.map(() => '?').join(',');
  const vt = user ? visibleTaskWhere(user, 't') : { sql: '', params: [] as string[] };
  const row = db.prepare(`SELECT COUNT(*) AS n FROM tasks t
    WHERE t.id IN (${placeholders}) AND status_is_active(t.status)=1 AND t.archived=0 AND t.deleted_at IS NULL${vt.sql}`)
    .get(...dependsOn, ...vt.params) as { n: number };
  return row.n;
}

/**
 * 依赖归属校验：必须存在、与当前任务同项目、且对操作者可见；
 * 更新任务时同时检查新依赖是否会形成环。返回错误文案或 null。
 */
export function validateDependencies(
  taskId: string | null,
  projectId: string,
  dependsOn: string[],
  user: AuthUser,
): string | null {
  const project = projectRow(projectId);
  if (!project) return '项目不存在';
  const placeholders = dependsOn.map(() => '?').join(',');
  const vt = visibleTaskWhere(user, 't');
  const rows = dependsOn.length
    ? db.prepare(`SELECT t.id, t.project_id FROM tasks t WHERE t.id IN (${placeholders}) AND t.deleted_at IS NULL${vt.sql}`)
      .all(...dependsOn, ...vt.params) as { id: string; project_id: string }[]
    : [];
  if (rows.length !== dependsOn.length) return '前置任务不存在';
  if (rows.some((r) => r.project_id !== projectId)) return '前置任务必须属于同一项目';
  if (!canViewProject(user, project)) return '无权访问该项目';
  if (taskId && wouldCycle(taskId, dependsOn)) return '依赖会形成循环，已阻止';
  return null;
}
