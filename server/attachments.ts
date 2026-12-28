import fs from 'node:fs';
import path from 'node:path';
import { db, UPLOAD_DIR } from './db.js';

/** 文件写入与数据库提交之间可能异常中断，回收时给新文件留一小时宽限期 */
const ORPHAN_GRACE_MS = 60 * 60 * 1000;

/** 清理不被 attachments / attachment_versions 引用的孤立文件，返回删除数量 */
export function cleanupOrphanUploads(nowMs = Date.now()): number {
  const referenced = new Set<string>();
  for (const r of db.prepare('SELECT url FROM attachments').all() as { url: string }[]) {
    referenced.add(path.basename(r.url));
  }
  for (const r of db.prepare('SELECT url FROM attachment_versions').all() as { url: string }[]) {
    referenced.add(path.basename(r.url));
  }
  let removed = 0;
  for (const entry of fs.readdirSync(UPLOAD_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || referenced.has(entry.name)) continue;
    const file = path.join(UPLOAD_DIR, entry.name);
    try {
      if (nowMs - fs.statSync(file).mtimeMs < ORPHAN_GRACE_MS) continue;
      fs.unlinkSync(file);
      removed++;
    } catch { /* 单文件失败不影响其他文件回收 */ }
  }
  return removed;
}

/** 下载/内联响应头：保留原始文件名（含中文），同时提供 ASCII 回退 */
export function contentDispositionOf(originalName: string, inline: boolean): string {
  const ascii = originalName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\\r\n]/g, '_') || 'attachment';
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(originalName)}`;
}
