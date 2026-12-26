import { db } from './db.js';
import type { AuthUser } from './auth.js';
import { canViewProject, projectRow } from './visibility.js';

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

/** 前置未完成任务数量（不返回任务编号，避免跨项目探测私密任务） */
export function unfinishedDeps(dependsOn: string[]): number {
  if (!dependsOn.length) return 0;
  const placeholders = dependsOn.map(() => '?').join(',');
  const row = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE id IN (${placeholders}) AND status<>'DONE' AND archived=0 AND deleted_at IS NULL`)
    .get(...dependsOn) as { n: number };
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
  const rows = dependsOn.length
    ? db.prepare(`SELECT id, project_id FROM tasks WHERE id IN (${placeholders}) AND deleted_at IS NULL`).all(...dependsOn) as { id: string; project_id: string }[]
    : [];
  if (rows.length !== dependsOn.length) return '前置任务不存在';
  if (rows.some((r) => r.project_id !== projectId)) return '前置任务必须属于同一项目';
  if (!canViewProject(user, project)) return '无权访问该项目';
  if (taskId && wouldCycle(taskId, dependsOn)) return '依赖会形成循环，已阻止';
  return null;
}
