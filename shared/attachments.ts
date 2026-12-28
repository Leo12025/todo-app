/** 附件白名单与展示元数据：前后端共用，避免前端可选类型与服务端校验漂移 */

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ANNOTATION_BYTES = 8 * 1024 * 1024;

export type AttachmentKind = {
  ext: string;
  mime: string;
  label: string;
  /** 浏览器可安全内联展示（非下载）的类型 */
  inline?: boolean;
  /** 可在前端直接读取文本预览的类型 */
  text?: boolean;
};

export const ATTACHMENT_KINDS: AttachmentKind[] = [
  { ext: '.png', mime: 'image/png', label: '图片', inline: true },
  { ext: '.jpg', mime: 'image/jpeg', label: '图片', inline: true },
  { ext: '.jpeg', mime: 'image/jpeg', label: '图片', inline: true },
  { ext: '.gif', mime: 'image/gif', label: '图片', inline: true },
  { ext: '.webp', mime: 'image/webp', label: '图片', inline: true },
  { ext: '.pdf', mime: 'application/pdf', label: 'PDF' },
  { ext: '.doc', mime: 'application/msword', label: 'Word' },
  { ext: '.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', label: 'Word' },
  { ext: '.xls', mime: 'application/vnd.ms-excel', label: 'Excel' },
  { ext: '.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', label: 'Excel' },
  { ext: '.xlsb', mime: 'application/vnd.ms-excel.sheet.binary.macroEnabled.12', label: 'Excel' },
  { ext: '.ppt', mime: 'application/vnd.ms-powerpoint', label: 'PPT' },
  { ext: '.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', label: 'PPT' },
  { ext: '.odt', mime: 'application/vnd.oasis.opendocument.text', label: '文档' },
  { ext: '.ods', mime: 'application/vnd.oasis.opendocument.spreadsheet', label: '表格' },
  { ext: '.odp', mime: 'application/vnd.oasis.opendocument.presentation', label: '演示' },
  { ext: '.rtf', mime: 'application/rtf', label: '文档' },
  { ext: '.txt', mime: 'text/plain', label: '文本', text: true },
  { ext: '.md', mime: 'text/markdown', label: '文本', text: true },
  { ext: '.csv', mime: 'text/csv', label: '表格', text: true },
  { ext: '.json', mime: 'application/json', label: '数据', text: true },
];

export const ALLOWED_ATTACHMENT_EXTS = new Set(ATTACHMENT_KINDS.map((k) => k.ext));
export const ATTACHMENT_ACCEPT = ATTACHMENT_KINDS.map((k) => k.ext).join(',');
export const INLINE_IMAGE_EXTS = new Set(['.png', '.jpg', '.gif', '.webp']);

export function attachmentExtOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot >= 0 ? fileName.slice(dot).toLowerCase() : '';
}

export function attachmentKindOfExt(ext: string): AttachmentKind | undefined {
  return ATTACHMENT_KINDS.find((k) => k.ext === ext.toLowerCase());
}

export function isInlineImageUrl(url: string): boolean {
  return INLINE_IMAGE_EXTS.has(attachmentExtOf(url));
}

export function isTextAttachmentUrl(url: string): boolean {
  return Boolean(attachmentKindOfExt(attachmentExtOf(url))?.text);
}

export function attachmentIconOf(fileName: string): string {
  const ext = attachmentExtOf(fileName);
  if (INLINE_IMAGE_EXTS.has(ext) || ext === '.jpeg') return '🖼';
  if (ext === '.pdf') return '📕';
  if (['.doc', '.docx', '.odt', '.rtf'].includes(ext)) return '📝';
  if (['.xls', '.xlsx', '.xlsb', '.ods', '.csv'].includes(ext)) return '📊';
  if (['.ppt', '.pptx', '.odp'].includes(ext)) return '📽';
  if (['.txt', '.md', '.json'].includes(ext)) return '📄';
  return '📎';
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
