import { db } from './db.js';

// 任务依赖公共规则：单条更新与批量操作共用，避免校验被绕过
export function depsOf(id: string): string[] {
  const row = db.prepare('SELECT depends_on FROM tasks WHERE id=?').get(id) as { depends_on: string } | undefined;
  if (!row) return [];
  try { return JSON.parse(row.depends_on ?? '[]') as string[]; } catch { return []; }
}

// 设置 dependsOn 后，检测从 taskId 出发是否会形成环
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

export function unfinishedDeps(dependsOn: string[]): string[] {
  if (!dependsOn.length) return [];
  const placeholders = dependsOn.map(() => '?').join(',');
  const rows = db.prepare(`SELECT code FROM tasks WHERE id IN (${placeholders}) AND status<>'DONE'`).all(...dependsOn) as { code: string }[];
  return rows.map((r) => r.code);
}
