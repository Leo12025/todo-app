import { useState } from 'react';
import { CHINA_OFFSET_MS, chinaDateTimeLabel } from '@shared/timezone';
import { actualDurationMinutes, formatDurationMinutes, plannedDurationMinutes } from '@shared/taskTime';

/** UTC ISO ↔ 业务时区 datetime-local 输入值（HH:mm 精度） */
export function isoToLocalInput(iso?: string | null): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms + CHINA_OFFSET_MS).toISOString().slice(0, 16) : '';
}

export function localInputToIso(value: string): string | null {
  if (!value) return null;
  const ms = Date.parse(`${value}:00+08:00`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** 表单内的「排期与计时」折叠区：计划开始与预计完成，选填 */
export function PlannedTimeFields({ start, end, onChange, disabled = false }: {
  start?: string | null; end?: string | null;
  onChange: (next: { plannedStartAt: string | null; plannedEndAt: string | null }) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(() => !!(start || end));
  const setStart = (v: string) => onChange({ plannedStartAt: localInputToIso(v), plannedEndAt: end ?? null });
  const setEnd = (v: string) => onChange({ plannedStartAt: start ?? null, plannedEndAt: localInputToIso(v) });
  const estimate = plannedDurationMinutes(start, end);
  return <details className="time-fields" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary>排期与计时（选填）{estimate !== null ? ` · 预计 ${formatDurationMinutes(estimate)}` : ''}</summary>
    <div className="time-fields-grid">
      <label className="field"><span>计划开始时间</span>
        <input type="datetime-local" disabled={disabled} value={isoToLocalInput(start)}
          onChange={(e) => setStart(e.target.value)} /></label>
      <label className="field"><span>预计完成时间</span>
        <input type="datetime-local" disabled={disabled} value={isoToLocalInput(end)}
          onChange={(e) => setEnd(e.target.value)} /></label>
    </div>
    <small className="hint">按业务时区填写；截止日期仍为唯一逾期判定依据，实际开始与耗时随状态流转自动记录。</small>
  </details>;
}

/** 任务详情里的实际执行时间与派生耗时 */
export function ActualTimeSummary({ actualStartAt, completedAt }: {
  actualStartAt?: string | null; completedAt?: string | null;
}) {
  const minutes = actualDurationMinutes(actualStartAt, completedAt);
  return <div className="prop-row"><span className="prop-label">实际耗时</span><span>
    {actualStartAt && completedAt
      ? `${chinaDateTimeLabel(actualStartAt)} → ${chinaDateTimeLabel(completedAt)} · ${formatDurationMinutes(minutes) ?? '—'}`
      : actualStartAt
        ? `${chinaDateTimeLabel(actualStartAt)} 开始 · 未完成`
        : '—'}
  </span></div>;
}
