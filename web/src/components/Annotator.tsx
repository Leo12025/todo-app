import { useEffect, useId, useRef, useState } from 'react';
import { divButton, useFocusTrap } from './a11y';
import type { Attachment } from '@shared/types';
import { formatChinaTime } from '@shared/timezone';
import { api } from '../api';

type Tool = 'pen' | 'rect' | 'arrow' | 'eraser';
type Version = { id: string; version: number; url: string; annotated: boolean; note?: string; size?: number; mimeType?: string; createdAt: string };

export default function Annotator({ attachment, onClose, onSaved }: {
  attachment: Attachment; onClose: () => void; onSaved: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [tool, setTool] = useState<Tool>('rect');
  const [color, setColor] = useState('#EF4444');
  const [width, setWidth] = useState(4);
  const [versions, setVersions] = useState<Version[]>([]);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true, onClose);
  const [viewUrl, setViewUrl] = useState(attachment.url);
  const drawing = useRef(false);
  const start = useRef({ x: 0, y: 0 });
  const snapshot = useRef<ImageData | null>(null);

  useEffect(() => {
    api.get<Version[]>(`/attachments/${attachment.id}/versions`).then((vs) => setVersions(vs)).catch(() => {});
  }, [attachment.id]);

  useEffect(() => {
    const img = imgRef.current;
    const canvas = canvasRef.current;
    if (!img || !canvas) return;
    const setup = () => {
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
    };
    if (img.complete) setup();
    else img.onload = setup;
  }, [viewUrl]);

  const pos = (e: React.PointerEvent) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const c = canvasRef.current!;
    return {
      x: (e.clientX - rect.left) * (c.width / rect.width),
      y: (e.clientY - rect.top) * (c.height / rect.height),
    };
  };

  const onDown = (e: React.PointerEvent) => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext('2d')!;
    drawing.current = true;
    snapshot.current = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const p = pos(e);
    start.current = p;
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    canvas.setPointerCapture(e.pointerId);
  };

  const onMove = (e: React.PointerEvent) => {
    if (!drawing.current) return;
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext('2d')!;
    const p = pos(e);
    if (tool === 'rect') {
      ctx.putImageData(snapshot.current!, 0, 0);
      ctx.strokeStyle = color; ctx.lineWidth = width;
      ctx.strokeRect(start.current.x, start.current.y, p.x - start.current.x, p.y - start.current.y);
    } else if (tool === 'arrow') {
      ctx.putImageData(snapshot.current!, 0, 0);
      drawArrow(ctx, start.current, p, color, width);
    } else if (tool === 'pen') {
      ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.lineTo(p.x, p.y); ctx.stroke();
    } else if (tool === 'eraser') {
      ctx.clearRect(p.x - width * 2, p.y - width * 2, width * 4, width * 4);
    }
  };

  const onUp = () => { drawing.current = false; };

  const undo = () => {
    const canvas = canvasRef.current;
    if (canvas && snapshot.current) canvas.getContext('2d')!.putImageData(snapshot.current, 0, 0);
  };

  const clear = () => {
    const canvas = canvasRef.current!;
    canvas.getContext('2d')!.clearRect(0, 0, canvas.width, canvas.height);
  };

  const save = async () => {
    const canvas = canvasRef.current!;
    const merged = document.createElement('canvas');
    merged.width = canvas.width; merged.height = canvas.height;
    const ctx = merged.getContext('2d')!;
    ctx.drawImage(imgRef.current!, 0, 0, merged.width, merged.height);
    ctx.drawImage(canvas, 0, 0);
    const dataUrl = merged.toDataURL('image/png');
    try {
      await api.post(`/attachments/${attachment.id}/annotate`, { dataUrl, note: '标注版本' });
      onSaved(); onClose();
    } catch (e) { alert(e instanceof Error ? e.message : '保存失败'); }
  };

  const restore = async (v: Version) => {
    await api.post(`/attachments/${attachment.id}/versions/${v.version}/restore`, {});
    setViewUrl(v.url); onSaved();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="modal annotator" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3 id={titleId}>图片标注 · {attachment.fileName}</h3><button onClick={onClose}>✕</button></div>
        <div className="annotator-body">
          <div className="canvas-wrap">
            <img ref={imgRef} src={viewUrl} alt="原图" crossOrigin="anonymous" style={{ display: 'none' }} />
            <canvas ref={canvasRef} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} />
          </div>
          <div className="annotator-side">
            <div className="tool-group"><strong>工具</strong>
              {(['rect', 'arrow', 'pen', 'eraser'] as Tool[]).map((t) => (
                <button key={t} className={tool === t ? 'on' : ''} onClick={() => setTool(t)}>
                  {t === 'rect' ? '▭ 画框' : t === 'arrow' ? '↗ 箭头' : t === 'pen' ? '✎ 画笔' : '⌫ 橡皮'}
                </button>
              ))}
            </div>
            <div className="tool-group"><strong>颜色</strong>
              <div className="colors">{['#EF4444', '#2563EB', '#22C55E', '#111827'].map((c) => <button key={c} style={{ background: c }} className={color === c ? 'on' : ''} onClick={() => setColor(c)} />)}</div>
            </div>
            <div className="tool-group"><strong>粗细</strong>
              <input type="range" min="2" max="16" value={width} onChange={(e) => setWidth(Number(e.target.value))} />
            </div>
            <div className="tool-group"><button onClick={undo}>↶ 撤销</button><button onClick={clear}>清空</button></div>
            <div className="tool-group versions"><strong>历史版本 ({versions.length})</strong>
              {versions.map((v) => <div key={v.id} className="version-row" {...divButton(() => restore(v), `恢复版本 v${v.version}`)}><span>v{v.version}{v.annotated ? ' · 标注' : ''}</span><small>{formatChinaTime(v.createdAt)}</small></div>)}
            </div>
          </div>
        </div>
        <div className="modal-foot"><button onClick={onClose}>取消</button><button className="primary" onClick={save}>保存为新版本</button></div>
      </div>
    </div>
  );
}

function drawArrow(ctx: CanvasRenderingContext2D, from: { x: number; y: number }, to: { x: number; y: number }, color: string, w: number) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const head = 12 + w;
  ctx.strokeStyle = color; ctx.lineWidth = w; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(from.x, from.y); ctx.lineTo(to.x, to.y); ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - head * Math.cos(angle - Math.PI / 6), to.y - head * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(to.x - head * Math.cos(angle + Math.PI / 6), to.y - head * Math.sin(angle + Math.PI / 6));
  ctx.closePath(); ctx.fillStyle = color; ctx.fill();
}
