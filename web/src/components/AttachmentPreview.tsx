import { useEffect, useId, useRef, useState } from 'react';
import { useFocusTrap } from './a11y';
import type { Attachment } from '@shared/types';
import {
  attachmentIconOf, attachmentKindOfExt, attachmentExtOf, formatFileSize,
  isInlineImageUrl, isTextAttachmentUrl,
} from '@shared/attachments';
import { formatChinaTime } from '@shared/timezone';

const THUMB_CACHE = new Map<string, string>();
const TEXT_PREVIEW_LIMIT = 200 * 1024;

/** 列表缩略图：客户端生成小图缓存，避免详情抽屉直接渲染 20MB 原图 */
export function AttachmentThumb({ attachment }: { attachment: Attachment }) {
  const [thumb, setThumb] = useState<string | null>(() => THUMB_CACHE.get(attachment.url) ?? null);
  useEffect(() => {
    const cached = THUMB_CACHE.get(attachment.url);
    if (cached) { setThumb(cached); return; }
    if (!isInlineImageUrl(attachment.url)) return;
    let alive = true;
    const img = new Image();
    img.onload = () => {
      const w = 184; const h = 132;
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const scale = Math.min(w / img.naturalWidth, h / img.naturalHeight);
      const dw = img.naturalWidth * scale;
      const dh = img.naturalHeight * scale;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
      THUMB_CACHE.set(attachment.url, dataUrl);
      if (alive) setThumb(dataUrl);
    };
    img.src = attachment.url;
    return () => { alive = false; };
  }, [attachment.url]);
  return thumb
    ? <img src={thumb} alt={attachment.fileName} />
    : <span className="file-icon">{attachmentIconOf(attachment.fileName)}</span>;
}

export default function AttachmentPreview({ attachment, canWrite, onClose, onAnnotate, onDelete }: {
  attachment: Attachment; canWrite: boolean;
  onClose: () => void; onAnnotate: () => void; onDelete: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true, onClose);
  const isImage = isInlineImageUrl(attachment.url);
  const isText = isTextAttachmentUrl(attachment.url);
  const [text, setText] = useState<string | null>(null);
  const [textError, setTextError] = useState('');
  const kind = attachmentKindOfExt(attachmentExtOf(attachment.url))?.label ?? '附件';

  useEffect(() => {
    if (!isText) return;
    let alive = true;
    fetch(attachment.url, { credentials: 'same-origin' })
      .then(async (r) => {
        if (!r.ok) throw new Error(`读取失败 (${r.status})`);
        const raw = await r.text();
        if (!alive) return;
        setText(raw.length > TEXT_PREVIEW_LIMIT ? `${raw.slice(0, TEXT_PREVIEW_LIMIT)}\n…（内容较长，请下载查看完整文件）` : raw);
      })
      .catch((e) => { if (alive) setTextError(e instanceof Error ? e.message : '预览失败'); });
    return () => { alive = false; };
  }, [attachment.url, isText]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="modal attachment-preview" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3 id={titleId}>{attachment.fileName}</h3>
          <button onClick={onClose} aria-label="关闭">✕</button>
        </div>
        <div className="preview-meta">
          <span className="badge">{kind}</span>
          <span>{formatFileSize(attachment.size)}</span>
          <span>上传于 {formatChinaTime(attachment.createdAt)}</span>
        </div>
        <div className="preview-body">
          {isImage && <img src={attachment.url} alt={attachment.fileName} />}
          {isText && (textError ? <div className="empty">{textError}</div> : text === null ? <div className="empty">正在读取…</div> : <pre className="preview-text">{text}</pre>)}
          {!isImage && !isText && (
            <div className="preview-file">
              <span className="preview-file-icon">{attachmentIconOf(attachment.fileName)}</span>
              <strong>{attachment.fileName}</strong>
              <small>该格式需在本地办公软件中打开，请下载后查看</small>
            </div>
          )}
        </div>
        <div className="modal-foot">
          {canWrite && isImage && <button onClick={onAnnotate}>✎ 标注</button>}
          {canWrite && <button className="danger" onClick={onDelete}>删除</button>}
          <a className="primary" href={attachment.url} download={attachment.fileName}>下载</a>
          <button onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}
