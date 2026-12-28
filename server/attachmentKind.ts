import { attachmentKindOfExt, type AttachmentKind } from '@shared/attachments';

/** 仅按文件头/容器结构识别类型，绝不信任客户端 MIME 或扩展名；拒绝 HTML/SVG 等可同源执行的内容 */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const OLE2_EXTS = new Set(['.doc', '.xls', '.xlsb', '.ppt']);
const TEXT_EXTS = new Set(['.txt', '.md', '.csv', '.json']);
const OOXML_MARKERS: Record<string, string> = {
  '.docx': 'word/',
  '.xlsx': 'xl/',
  '.pptx': 'ppt/',
};
const ODF_MARKERS: Record<string, string> = {
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
};

const kindOf = (ext: string): AttachmentKind | null => attachmentKindOfExt(ext) ?? null;

/** busboy/multer 按 latin1 解析 multipart 文件名，中文文件名需还原为 UTF-8 */
export function decodeUploadFilename(raw: string): string {
  const decoded = Buffer.from(raw, 'latin1').toString('utf8');
  return !decoded.includes('\uFFFD') && /[^\x00-\x7F]/.test(decoded) ? decoded : raw;
}

function isZip(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b
    && ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06));
}

function isPlainText(buf: Buffer): boolean {
  if (buf.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { return false; }
  const head = buf.subarray(0, 64).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  // 拒绝 HTML/SVG/XML 等可能被浏览器解释执行的文本，即使伪装成 .txt/.md
  return !/^(<!doctype|<html|<svg|<\?xml)/.test(head);
}

export function detectAttachmentKind(buf: Buffer, ext: string): AttachmentKind | null {
  if (!buf.length) return null;
  const lower = ext.toLowerCase();
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) return kindOf('.png');
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return kindOf('.jpg');
  if (buf.length >= 6 && ['GIF87a', 'GIF89a'].includes(buf.subarray(0, 6).toString('ascii'))) return kindOf('.gif');
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return kindOf('.webp');
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return kindOf('.pdf');
  if (buf.subarray(0, 5).toString('latin1') === '{\\rtf') return kindOf('.rtf');
  if (buf.length >= 8 && buf.subarray(0, 8).equals(OLE2_MAGIC) && OLE2_EXTS.has(lower)) return kindOf(lower);
  if (isZip(buf)) {
    if (OOXML_MARKERS[lower] && buf.includes('[Content_Types].xml') && buf.includes(OOXML_MARKERS[lower])) return kindOf(lower);
    if (ODF_MARKERS[lower] && buf.includes('mimetype') && buf.includes(ODF_MARKERS[lower])) return kindOf(lower);
  }
  if (TEXT_EXTS.has(lower) && isPlainText(buf)) return kindOf(lower);
  return null;
}
