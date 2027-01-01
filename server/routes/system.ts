import { Router, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { db, DATA_DIR, UPLOAD_DIR } from '../db.js';
import { actor as currentActor, requireAdmin, asyncRoute } from '../auth.js';
import { getConfig } from '../config.js';
import { businessToday } from '../env.js';
import {
  guardProjectTaskWrite, guardProjectView, visibleProjectIds, visibleProjectWhere, visibleTaskWhere,
} from '../visibility.js';
import { listResult, safeJson, selectRows } from '../pagination.js';
import { validateTaskFields, validDate, type TaskPatch } from '../validation.js';
import { validateTaskTimeFields } from '@shared/taskTime';
import { normalizeSubtasks } from '@shared/subtasks';
import { flushAccessLogs, recentAccessLogs } from '../hardening.js';
import { liveStats } from '../events.js';
import { notificationPreferences, validClock } from '../messageCenter.js';
import { createBackup, listBackups } from '../jobs.js';
import type { ApiResponse, BackupInfo, NotificationPreferences, TrashItem } from '@shared/types';

export const systemRoutes = Router();

const uid = () => globalThis.crypto.randomUUID();
const now = () => new Date().toISOString();
const ok = <T>(data: T): ApiResponse<T> => ({ code: 0, data, message: 'ok' });
const fail = (message: string, code = 1): ApiResponse<null> => ({ code, data: null, message });

const BACKUP_DIR = path.join(DATA_DIR, 'backup');
const RESTORE_STAGING = path.join(DATA_DIR, 'restore-pending');
fs.mkdirSync(BACKUP_DIR, { recursive: true });

/** 审计：与其它路由同口径（activities 表 + actorName 由读取侧富化） */
function activity(taskId: string, projectId: string, actorId: string, type: string, payload: object) {
  db.prepare('INSERT INTO activities (id,task_id,project_id,actor_id,type,payload,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(uid(), taskId, projectId, actorId, type, JSON.stringify(payload), now());
}

function dataTransferOn(res: Response): boolean {
  if (!(getConfig().features?.dataTransfer ?? true)) {
    res.status(403).json(fail('任务数据导入导出功能已关闭', 403));
    return false;
  }
  return true;
}

// ---------- 回收站 ----------
const TRASH_SELECT = `SELECT t.id, t.code, t.project_id, p.name AS project_name, t.title, t.status,
  t.deleted_at, t.deleted_by, u.name AS deleted_by_name
  FROM tasks t JOIN projects p ON p.id=t.project_id LEFT JOIN users u ON u.id=t.deleted_by
  WHERE t.deleted_at IS NOT NULL`;

function trashDto(r: Record<string, unknown>): TrashItem {
  return {
    id: r.id as string, code: r.code as string, projectId: r.project_id as string,
    projectName: r.project_name as string, title: r.title as string, status: r.status as string,
    deletedAt: r.deleted_at as string, deletedBy: (r.deleted_by as string) ?? '',
    deletedByName: (r.deleted_by_name as string) ?? '未知',
  };
}

/** 彻底清除任务后回收不再被任何记录引用的附件文件（失败不影响主流程） */
function cleanupUploadFiles(urls: string[]) {
  const usedByVersion = db.prepare('SELECT 1 FROM attachment_versions WHERE url=?');
  const usedByAttachment = db.prepare('SELECT 1 FROM attachments WHERE url=?');
  for (const url of new Set(urls)) {
    if (!url || typeof url !== 'string') continue;
    const name = path.basename(url);
    if (!name || name === '.' || name === '..' || name === 'sample-design.svg') continue;
    const file = path.resolve(UPLOAD_DIR, name);
    if (!file.startsWith(UPLOAD_DIR + path.sep)) continue;
    if (usedByVersion.get(url) || usedByAttachment.get(url)) continue;
    try { if (fs.existsSync(file) && fs.statSync(file).isFile()) fs.unlinkSync(file); }
    catch (e) { console.error('[system] 清理附件文件失败', e); }
  }
}

/** 单批彻底删除：事务内清理所有关联行；文件 URL 交给调用方在事务提交后删除 */
function purgeChunk(ids: string[], urls: string[]): number {
  const inSql = ids.map(() => '?').join(',');
  return db.transaction(() => {
    const atts = db.prepare(`SELECT id, url FROM attachments WHERE task_id IN (${inSql})`).all(...ids) as { id: string; url: string }[];
    urls.push(...atts.map((a) => a.url));
    const attIds = atts.map((a) => a.id);
    if (attIds.length) {
      const attSql = attIds.map(() => '?').join(',');
      const versions = db.prepare(`SELECT url FROM attachment_versions WHERE attachment_id IN (${attSql})`).all(...attIds) as { url: string }[];
      urls.push(...versions.map((v) => v.url));
      db.prepare(`DELETE FROM attachment_versions WHERE attachment_id IN (${attSql})`).run(...attIds);
    }
    db.prepare(`DELETE FROM comments WHERE task_id IN (${inSql})`).run(...ids);
    db.prepare(`DELETE FROM attachments WHERE task_id IN (${inSql})`).run(...ids);
    db.prepare(`DELETE FROM activities WHERE task_id IN (${inSql})`).run(...ids);
    db.prepare(`DELETE FROM inbox WHERE task_id IN (${inSql})`).run(...ids);
    db.prepare(`DELETE FROM task_tags WHERE task_id IN (${inSql})`).run(...ids);
    db.prepare(`DELETE FROM note_links WHERE task_id IN (${inSql})`).run(...ids);
    db.prepare(`UPDATE task_recurrences SET task_id=NULL WHERE task_id IN (${inSql})`).run(...ids);
    // 依赖引用：其它任务 depends_on 里指向已彻底删除任务的 ID 一并抹掉
    for (const id of ids) {
      const refs = db.prepare('SELECT id, depends_on FROM tasks WHERE deleted_at IS NULL AND depends_on LIKE ?')
        .all(`%"${id}"%`) as { id: string; depends_on: string }[];
      for (const ref of refs) {
        const deps = safeJson<string[]>(ref.depends_on ?? '[]', []);
        if (Array.isArray(deps)) db.prepare('UPDATE tasks SET depends_on=? WHERE id=?')
          .run(JSON.stringify(deps.filter((d) => d !== id)), ref.id);
      }
    }
    return db.prepare(`DELETE FROM tasks WHERE id IN (${inSql}) AND deleted_at IS NOT NULL`).run(...ids).changes;
  })();
}

/** 分批彻底清理软删任务（供接口与 jobs.ts 的过期清理共用） */
export function purgeTaskRows(ids: string[]): number {
  let removed = 0;
  const urls: string[] = [];
  for (let i = 0; i < ids.length; i += 400) removed += purgeChunk(ids.slice(i, i + 400), urls);
  cleanupUploadFiles(urls); // 事务提交后再删文件，避免删了文件但事务回滚
  return removed;
}

/** 按 features.trashRetentionDays 清理过期回收站条目；0 表示不自动清理 */
export function purgeExpiredTrash(): number {
  const days = getConfig().features?.trashRetentionDays ?? 30;
  if (days <= 0) return 0;
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  const ids = (db.prepare('SELECT id FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at<=? LIMIT 1000')
    .all(cutoff) as { id: string }[]).map((r) => r.id);
  return purgeTaskRows(ids);
}

systemRoutes.get('/system/trash', (req, res) => {
  const vis = visibleProjectWhere(req.authUser!, 'p');
  const vt = visibleTaskWhere(req.authUser!, 't');
  const sql = `${TRASH_SELECT}${vis.sql}${vt.sql} ORDER BY t.deleted_at DESC, t.id`;
  const { rows, total, paging } = selectRows<Record<string, unknown>>(req, sql, [...vis.params, ...vt.params]);
  res.json(ok(listResult(rows.map(trashDto), total, paging)));
});

systemRoutes.post('/system/trash/:id/restore', (req, res) => {
  const vt = visibleTaskWhere(req.authUser!, 't');
  const row = db.prepare(`SELECT t.id, t.code, t.title, t.project_id FROM tasks t
    WHERE t.id=? AND t.deleted_at IS NOT NULL${vt.sql}`)
    .get(req.params.id, ...vt.params) as { id: string; code: string; title: string; project_id: string } | undefined;
  if (!row) return res.status(404).json(fail('回收站中不存在该任务', 404));
  if (!guardProjectTaskWrite(req, res, row.project_id)) return;
  db.transaction(() => {
    db.prepare('UPDATE tasks SET deleted_at=NULL, deleted_by=NULL, updated_at=?, version=version+1 WHERE id=? AND deleted_at IS NOT NULL')
      .run(now(), row.id);
    activity(row.id, row.project_id, currentActor(req), 'TASK_RESTORED', { code: row.code, title: row.title });
  })();
  res.json(ok({ id: row.id }));
});

systemRoutes.delete('/system/trash/:id', (req, res) => {
  const vt = visibleTaskWhere(req.authUser!, 't');
  const row = db.prepare(`SELECT t.id, t.code, t.title, t.project_id FROM tasks t
    WHERE t.id=? AND t.deleted_at IS NOT NULL${vt.sql}`)
    .get(req.params.id, ...vt.params) as { id: string; code: string; title: string; project_id: string } | undefined;
  if (!row) return res.status(404).json(fail('回收站中不存在该任务', 404));
  if (!guardProjectTaskWrite(req, res, row.project_id)) return;
  const removed = purgeTaskRows([row.id]);
  activity('', row.project_id, currentActor(req), 'TASK_PURGED', { code: row.code, title: row.title });
  res.json(ok({ id: row.id, removed }));
});

systemRoutes.delete('/system/trash', requireAdmin, (req, res) => {
  const visible = visibleProjectIds(req.authUser!);
  const inSql = visible.length ? visible.map(() => '?').join(',') : 'NULL';
  const ids = (db.prepare(`SELECT id FROM tasks WHERE deleted_at IS NOT NULL AND project_id IN (${inSql}) LIMIT 10000`)
    .all(...visible) as { id: string }[]).map((r) => r.id);
  const removed = purgeTaskRows(ids);
  activity('', '', currentActor(req), 'TRASH_EMPTIED', { removed });
  res.json(ok({ removed }));
});

// ---------- 任务数据导出 / 导入 ----------
const EXPORT_COLUMNS = [
  'code', 'title', 'description', 'status', 'assigneeId', 'dueDate', 'priority',
  'plannedStartAt', 'plannedEndAt', 'actualStartAt', 'completedAt',
  'tags', 'subtasks', 'projectId', 'createdAt', 'updatedAt',
] as const;

interface ExportRow {
  code: string; title: string; description: string | null; status: string;
  assigneeId: string | null; dueDate: string | null; priority: string | null;
  plannedStartAt: string | null; plannedEndAt: string | null;
  actualStartAt: string | null; completedAt: string | null;
  tags: string[]; subtasks: unknown[]; projectId: string;
  createdAt: string; updatedAt: string;
}

function visibleTaskRows(req: Request, res: Response): ExportRow[] | null {
  const projectId = (req.query.projectId as string | undefined) ?? undefined;
  const scope = projectId ? (guardProjectView(req, res, projectId) ? [projectId] : []) : visibleProjectIds(req.authUser!);
  if (projectId && !scope.length) return null;
  const inSql = scope.length ? scope.map(() => '?').join(',') : 'NULL';
  const vt = visibleTaskWhere(req.authUser!, 't');
  const rows = db.prepare(`SELECT t.* FROM tasks t WHERE t.deleted_at IS NULL AND t.project_id IN (${inSql})${vt.sql} ORDER BY t.project_id, t.code`)
    .all(...scope, ...vt.params) as Record<string, unknown>[];
  return rows.map((r) => ({
    code: r.code as string, title: r.title as string, description: (r.description as string) ?? null,
    status: r.status as string, assigneeId: (r.assignee_id as string) ?? null,
    dueDate: (r.due_date as string) ?? null, priority: (r.priority as string) ?? null,
    plannedStartAt: (r.planned_start_at as string) ?? null, plannedEndAt: (r.planned_end_at as string) ?? null,
    actualStartAt: (r.actual_start_at as string) ?? null, completedAt: (r.completed_at as string) ?? null,
    tags: safeJson<string[]>(r.tags, []), subtasks: safeJson<unknown[]>(r.subtasks, []),
    projectId: r.project_id as string, createdAt: r.created_at as string, updatedAt: r.updated_at as string,
  }));
}

/** 一律加引号并双写内部引号，正确处理逗号 / 引号 / 换行 */
function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return `"${text.replace(/"/g, '""')}"`;
}

systemRoutes.get('/system/export', (req, res) => {
  if (!dataTransferOn(res)) return;
  const format = String(req.query.format ?? 'json');
  if (!['csv', 'json'].includes(format)) return res.status(400).json(fail('format 仅支持 csv 或 json', 400));
  const rows = visibleTaskRows(req, res);
  if (!rows) return;
  if (format === 'json') return res.json(ok(rows));
  const lines = [EXPORT_COLUMNS.join(','), ...rows.map((r) => EXPORT_COLUMNS.map((c) => csvCell(r[c])).join(','))];
  res.status(200);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="tasks-${businessToday()}.csv"`);
  res.send(`\uFEFF${lines.join('\r\n')}\r\n`);
});

/** 支持引号包裹、双写引号、字段内逗号与换行的 CSV 解析 */
function parseCsv(text: string): Record<string, string>[] {
  const src = text.replace(/^\uFEFF/, '');
  const table: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) table.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) table.push(row);
  if (table.length < 2) return [];
  const headers = table[0].map((h) => h.trim().replace(/^\uFEFF/, ''));
  return table.slice(1).map((cells) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, i) => { if (h) obj[h] = cells[i] ?? ''; });
    return obj;
  });
}

const FIELD_ALIASES: Record<string, string> = {
  title: 'title', 标题: 'title', 任务标题: 'title',
  description: 'description', 描述: 'description', 任务描述: 'description',
  status: 'status', 状态: 'status', assigneeId: 'assigneeId', assigneeid: 'assigneeId',
  负责人: 'assigneeId', dueDate: 'dueDate', duedate: 'dueDate', 截止日期: 'dueDate',
  priority: 'priority', 优先级: 'priority', tags: 'tags', 标签: 'tags',
  subtasks: 'subtasks', 子任务: 'subtasks',
  plannedStartAt: 'plannedStartAt', plannedstartat: 'plannedStartAt', 计划开始时间: 'plannedStartAt',
  plannedEndAt: 'plannedEndAt', plannedendat: 'plannedEndAt', 预计完成时间: 'plannedEndAt',
  actualStartAt: 'actualStartAt', actualstartat: 'actualStartAt', 实际开始时间: 'actualStartAt',
  completedAt: 'completedAt', completedat: 'completedAt', 实际完成时间: 'completedAt',
};

/** 列别名归一 + 字符串字段转类型；id/code/时间戳等标识列一律忽略 */
function normalizeImportedRow(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const field = FIELD_ALIASES[key] ?? FIELD_ALIASES[key.toLowerCase()];
    if (!field) continue;
    let v = value;
    if (typeof v === 'string') {
      const s = v.trim();
      if (field === 'tags') v = s ? s.split(/[|,;]/).map((x) => x.trim()).filter(Boolean) : [];
      else if (field === 'subtasks') {
        try { v = s ? JSON.parse(s) : []; } catch { v = []; }
      } else v = s === '' ? null : s;
    }
    // 空的可选列直接忽略，交给默认值；避免 status 等字段收到 null 而被判为无效
    if (v !== null) out[field] = v;
  }
  return out;
}

systemRoutes.post('/system/import', (req, res) => {
  if (!dataTransferOn(res)) return;
  const { format, content, projectId } = (req.body ?? {}) as { format?: string; content?: unknown; projectId?: string };
  if (!['csv', 'json'].includes(String(format))) return res.status(400).json(fail('format 仅支持 csv 或 json', 400));
  const project = guardProjectTaskWrite(req, res, String(projectId ?? ''));
  if (!project) return;
  let rawRows: Record<string, unknown>[];
  if (format === 'json') {
    let parsed: unknown;
    try { parsed = typeof content === 'string' ? JSON.parse(content) : content; }
    catch { return res.status(400).json(fail('JSON 内容格式无效', 400)); }
    if (!Array.isArray(parsed)) return res.status(400).json(fail('JSON 导入内容应为数组', 400));
    rawRows = parsed.map((x) => (x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : {}));
  } else {
    if (typeof content !== 'string') return res.status(400).json(fail('CSV 内容应为文本', 400));
    rawRows = parseCsv(content);
  }
  if (!rawRows.length) return res.status(400).json(fail('导入内容为空', 400));
  if (rawRows.length > 500) return res.status(400).json(fail('单次最多导入 500 条任务', 400));

  const config = getConfig();
  const rows: ImportedTask[] = [];
  for (let i = 0; i < rawRows.length; i++) {
    const patch = normalizeImportedRow(rawRows[i]);
    const err = validateTaskFields(patch as TaskPatch, config);
    if (err) return res.status(400).json(fail(`第 ${i + 1} 条数据无效：${err}`));
    if (patch.dueDate && !validDate(patch.dueDate)) {
      return res.status(400).json(fail(`第 ${i + 1} 条截止日期格式应为 YYYY-MM-DD`));
    }
    const timeErr = validateTaskTimeFields(patch);
    if (timeErr) return res.status(400).json(fail(`第 ${i + 1} 条数据无效：${timeErr}`));
    rows.push({
      title: String(patch.title).trim(), description: (patch.description as string | null) ?? null,
      status: (patch.status as string | undefined) ?? 'TODO',
      assigneeId: (patch.assigneeId as string | null) ?? null,
      dueDate: (patch.dueDate as string | null) ?? null,
      priority: (patch.priority as string | null) ?? null,
      plannedStartAt: (patch.plannedStartAt as string | null) ?? null,
      plannedEndAt: (patch.plannedEndAt as string | null) ?? null,
      actualStartAt: (patch.actualStartAt as string | null) ?? null,
      completedAt: (patch.completedAt as string | null) ?? null,
      tags: Array.isArray(patch.tags) ? patch.tags.map(String) : [],
      subtasks: normalizeSubtasks(patch.subtasks),
    });
  }

  const actor = currentActor(req);
  const ts = now();
  const maxOrder = (db.prepare('SELECT MAX(sort_order) AS m FROM tasks WHERE project_id=? AND deleted_at IS NULL')
    .get(project.id) as { m: number | null }).m ?? 0;
  const codes: string[] = [];
  // 与现有建任务完全同源的编号自增（事务内 UPDATE ... RETURNING），避免编号撞车
  db.transaction(() => {
    const seqStmt = db.prepare('UPDATE projects SET next_seq=next_seq+1 WHERE id=? RETURNING next_seq');
    const insert = db.prepare(`INSERT INTO tasks (id,code,project_id,task_set_id,title,description,status,
      assignee_id,due_date,planned_start_at,planned_end_at,actual_start_at,completed_at,
      sort_order,priority,priority_source,tags,subtasks,depends_on,created_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (let i = 0; i < rows.length; i++) {
      const { next_seq } = seqStmt.get(project.id) as { next_seq: number };
      const code = `${project.code_prefix}-${next_seq}`;
      const id = `t-${uid()}`;
      const row = rows[i];
      insert.run(id, code, project.id, null, row.title, row.description, row.status, row.assigneeId,
        row.dueDate, row.plannedStartAt, row.plannedEndAt, row.actualStartAt, row.completedAt,
        maxOrder + i + 1, row.priority, 'manual', JSON.stringify(row.tags),
        JSON.stringify(row.subtasks), '[]', actor, ts, ts);
      activity(id, project.id, actor, 'TASK_CREATED', { code, title: row.title, imported: true });
      codes.push(code);
    }
    activity('', project.id, actor, 'TASK_IMPORTED', { format, count: codes.length, projectId: project.id });
  })();
  res.json(ok({ imported: codes.length, codes }));
});

interface ImportedTask {
  title: string; description: string | null; status: string; assigneeId: string | null;
  dueDate: string | null; priority: string | null;
  plannedStartAt: string | null; plannedEndAt: string | null;
  actualStartAt: string | null; completedAt: string | null;
  tags: string[]; subtasks: unknown[];
}

// ---------- 备份 / 恢复 ----------
/** 备份名称白名单：日历日期 + 可选时分秒，杜绝路径穿越与任意文件读取 */
const BACKUP_NAME_RE = /^\d{4}-\d{2}-\d{2}(?:-\d{6})?\.db$/;

function integrityOf(file: string): string {
  const check = new Database(file, { readonly: true });
  try { return String(check.pragma('integrity_check', { simple: true })); }
  finally { check.close(); }
}

systemRoutes.get('/system/backups', (_req, res) => {
  res.json(ok(listBackups()));
});

systemRoutes.post('/system/backups', requireAdmin, asyncRoute(async (req, res) => {
  const info: BackupInfo = await createBackup();
  activity('', '', currentActor(req), 'BACKUP_CREATED', {
    name: info.name, size: info.size, includesAttachments: info.includesAttachments,
  });
  res.json(ok(info));
}));

/**
 * 安全恢复：不触碰正在运行的 db 连接。
 * 校验备份完整性 → 先做当前库+附件的安全副本 → 把待恢复文件落盘到 data/restore-pending
 * → 对落盘副本再次 integrity_check → 明确返回「需重启后生效」。
 */
systemRoutes.post('/system/backups/:name/restore', requireAdmin, asyncRoute(async (req, res) => {
  const name = req.params.name;
  if (!BACKUP_NAME_RE.test(name) || path.basename(name) !== name) {
    return res.status(400).json(fail('备份名称无效', 400));
  }
  const file = path.resolve(BACKUP_DIR, name);
  if (!file.startsWith(BACKUP_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return res.status(404).json(fail('备份不存在', 404));
  }
  if (integrityOf(file) !== 'ok') return res.status(400).json(fail('备份完整性校验失败，已取消恢复', 400));

  // 先落盘待恢复副本，再生成安全副本：避免轮转把较旧的源备份删掉导致恢复失败
  const stem = name.slice(0, -3);
  const attachDir = path.join(BACKUP_DIR, `${stem}.attachments`);
  const tmpDir = path.join(DATA_DIR, `restore-pending.tmp-${uid()}`);
  fs.mkdirSync(path.join(tmpDir, 'attachments'), { recursive: true });
  try {
    fs.copyFileSync(file, path.join(tmpDir, 'todo.db'));
    if (fs.existsSync(attachDir) && fs.statSync(attachDir).isDirectory()) {
      for (const entry of fs.readdirSync(attachDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name === 'manifest.json') continue;
        fs.copyFileSync(path.join(attachDir, entry.name), path.join(tmpDir, 'attachments', path.basename(entry.name)));
      }
    }
    if (integrityOf(path.join(tmpDir, 'todo.db')) !== 'ok') throw new Error('待恢复副本完整性校验失败');
    const safety = await createBackup(); // 恢复前先留一份当前数据的安全副本（含附件）
    const manifest = {
      from: name, requestedAt: now(), requestedBy: currentActor(req),
      safetyBackup: safety.name, restartRequired: true,
      targetDb: path.join(DATA_DIR, 'todo.db'), targetAttachments: UPLOAD_DIR,
      attachmentsDir: path.join(tmpDir, 'attachments'),
    };
    fs.writeFileSync(path.join(tmpDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    fs.rmSync(RESTORE_STAGING, { recursive: true, force: true });
    fs.renameSync(tmpDir, RESTORE_STAGING);
    activity('', '', currentActor(req), 'BACKUP_RESTORE_STAGED', { from: name, safetyBackup: safety.name });
    res.json(ok({
      restartRequired: true, from: name, safetyBackup: safety.name,
      stagedPath: RESTORE_STAGING, message: '备份已通过完整性校验并落盘到安全位置，需重启后生效（当前库保持不变）',
    }));
  } catch (e) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw e;
  }
}));

// ---------- 通知偏好 ----------
systemRoutes.get('/system/notification-preferences', (req, res) => {
  res.json(ok(notificationPreferences(currentActor(req))));
});

systemRoutes.patch('/system/notification-preferences', (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const current = notificationPreferences(currentActor(req));
  const next: NotificationPreferences = {
    channels: { ...current.channels }, mutedTypes: [...current.mutedTypes],
    quietHours: current.quietHours ? { ...current.quietHours } : null,
  };
  if ('channels' in body) {
    const c = body.channels;
    if (!c || typeof c !== 'object' || Array.isArray(c)) return res.status(400).json(fail('channels 格式无效', 400));
    for (const key of ['inbox', 'wecom'] as const) {
      if (!(key in c)) continue;
      const value = (c as Record<string, unknown>)[key];
      if (typeof value !== 'boolean') return res.status(400).json(fail('channels.inbox / channels.wecom 必须为布尔值', 400));
      next.channels[key] = value;
    }
  }
  if ('mutedTypes' in body) {
    const m = body.mutedTypes;
    if (!Array.isArray(m) || m.length > 100
      || m.some((t) => typeof t !== 'string' || !String(t).trim() || String(t).length > 64)) {
      return res.status(400).json(fail('mutedTypes 应为不超过 100 项的字符串数组', 400));
    }
    next.mutedTypes = [...new Set(m.map((t) => String(t).trim()))];
  }
  if ('quietHours' in body) {
    const q = body.quietHours;
    if (q === null || q === undefined || q === '') next.quietHours = null;
    else {
      if (typeof q !== 'object' || Array.isArray(q)) return res.status(400).json(fail('quietHours 格式无效', 400));
      const { start, end } = q as Record<string, unknown>;
      if (!validClock(start) || !validClock(end)) return res.status(400).json(fail('免打扰时段应为 HH:mm', 400));
      next.quietHours = { start, end };
    }
  }
  db.prepare(`INSERT INTO user_notification_preferences (user_id,channels,muted_types,quiet_hours,updated_at)
    VALUES (?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET channels=excluded.channels,
      muted_types=excluded.muted_types, quiet_hours=excluded.quiet_hours, updated_at=excluded.updated_at`)
    .run(currentActor(req), JSON.stringify(next.channels), JSON.stringify(next.mutedTypes),
      next.quietHours ? JSON.stringify(next.quietHours) : null, now());
  res.json(ok(next));
});

// ---------- 可观测性 ----------
systemRoutes.get('/system/observability', requireAdmin, (_req, res) => {
  flushAccessLogs();
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const trashed = (db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE deleted_at IS NOT NULL').get() as { n: number }).n;
  const migrationVersion = (db.prepare('SELECT MAX(version) AS v FROM migrations').get() as { v: number | null }).v ?? 0;
  res.json(ok({
    recentAccessLogs: recentAccessLogs(100),
    slowRequests: recentAccessLogs(100, true),
    live: liveStats(),
    counts: {
      tasks: count('tasks'), trashed, projects: count('projects'), users: count('users'),
      inbox: count('inbox'), activities: count('activities'), accessLogs: count('access_logs'),
      recurrences: count('task_recurrences'), attachments: count('attachments'),
    },
    migrationVersion, today: businessToday(), features: getConfig().features,
  }));
});
