import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { StatusConfig, TaskStatus } from '@shared/types';

export const STATUS_LABEL: Record<string, string> = { TODO: '待开始', IN_PROGRESS: '进行中', DONE: '已完成' };

export const DEFAULT_STATUS_OPTIONS: StatusConfig[] = [
  { key: 'TODO', label: STATUS_LABEL.TODO, color: '#94A3B8', icon: 'circle' },
  { key: 'IN_PROGRESS', label: STATUS_LABEL.IN_PROGRESS, color: '#2563EB', icon: 'half' },
  { key: 'DONE', label: STATUS_LABEL.DONE, color: '#16A34A', icon: 'check' },
];

export function StatusDot({ status, color }: { status: TaskStatus; color?: string }) {
  return <span className={`status-dot ${status === 'IN_PROGRESS' ? 'half' : status === 'DONE' ? 'check' : ''}`}
    style={color ? { '--status-color': color } as React.CSSProperties : undefined} />;
}

export function statusLabel(status: TaskStatus, statuses?: StatusConfig[]) {
  return statuses?.find((s) => s.key === status)?.label ?? STATUS_LABEL[status] ?? String(status);
}

/** 状态切换二次确认：展示任务名、原状态与目标状态，取消则不变更 */
export function confirmStatusChange(from: TaskStatus, to: TaskStatus, title?: string, statuses?: StatusConfig[]): boolean {
  if (from === to) return false;
  const subject = title ? `「${title}」` : '该任务';
  return window.confirm(`确定将${subject}的状态从「${statusLabel(from, statuses)}」改为「${statusLabel(to, statuses)}」？`);
}

export function StatusSwitcher({ status, statuses, title, compact = false, disabled = false, className = '', onChange }: {
  status: TaskStatus;
  statuses?: StatusConfig[];
  title?: string;
  compact?: boolean;
  disabled?: boolean;
  className?: string;
  onChange: (next: TaskStatus) => void;
}) {
  const [open, setOpen] = useState(false);
  const [above, setAbove] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open || !wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    setAbove(window.innerHeight - rect.bottom < 160);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const options = statuses?.length ? statuses : DEFAULT_STATUS_OPTIONS;
  const current = options.find((s) => s.key === status);
  const pick = (next: StatusConfig) => {
    setOpen(false);
    const target = next.key as TaskStatus;
    if (target === status) return;
    if (confirmStatusChange(status, target, title, options)) onChange(target);
  };
  return (
    <div className={`popover-wrap status-switcher${compact ? ' compact' : ''}${className ? ` ${className}` : ''}`} ref={wrapRef}>
      <button type="button" className={compact ? 'status-dot-btn' : 'clickable status-switcher-btn'}
        disabled={disabled}
        title={compact ? `切换状态（当前：${statusLabel(status, options)}）` : '点击切换状态'}
        aria-label={compact ? `切换状态，当前为${statusLabel(status, options)}` : undefined}
        aria-haspopup="listbox" aria-expanded={open}
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}>
        <StatusDot status={status} color={current?.color} />
        {!compact && <>{statusLabel(status, options)} <span>▾</span></>}
      </button>
      {open && (
        <div className={`popover status-popover${above ? ' above' : ''}`} role="listbox" onClick={(e) => e.stopPropagation()}>
          <div className="status-popover-title">切换状态</div>
          {options.map((s) => (
            <div key={s.key} className="item" role="option" aria-selected={s.key === status}
              onClick={() => pick(s)}>
              <StatusDot status={s.key as TaskStatus} color={s.color} />{s.label}
              {s.key === status && <span className="check">✓</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
