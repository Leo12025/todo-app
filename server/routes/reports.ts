import { Router } from 'express';
import { db } from '../db.js';
import { requireAdmin, actor as currentActor } from '../auth.js';
import { visibleProjectIds } from '../visibility.js';
import { generateAndPushReport, listReports, leftoverClosure, mapReport, sanitizeReport } from '../reports.js';
import type { ApiResponse, ReportPeriodType } from '@shared/types';

export const reportRoutes = Router();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });
const PERIODS = new Set(['day', 'week', 'month']);

reportRoutes.get('/reports', (req, res) => {
  const q = req.query as { limit?: string; periodType?: string };
  const limit = Math.min(100, Math.max(1, Number(q.limit) || 60));
  const rows = listReports(limit, q.periodType);
  res.json(ok(rows.map((r) => ({ ...r, payload: sanitizeReport(r.payload, req.authUser!) }))));
});

reportRoutes.get('/reports/leftovers', (req, res) => {
  const visible = visibleProjectIds(req.authUser!);
  const summary = leftoverClosure(visible);
  const rows = visible.length
    ? db.prepare(`SELECT pr.project_id, pr.version, pr.payload_json, p.name AS project_name
        FROM project_records pr JOIN projects p ON p.id=pr.project_id
        WHERE pr.project_id IN (${visible.map(() => '?').join(',')}) ORDER BY pr.generated_at DESC LIMIT 100`)
      .all(...visible) as { project_id: string; version: number; payload_json: string; project_name: string }[]
    : [];
  const seen = new Set<string>();
  const items: { taskId: string; problem: string; owner: string; deadline: string; projectId: string; projectName: string; version: number; status: string }[] = [];
  for (const r of rows) {
    let payload: { leftover?: { taskId?: string; problem: string; owner: string; deadline: string }[] };
    try { payload = JSON.parse(r.payload_json); } catch { continue; }
    for (const item of payload.leftover ?? []) {
      if (!item.taskId || seen.has(item.taskId)) continue;
      seen.add(item.taskId);
      const t = db.prepare('SELECT status FROM tasks WHERE id=?').get(item.taskId) as { status: string } | undefined;
      items.push({
        taskId: item.taskId, problem: item.problem, owner: item.owner, deadline: item.deadline,
        projectId: r.project_id, projectName: r.project_name, version: r.version,
        status: t?.status ?? 'DELETED',
      });
    }
  }
  res.json(ok({ summary, items }));
});

reportRoutes.get('/reports/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM reports WHERE id=?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json(fail('报告不存在', 404));
  const record = mapReport(row);
  res.json(ok({ ...record, payload: sanitizeReport(record.payload, req.authUser!) }));
});

// 管理员立即生成/重算日、周、月报并可选推送企微
reportRoutes.post('/reports/generate', requireAdmin, async (req, res, next) => {
  try {
    const body = (req.body ?? {}) as { periodType?: ReportPeriodType; push?: boolean };
    const type = body.periodType ?? 'day';
    if (!PERIODS.has(type)) return res.status(400).json(fail('报告周期应为 day / week / month', 400));
    const record = await generateAndPushReport(type, req.authUser!, body.push !== false);
    res.json(ok({ ...record, payload: sanitizeReport(record.payload, req.authUser!) }, '报告已生成'));
  } catch (e) { next(e); }
});
