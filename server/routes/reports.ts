import { Router } from 'express';
import { db } from '../db.js';
import { requireAdmin, actor as currentActor } from '../auth.js';
import { visibleProjectIds, visibleTaskWhere } from '../visibility.js';
import { countReports, generateAndPushReport, listReports, leftoverClosure, mapReport, sanitizeReport, taskProjectMap } from '../reports.js';
import { paged, parsePaging, safeJson } from '../pagination.js';
import type { ApiResponse, ReportPayload, ReportPeriodType } from '@shared/types';

export const reportRoutes = Router();
const ok = <T>(data: T, message = 'ok'): ApiResponse<T> => ({ code: 0, data, message });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });
const PERIODS = new Set(['day', 'week', 'month']);

/** 一次性收集所有报告明细里的任务 ID，供 sanitizeReport 共用同一份预取映射 */
function mapFor(payloads: ReportPayload[], taskFilter: { sql: string; params: string[] }): Map<string, string> {
  const ids: string[] = [];
  for (const p of payloads) {
    for (const r of p.risks ?? []) ids.push(r.taskId);
    for (const e of p.highlights ?? []) ids.push(e.taskId);
    for (const e of p.events ?? []) ids.push(e.taskId);
  }
  return taskProjectMap(ids, taskFilter);
}

reportRoutes.get('/reports', (req, res) => {
  const q = req.query as { periodType?: string };
  const paging = parsePaging(req, 60);
  const limit = Math.min(100, paging.limit); // /reports 单页上限 100
  const offset = paging.offset;
  const rows = listReports(limit, q.periodType, offset);
  const map = mapFor(rows.map((r) => r.payload), visibleTaskWhere(req.authUser!));
  const items = rows.map((r) => ({ ...r, payload: sanitizeReport(r.payload, req.authUser!, map) }));
  // 未传分页参数时保持原数组返回；传了才返回 Paged<T>（含 total）
  if (paging.enabled) return res.json(ok(paged(items, countReports(q.periodType), limit, offset)));
  res.json(ok(items));
});

reportRoutes.get('/reports/leftovers', (req, res) => {
  const visible = visibleProjectIds(req.authUser!);
  const vf = visibleTaskWhere(req.authUser!);
  const summary = leftoverClosure(visible, vf);
  const rows = visible.length
    ? db.prepare(`SELECT pr.project_id, pr.version, pr.payload_json, p.name AS project_name
        FROM project_records pr JOIN projects p ON p.id=pr.project_id
        WHERE pr.project_id IN (${visible.map(() => '?').join(',')}) ORDER BY pr.generated_at DESC LIMIT 100`)
      .all(...visible) as { project_id: string; version: number; payload_json: string; project_name: string }[]
    : [];
  const seen = new Set<string>();
  const draft: { taskId: string; problem: string; owner: string; deadline: string; projectId: string; projectName: string; version: number }[] = [];
  for (const r of rows) {
    const payload = safeJson<{ leftover?: { taskId?: string; problem: string; owner: string; deadline: string }[] }>(r.payload_json, {});
    for (const item of payload.leftover ?? []) {
      if (!item.taskId || seen.has(item.taskId)) continue;
      seen.add(item.taskId);
      draft.push({
        taskId: item.taskId, problem: item.problem, owner: item.owner, deadline: item.deadline,
        projectId: r.project_id, projectName: r.project_name, version: r.version,
      });
    }
  }
  // 批量预取状态，取代循环内逐条 SELECT status FROM tasks
  const statusMap = new Map<string, string>();
  const ids = draft.map((d) => d.taskId);
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const found = db.prepare(`SELECT t.id, t.status FROM tasks t WHERE t.deleted_at IS NULL AND t.id IN (${chunk.map(() => '?').join(',')})${vf.sql}`)
      .all(...chunk, ...vf.params) as { id: string; status: string }[];
    for (const t of found) statusMap.set(t.id, t.status);
  }
  const items = draft.map((d) => ({ ...d, status: statusMap.get(d.taskId) ?? 'DELETED' }));
  res.json(ok({ summary, items }));
});

reportRoutes.get('/reports/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM reports WHERE id=?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) return res.status(404).json(fail('报告不存在', 404));
  const record = mapReport(row);
  const map = mapFor([record.payload], visibleTaskWhere(req.authUser!));
  res.json(ok({ ...record, payload: sanitizeReport(record.payload, req.authUser!, map) }));
});

// 管理员立即生成/重算日、周、月报并可选推送企微
reportRoutes.post('/reports/generate', requireAdmin, async (req, res, next) => {
  try {
    const body = (req.body ?? {}) as { periodType?: ReportPeriodType; push?: boolean };
    const type = body.periodType ?? 'day';
    if (!PERIODS.has(type)) return res.status(400).json(fail('报告周期应为 day / week / month', 400));
    const vf = visibleTaskWhere(req.authUser!);
    const record = await generateAndPushReport(type, req.authUser!, body.push !== false, vf);
    const map = mapFor([record.payload], vf);
    res.json(ok({ ...record, payload: sanitizeReport(record.payload, req.authUser!, map) }, '报告已生成'));
  } catch (e) { next(e); }
});
