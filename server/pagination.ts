import type { Request } from 'express';
import { db } from './db.js';
import { getConfig } from './config.js';
import type { Paged } from '@shared/types';

/** 未显式传分页参数时的服务端硬上限，避免一次性下发全量数据 */
export const HARD_LIMIT = 1000;
/** 单页允许的最大条数 */
export const MAX_LIMIT = 500;
export const DEFAULT_PAGE_SIZE = 100;

export type Paging = { limit: number; offset: number; enabled: boolean };

/** 把任意输入收敛到 [1,max] 的整数；非法值回退 fallback */
export function clampLimit(raw: unknown, max: number, fallback: number): number {
  const cap = Math.max(1, Math.floor(max));
  const safe = Math.min(Math.max(1, Math.floor(fallback)), cap);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return safe;
  return Math.min(Math.floor(n), cap);
}

/**
 * 解析列表分页参数。未传 limit/offset 时 enabled=false，调用方须保持原有数组响应。
 * 默认页大小取系统配置 features.pageSize，非法参数一律回退默认值。
 */
export function parsePaging(req: Request, defaultLimit = getConfig().features?.pageSize ?? DEFAULT_PAGE_SIZE): Paging {
  const { limit, offset } = req.query as Record<string, unknown>;
  const n = Number(offset);
  return {
    limit: clampLimit(limit, MAX_LIMIT, defaultLimit),
    offset: Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), 1_000_000) : 0,
    enabled: limit !== undefined || offset !== undefined,
  };
}

export function paged<T>(items: T[], total: number, limit: number, offset: number): Paged<T> {
  return { items, total, limit, offset, hasMore: offset + items.length < total };
}

/** 单条脏 JSON 不应让整个列表接口 500 */
export function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    const v = JSON.parse(raw) as T;
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

/** 生成 LIMIT/OFFSET 子句；未传分页参数时只加服务端硬上限，保持数组响应不变 */
export function limitSql(paging: Paging, hardLimit = HARD_LIMIT): { sql: string; params: number[] } {
  return paging.enabled
    ? { sql: ' LIMIT ? OFFSET ?', params: [paging.limit, paging.offset] }
    : { sql: ` LIMIT ${Math.min(Math.max(1, Math.floor(hardLimit)), HARD_LIMIT)}`, params: [] };
}

/** 用同一条 SELECT（不含 LIMIT）统计总量，避免为分页另写一套条件而漂移 */
export function countRows(sql: string, params: unknown[]): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM (${sql})`).get(...params) as { n: number } | undefined;
  return row?.n ?? 0;
}

/** 执行列表 SELECT：rows 已按分页限量，total 仅在启用分页时额外统计 */
export function selectRows<T>(
  req: Request, sql: string, params: unknown[], hardLimit = HARD_LIMIT,
): { rows: T[]; total: number; paging: Paging } {
  const paging = parsePaging(req);
  const lim = limitSql(paging, hardLimit);
  const rows = db.prepare(`${sql}${lim.sql}`).all(...params, ...lim.params) as T[];
  return { rows, total: paging.enabled ? countRows(sql, params) : rows.length, paging };
}

/** 分页契约：无参数返回数组，传了 limit/offset 返回 Paged<T> */
export function listResult<T>(rows: T[], total: number, paging: Paging): T[] | Paged<T> {
  return paging.enabled ? paged(rows, total, paging.limit, paging.offset) : rows;
}

// ---------- Keyset 游标分页（千万级深翻页，避免 OFFSET 线性扫描） ----------
export interface TaskCursor { id: string; due: string | null }
export interface CursorPaged<T> { items: T[]; nextCursor: string | null; limit: number; hasMore: boolean }

export function encodeTaskCursor(cursor: TaskCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}
export function decodeTaskCursor(raw: unknown): TaskCursor | null {
  if (typeof raw !== 'string' || !raw || raw.length > 256) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<TaskCursor>;
    if (typeof v.id !== 'string' || v.id.length > 128) return null;
    if (v.due !== null && typeof v.due !== 'string') return null;
    return { id: v.id, due: v.due ?? null };
  } catch { return null; }
}

/** 按 (due_date IS NULL, due_date, id) 排序的 keyset 条件；与 ORDER BY 严格一致
 *  due === '' 为前端合成的全量起始哨兵，不追加任何过滤条件 */
export function taskCursorCondition(cursor: TaskCursor, alias = 't'): { sql: string; params: string[] } {
  if (cursor.due === '') return { sql: '', params: [] };
  if (cursor.due === null) {
    return { sql: ` AND ${alias}.due_date IS NULL AND ${alias}.id > ?`, params: [cursor.id] };
  }
  return {
    sql: ` AND ${alias}.due_date IS NOT NULL AND (${alias}.due_date > ? OR (${alias}.due_date = ? AND ${alias}.id > ?))`,
    params: [cursor.due, cursor.due, cursor.id],
  };
}

/** 多取一条判定 hasMore，并生成下一页游标；不传 rows 时 nextCursor=null */
export function cursorResult<T extends { id: string; dueDate?: string | null; due_date?: string | null }>(
  rows: T[], limit: number,
): CursorPaged<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  const due = last ? (last.dueDate ?? last.due_date ?? null) : null;
  return { items, nextCursor: hasMore && last ? encodeTaskCursor({ id: last.id, due }) : null, limit, hasMore };
}
