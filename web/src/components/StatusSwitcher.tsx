import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useFocusTrap } from './a11y';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { StatusConfig, TaskStatus } from '@shared/types';

export const STATUS_LABEL: Record<string, string> = { TODO: '待开始', IN_PROGRESS: '进行中', DONE: '已完成' };

export const DEFAULT_STATUS_OPTIONS: StatusConfig[] = [
  { key: 'TODO', label: STATUS_LABEL.TODO, color: '#94A3B8', icon: 'circle' },
  { key: 'IN_PROGRESS', label: STATUS_LABEL.IN_PROGRESS, color: '#2563EB', icon: 'half' },
  { key: 'DONE', label: STATUS_LABEL.DONE, color: '#16A34A', icon: 'check' },
];

function resolveStatuses(statuses?: StatusConfig[]): StatusConfig[] {
  return statuses?.length ? statuses : DEFAULT_STATUS_OPTIONS;
}

export function StatusDot({ status, color }: { status: TaskStatus; color?: string }) {
  return <span className={`status-dot ${status === 'IN_PROGRESS' ? 'half' : status === 'DONE' ? 'check' : ''}`}
    style={color ? { '--status-color': color } as React.CSSProperties : undefined} />;
}

export function statusLabel(status: TaskStatus, statuses?: StatusConfig[]) {
  return statuses?.find((s) => s.key === status)?.label ?? STATUS_LABEL[status] ?? String(status);
}

/** 按配置顺序判断流转方向：顺向（待开始→进行中→已完成）免确认，回退/重开需二次确认 */
export function needsStatusConfirm(from: TaskStatus, to: TaskStatus, statuses?: StatusConfig[]): boolean {
  if (from === to) return false;
  const options = resolveStatuses(statuses);
  const fromIndex = options.findIndex((s) => s.key === from);
  const toIndex = options.findIndex((s) => s.key === to);
  if (fromIndex < 0 || toIndex < 0) return true;
  return toIndex < fromIndex;
}

/** 一键推进动作：最后一步指向起始状态（重开，需二次确认） */
export function nextStatusAction(status: TaskStatus, statuses?: StatusConfig[]):
  { target: TaskStatus; label: string; needsConfirm: boolean } | null {
  const options = resolveStatuses(statuses);
  const index = options.findIndex((s) => s.key === status);
  if (index < 0 || options.length < 2) return null;
  if (index < options.length - 1) {
    const next = options[index + 1];
    return { target: next.key, label: next.key === 'DONE' ? '完成' : '开始', needsConfirm: false };
  }
  return { target: options[0].key, label: '重开', needsConfirm: true };
}

export function statusConfirmText(from: TaskStatus, to: TaskStatus, title?: string, statuses?: StatusConfig[]): string {
  const subject = title ? `「${title}」` : '该任务';
  return `确定将${subject}从「${statusLabel(from, statuses)}」改为「${statusLabel(to, statuses)}」？`;
}

/** 顺向流转直接通过；回退/重开才弹窗二次确认，取消则不变更 */
export function confirmStatusChange(from: TaskStatus, to: TaskStatus, title?: string, statuses?: StatusConfig[]): boolean {
  if (!needsStatusConfirm(from, to, statuses)) return from !== to;
  return window.confirm(statusConfirmText(from, to, title, statuses));
}

/** 统一的轻量确认内容：浮层、看板目标列、批量弹窗共用，Enter 确认 / Esc 取消 */
export function StatusConfirmPanel({ from, to, title, statuses, message, confirmLabel = '确认切换', onConfirm, onCancel }: {
  from?: TaskStatus; to?: TaskStatus; title?: string; statuses?: StatusConfig[];
  message?: string; confirmLabel?: string; onConfirm: () => void; onCancel: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter') { e.preventDefault(); onConfirm(); }
      else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onConfirm, onCancel]);
  return (
    <div className="status-confirm" onClick={(e) => e.stopPropagation()}>
      <div className="status-confirm-text">
        {message ?? (from && to ? statusConfirmText(from, to, title, statuses) : '')}
      </div>
      <div className="actions">
        <button type="button" onClick={onCancel}>取消</button>
        <button type="button" className="primary" onClick={onConfirm}>{confirmLabel}</button>
      </div>
    </div>
  );
}

/** 统一轻弹窗（批量等全屏场景） */
export function StatusConfirmDialog(props: Parameters<typeof StatusConfirmPanel>[0]) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(ref, true, props.onCancel);
  return (
    <div className="status-confirm-overlay" onClick={props.onCancel}>
      <div ref={ref} className="status-confirm-modal" role="dialog" aria-modal="true" aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}>
        <h3 id={titleId} className="visually-hidden">确认状态切换</h3>
        <StatusConfirmPanel {...props} />
      </div>
    </div>
  );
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
  const [confirmTarget, setConfirmTarget] = useState<TaskStatus | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const optionId = (i: number) => `${listId}-opt-${i}`;
  const options = resolveStatuses(statuses);
  const current = options.find((s) => s.key === status);
  const close = () => { setOpen(false); setConfirmTarget(null); triggerRef.current?.focus(); };
  const openList = (index?: number) => {
    const at = index ?? Math.max(0, options.findIndex((s) => s.key === status));
    setActiveIndex(at);
    setOpen(true);
  };
  useLayoutEffect(() => {
    if (!open || !wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    setAbove(window.innerHeight - rect.bottom < 160);
  }, [open]);
  useEffect(() => {
    if (open && !confirmTarget) listRef.current?.focus();
  }, [open, confirmTarget]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrapRef.current?.contains(e.target as Node)) close(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const pick = (next: StatusConfig) => {
    const target = next.key as TaskStatus;
    if (target === status) { close(); return; }
    if (needsStatusConfirm(status, target, options)) { setConfirmTarget(target); return; }
    close();
    onChange(target);
  };
  const onListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (confirmTarget) return;
    const last = options.length - 1;
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); setActiveIndex((i) => Math.min(last, i + 1)); break;
      case 'ArrowUp': e.preventDefault(); setActiveIndex((i) => Math.max(0, i - 1)); break;
      case 'Home': e.preventDefault(); setActiveIndex(0); break;
      case 'End': e.preventDefault(); setActiveIndex(last); break;
      case 'Enter':
      case ' ':
      case 'Spacebar': {
        e.preventDefault();
        const option = options[activeIndex];
        if (option) pick(option);
        break;
      }
      case 'Escape': e.preventDefault(); close(); break;
      default: break;
    }
  };
  return (
    <div className={`popover-wrap status-switcher${compact ? ' compact' : ''}${className ? ` ${className}` : ''}`} ref={wrapRef}>
      <button ref={triggerRef} type="button" className={compact ? 'status-dot-btn' : 'clickable status-switcher-btn'}
        disabled={disabled}
        title={compact ? `切换状态（当前：${statusLabel(status, options)}）` : '点击切换状态'}
        aria-label={compact ? `切换状态，当前为${statusLabel(status, options)}` : undefined}
        aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
        onClick={(e) => { e.stopPropagation(); if (open) close(); else openList(); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!open) openList(e.key === 'ArrowUp' ? options.length - 1 : 0); }
        }}>
        <StatusDot status={status} color={current?.color} />
        {!compact && <>{statusLabel(status, options)} <span>▾</span></>}
      </button>
      {open && (
        <div ref={listRef} id={listId} role="listbox" tabIndex={-1} aria-label="切换状态"
          aria-activedescendant={confirmTarget ? undefined : optionId(activeIndex)}
          className={`popover status-popover${above ? ' above' : ''}`}
          onClick={(e) => e.stopPropagation()} onKeyDown={onListKeyDown}>
          {confirmTarget ? (
            <StatusConfirmPanel from={status} to={confirmTarget} title={title} statuses={options}
              onConfirm={() => { const target = confirmTarget; close(); onChange(target); }}
              onCancel={() => setConfirmTarget(null)} />
          ) : (
            <>
              <div className="status-popover-title">切换状态</div>
              {options.map((s, i) => (
                <div key={s.key} id={optionId(i)} className={`item${i === activeIndex ? ' active' : ''}`}
                  role="option" aria-selected={s.key === status}
                  onMouseEnter={() => setActiveIndex(i)} onClick={() => pick(s)}>
                  <StatusDot status={s.key as TaskStatus} color={s.color} />{s.label}
                  {s.key === status && <span className="check">✓</span>}
                  {needsStatusConfirm(status, s.key as TaskStatus, options) && <span className="tag">需确认</span>}
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** 一键推进到下一状态（开始 / 完成）；回退重开时弹出就近确认 */
export function StatusQuickButton({ status, statuses, title, disabled = false, onChange }: {
  status: TaskStatus;
  statuses?: StatusConfig[];
  title?: string;
  disabled?: boolean;
  onChange: (next: TaskStatus) => void;
}) {
  const options = resolveStatuses(statuses);
  const action = nextStatusAction(status, options);
  const [confirming, setConfirming] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!confirming) return;
    const onDown = (e: MouseEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setConfirming(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [confirming]);
  if (!action) return null;
  return (
    <div className="popover-wrap status-quick" ref={wrapRef} onClick={(e) => e.stopPropagation()}>
      <button type="button" className="status-quick-btn" disabled={disabled}
        title={action.needsConfirm ? `重开「${title ?? ''}」，需二次确认` : `推进到「${statusLabel(action.target, options)}」`}
        onClick={() => { if (action.needsConfirm) setConfirming((v) => !v); else onChange(action.target); }}>
        {action.label}
      </button>
      {confirming && (
        <div className="popover status-popover" role="dialog">
          <StatusConfirmPanel from={status} to={action.target} title={title} statuses={options}
            onConfirm={() => { setConfirming(false); onChange(action.target); }}
            onCancel={() => setConfirming(false)} />
        </div>
      )}
    </div>
  );
}
