import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CalendarEvent, CalendarEventColor, CalendarEventLink, CalendarEventRef, CalendarLinkInput, CalendarLinkKind, EventResponse, User } from '@shared/types';
import { addCalendarDays, weekdayIndex } from '@shared/datePhrase';
import { chinaMinuteOfDay } from '@shared/timezone';
import { api } from '../api';
import { useFocusTrap } from './a11y';

// ---------- 时间轴常量与纯函数 ----------
const START_HOUR = 7;
const END_HOUR = 22;
const HOUR_HEIGHT = 56;
const START_MINUTE = START_HOUR * 60;
const END_MINUTE = END_HOUR * 60;
const WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日'];
const COLOR_OPTIONS: { key: CalendarEventColor; label: string }[] = [
  { key: 'blue', label: '蓝' }, { key: 'purple', label: '紫' }, { key: 'amber', label: '橙' },
  { key: 'green', label: '绿' }, { key: 'pink', label: '粉' }, { key: 'teal', label: '青' },
];
const RESPONSE_LABEL: Record<EventResponse, string> = {
  pending: '待答复', accepted: '已接受', tentative: '暂定', declined: '已拒绝',
};
const RESPONSE_MARK: Record<EventResponse, string> = { pending: '·', accepted: '✓', tentative: '?', declined: '×' };
export const LINK_KINDS: readonly CalendarLinkKind[] = ['task', 'note', 'conversation'];
const KIND_LABEL: Record<CalendarLinkKind, string> = { task: '任务', note: '笔记', conversation: '会话' };
const KIND_MARK: Record<CalendarLinkKind, string> = { task: '☑', note: '▤', conversation: '▣' };
const mondayOf = (date: string) => addCalendarDays(date, -weekdayIndex(date));
const pad = (n: number) => String(n).padStart(2, '0');

export function minuteLabel(minute: number): string {
  const m = Math.max(0, Math.min(1440, Math.round(minute)));
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}
function parseClock(value: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}
export function dateLabel(date: string): string {
  const [, m, d] = date.split('-');
  return `${Number(m)}月${Number(d)}日 星期${WEEK_LABELS[weekdayIndex(date)]}`;
}

export interface LaidOutEvent { event: CalendarEvent; col: number; cols: number }
/** 同一天的重叠日程分列并排：按开始时间扫描，列复用给不重叠的后续日程 */
export function layoutDayEvents(events: CalendarEvent[]): LaidOutEvent[] {
  const sorted = [...events].sort((a, b) => a.startMinute - b.startMinute
    || b.endMinute - a.endMinute || a.title.localeCompare(b.title));
  const out: LaidOutEvent[] = [];
  let columns: number[] = [];
  let cluster: { event: CalendarEvent; col: number }[] = [];
  let clusterEnd = -1;
  const flush = () => {
    const cols = Math.max(1, columns.length);
    for (const c of cluster) out.push({ event: c.event, col: c.col, cols });
    cluster = [];
  };
  for (const event of sorted) {
    if (cluster.length && event.startMinute >= clusterEnd) { flush(); columns = []; }
    let col = columns.findIndex((end) => end <= event.startMinute);
    if (col === -1) { col = columns.length; columns.push(event.endMinute); }
    else columns[col] = event.endMinute;
    cluster.push({ event, col });
    clusterEnd = Math.max(clusterEnd, event.endMinute);
  }
  flush();
  return out;
}

const svgProps = { viewBox: '0 0 24 24', width: 15, height: 15, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
const ICONS = {
  clock: <svg {...svgProps}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>,
  person: <svg {...svgProps}><circle cx="12" cy="8" r="3.5" /><path d="M5 20c1-4 4-6 7-6s6 2 7 6" /></svg>,
  pin: <svg {...svgProps}><path d="M12 21s7-6 7-11a7 7 0 1 0-14 0c0 5 7 11 7 11z" /><circle cx="12" cy="10" r="2.5" /></svg>,
  note: <svg {...svgProps}><path d="M6 4h12v16H6z" /><path d="M9 9h6M9 13h6" /></svg>,
  group: <svg {...svgProps}><circle cx="9" cy="9" r="3" /><path d="M3 19c.6-3 3-5 6-5s5.4 2 6 5" /><path d="M16 7a3 3 0 0 1 0 6M17 14c2.3.5 4 2.4 4 5" /></svg>,
};

// ---------- 点击色块弹出的邀请卡片 ----------
type CardState = { eventId: string; anchor: HTMLElement };

function EventCard({ event, anchor, busy, onClose, onResponse, onEdit, onDelete, onOpenLink, onManageLinks, onQuickAction }: {
  event: CalendarEvent; anchor: HTMLElement; busy: boolean;
  onClose: () => void; onResponse: (r: EventResponse) => void;
  onEdit: () => void; onDelete: () => void;
  onOpenLink: (link: CalendarEventLink) => void;
  onManageLinks: () => void;
  onQuickAction: (action: 'conversation' | 'note') => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; arrow: number; above: boolean } | null>(null);
  const [menu, setMenu] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const width = typeof window === 'undefined' ? 340 : Math.min(340, window.innerWidth - 24);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const rect = anchor.getBoundingClientRect();
    const height = node.getBoundingClientRect().height;
    const above = rect.bottom + 10 + height > window.innerHeight - 12 && rect.top - height - 10 > 12;
    const top = above ? rect.top - height - 10 : Math.min(rect.bottom + 10, Math.max(12, window.innerHeight - height - 12));
    const left = Math.max(12, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 12));
    const arrow = Math.max(18, Math.min(width - 18, rect.left + rect.width / 2 - left));
    setPos({ top, left, arrow, above });
  }, [anchor, width, event.myResponse, event.links.length, event.id]);

  useEffect(() => {
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || anchor.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    // 卡片内部列表滚动不应触发关闭；只有外部容器 / 页面滚动才收起卡片
    const dismiss = (e: Event) => {
      const target = e.target as Node | null;
      if (target && ref.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
    };
  }, [anchor, onClose]);

  const accepted = event.attendees.filter((a) => a.response === 'accepted').length;
  return (
    <div ref={ref} className={`ce-card${pos?.above ? ' above' : ''}`} role="dialog" aria-label={`日程详情 ${event.title}`}
      style={{ width, ...(pos ? { top: pos.top, left: pos.left, ['--ce-arrow' as string]: `${pos.arrow}px` } : { visibility: 'hidden', top: 0, left: 0 }) }}>
      <div className="ce-card-head">
        <div className="ce-card-title">
          <h3 title={event.title}>{event.title}</h3>
          <span className={`ce-badge rsp-${event.myResponse}`}>{RESPONSE_LABEL[event.myResponse]}</span>
        </div>
        <div className="ce-card-tools">
          {event.canManage && <button type="button" className="ce-tool" aria-label="更多操作" title="更多操作"
            onClick={() => { setMenu((v) => !v); setConfirmDelete(false); }}>···</button>}
          <button type="button" className="ce-tool" aria-label="关闭卡片" onClick={onClose}>×</button>
        </div>
      </div>
      {menu && <div className="ce-menu">
        <button type="button" onClick={() => { setMenu(false); onEdit(); }}>编辑日程</button>
        <button type="button" onClick={() => { setMenu(false); onManageLinks(); }}>管理关联</button>
        {confirmDelete
          ? <button type="button" className="danger" onClick={onDelete}>确认删除？</button>
          : <button type="button" className="danger" onClick={() => setConfirmDelete(true)}>删除日程</button>}
      </div>}
      <div className="ce-rows">
        <div className="ce-row">{ICONS.clock}<span>{dateLabel(event.date)}　{minuteLabel(event.startMinute)} – {minuteLabel(event.endMinute)}</span></div>
        <div className="ce-row">{ICONS.person}<span>组织者 <i className="ce-avatar">{event.organizerName.slice(0, 1)}</i> {event.organizerName}</span></div>
        <div className="ce-row">{ICONS.pin}<span>地点 <b>{event.location || '待定'}</b></span></div>
        {event.description && <div className="ce-row note">{ICONS.note}<span>{event.description}</span></div>}
        <div className="ce-row">{ICONS.group}<span>参与人 {accepted}/{event.attendees.length} 已接受</span></div>
        <div className="ce-attendees">
          {event.attendees.map((a) => <span key={a.userId} className={`ce-attendee rsp-${a.response}`} title={`${a.name} · ${RESPONSE_LABEL[a.response]}`}>
            <i>{a.name.slice(0, 1)}</i>{a.name}<em>{RESPONSE_MARK[a.response]}</em>
          </span>)}
        </div>
      </div>
      <div className="ce-links">
        <div className="ce-links-head">
          <strong>关联 {event.links.length}</strong>
          {event.canManage && <button type="button" className="link-btn" onClick={onManageLinks}>管理</button>}
        </div>
        <div className="ce-links-list">
          {event.links.length ? event.links.map((l) => (
            <button key={`${l.kind}:${l.refId}`} type="button" className={`ce-link st-${l.status}`}
              disabled={l.status !== 'ok'} title={`${KIND_LABEL[l.kind]} · ${l.subtitle}`}
              onClick={() => onOpenLink(l)}>
              <span className={`ce-link-kind k-${l.kind}`}>{KIND_MARK[l.kind]}</span>
              <span className="ce-link-title">{l.title}</span>
              <small>{l.status === 'ok' ? KIND_LABEL[l.kind] : l.subtitle}</small>
            </button>
          )) : <span className="muted">暂无关联</span>}
        </div>
        {event.canManage && <div className="ce-links-quick">
          <button type="button" disabled={busy} onClick={() => onQuickAction('conversation')}>＋ 建讨论群</button>
          <button type="button" disabled={busy} onClick={() => onQuickAction('note')}>＋ 会议纪要</button>
        </div>}
      </div>
      <div className="ce-actions">
        <button type="button" disabled={busy} className={`ce-rsp accept${event.myResponse === 'accepted' ? ' on' : ''}`}
          onClick={() => onResponse('accepted')}>✓ 接受</button>
        <button type="button" disabled={busy} className={`ce-rsp tentative${event.myResponse === 'tentative' ? ' on' : ''}`}
          onClick={() => onResponse('tentative')}>? 暂定</button>
        <button type="button" disabled={busy} className={`ce-rsp decline${event.myResponse === 'declined' ? ' on' : ''}`}
          onClick={() => onResponse('declined')}>× 拒绝</button>
      </div>
    </div>
  );
}

// ---------- 新建 / 编辑日程 ----------
export interface EventDraft {
  date: string;
  startMinute: number;
  event?: CalendarEvent;
  /** 反向入口（如「从任务建日程」）预填的标题 / 参与人 / 关联 */
  title?: string;
  attendeeIds?: string[];
  links?: CalendarLinkInput[];
}

function EventEditor({ draft, users, meId, onClose, onSaved, onNotice, onError }: {
  draft: EventDraft; users: User[]; meId: string; onClose: () => void;
  onSaved: () => void; onNotice: (msg: string) => void; onError: (msg: string) => void;
}) {
  const e = draft.event;
  const [title, setTitle] = useState(e?.title ?? draft.title ?? '');
  const [date, setDate] = useState(e?.date ?? draft.date);
  const [start, setStart] = useState(minuteLabel(e?.startMinute ?? draft.startMinute));
  const [end, setEnd] = useState(minuteLabel(e?.endMinute ?? Math.min(draft.startMinute + 60, 1440)));
  const [location, setLocation] = useState(e?.location ?? '');
  const [description, setDescription] = useState(e?.description ?? '');
  const [color, setColor] = useState<CalendarEventColor>(e?.color ?? 'blue');
  const [attendeeIds, setAttendeeIds] = useState<string[]>(draft.links
    ? (draft.attendeeIds ?? [])
    : e?.attendees.filter((a) => a.userId !== e.organizerId).map((a) => a.userId) ?? []);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, true, onClose);
  const others = users.filter((u) => u.id !== meId && (!search.trim() || u.name.includes(search.trim())));

  const submit = async () => {
    const startMinute = parseClock(start);
    const endMinute = parseClock(end);
    if (!title.trim()) return setError('请填写日程标题');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return setError('请选择日期');
    if (startMinute === null || endMinute === null) return setError('时间格式应为 HH:MM');
    if (startMinute >= endMinute) return setError('结束时间必须晚于开始时间');
    setError(''); setBusy(true);
    const payload = {
      title: title.trim(), description, date, startMinute, endMinute,
      location, color, attendeeIds,
      ...(!e && draft.links?.length ? { links: draft.links } : {}),
    };
    try {
      if (e) await api.patch(`/calendar/events/${e.id}`, payload);
      else await api.post('/calendar/events', payload);
      onNotice(e ? '日程已更新' : '日程已创建，邀请已发出');
      onSaved(); onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
      onError(err instanceof Error ? err.message : '保存失败');
    } finally { setBusy(false); }
  };

  return (
    <div className="modal-backdrop" onPointerDown={(ev) => { if (ev.target === ev.currentTarget) onClose(); }}>
      <div ref={ref} className="modal ce-editor" role="dialog" aria-modal="true" aria-label={e ? '编辑日程' : '新建日程'}>
        <div className="modal-head"><h3>{e ? '编辑日程' : '新建日程'}</h3><button type="button" aria-label="关闭" onClick={onClose}>×</button></div>
        <div className="modal-body">
          <label className="ce-field"><span>标题</span><input value={title} onChange={(ev) => setTitle(ev.target.value)} maxLength={200} placeholder="例如：项目周会" autoFocus /></label>
          <div className="ce-field-row">
            <label className="ce-field"><span>日期</span><input type="date" value={date} onChange={(ev) => setDate(ev.target.value)} /></label>
            <label className="ce-field"><span>开始</span><input type="time" step={900} value={start} onChange={(ev) => setStart(ev.target.value)} /></label>
            <label className="ce-field"><span>结束</span><input type="time" step={900} value={end} onChange={(ev) => setEnd(ev.target.value)} /></label>
          </div>
          <label className="ce-field"><span>地点</span><input value={location} onChange={(ev) => setLocation(ev.target.value)} maxLength={200} placeholder="会议室 / 线上会议" /></label>
          <label className="ce-field"><span>备注</span><textarea value={description} onChange={(ev) => setDescription(ev.target.value)} maxLength={2000} placeholder="议题、准备材料…" /></label>
          <div className="ce-field"><span>颜色</span><div className="ce-colors">
            {COLOR_OPTIONS.map((c) => <button key={c.key} type="button" className={`ce-swatch c-${c.key}${color === c.key ? ' on' : ''}`}
              aria-label={c.label} title={c.label} onClick={() => setColor(c.key)} />)}
          </div></div>
          <div className="ce-field"><span>参与人（{attendeeIds.length} 人，组织者默认已接受）</span>
            <input className="ce-search" value={search} onChange={(ev) => setSearch(ev.target.value)} placeholder="搜索成员" />
            <div className="ce-user-list">
              {others.map((u) => <label key={u.id} className={attendeeIds.includes(u.id) ? 'on' : ''}>
                <input type="checkbox" checked={attendeeIds.includes(u.id)}
                  onChange={(ev) => setAttendeeIds((ids) => ev.target.checked ? [...ids, u.id] : ids.filter((id) => id !== u.id))} />
                <i className="ce-avatar">{u.name.slice(0, 1)}</i>{u.name}
              </label>)}
              {!others.length && <small>没有匹配的成员</small>}
            </div>
          </div>
          {error && <div className="ce-error">{error}</div>}
        </div>
        <div className="modal-foot">
          <button type="button" onClick={onClose}>取消</button>
          <button type="button" className="primary" disabled={busy} onClick={() => void submit()}>{busy ? '保存中…' : '保存'}</button>
        </div>
      </div>
    </div>
  );
}

// ---------- 关联管理弹窗与反向「相关日程」 ----------
interface LinkTarget { kind: CalendarLinkKind; refId: string; title: string; subtitle: string }

function LinkManager({ event, onClose, onSaved, onNotice, onError }: {
  event: CalendarEvent; onClose: () => void; onSaved: () => void;
  onNotice: (msg: string) => void; onError: (msg: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, true, onClose);
  const [kind, setKind] = useState<CalendarLinkKind>('task');
  const [q, setQ] = useState('');
  const [targets, setTargets] = useState<LinkTarget[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<CalendarLinkInput[]>(
    event.links.filter((l) => l.status === 'ok').map((l) => ({ kind: l.kind, refId: l.refId })));
  useEffect(() => {
    let alive = true;
    setLoading(true);
    api.get<{ items: LinkTarget[] }>(`/calendar/link-targets?kind=${kind}&q=${encodeURIComponent(q)}`)
      .then((r) => { if (alive) setTargets(r.items); })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : '候选加载失败'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [kind, q]);
  const has = (kind2: CalendarLinkKind, refId: string) => selected.some((l) => l.kind === kind2 && l.refId === refId);
  const toggle = (t: LinkTarget) => setSelected((xs) => has(t.kind, t.refId)
    ? xs.filter((l) => !(l.kind === t.kind && l.refId === t.refId)) : [...xs, { kind: t.kind, refId: t.refId }]);
  const save = async () => {
    setBusy(true); setError('');
    try {
      await api.put(`/calendar/events/${event.id}/links`, { links: selected });
      onNotice('关联已更新'); onSaved(); onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败');
      onError(e instanceof Error ? e.message : '保存失败');
    } finally { setBusy(false); }
  };
  return (
    <div className="modal-backdrop" onPointerDown={(ev) => { if (ev.target === ev.currentTarget) onClose(); }}>
      <div ref={ref} className="modal ce-link-manager" role="dialog" aria-modal="true" aria-label={`管理关联 ${event.title}`}>
        <div className="modal-head"><h3>管理关联 · {event.title}</h3><button type="button" aria-label="关闭" onClick={onClose}>×</button></div>
        <div className="modal-body">
          <div className="segmented">
            {LINK_KINDS.map((k) => <button type="button" key={k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>{KIND_LABEL[k]}</button>)}
          </div>
          <input className="ce-search" value={q} onChange={(ev) => setQ(ev.target.value)} placeholder={`搜索${KIND_LABEL[kind]}…`} />
          <div className="ce-target-list">
            {loading && <div className="empty">加载中…</div>}
            {!loading && !targets.length && <div className="empty">没有可见的{KIND_LABEL[kind]}</div>}
            {targets.map((t) => <label key={`${t.kind}:${t.refId}`} className={has(t.kind, t.refId) ? 'on' : ''}>
              <input type="checkbox" checked={has(t.kind, t.refId)} onChange={() => toggle(t)} />
              <span className="ce-link-kind k-task">{KIND_MARK[t.kind]}</span>
              <strong>{t.title}</strong><small>{t.subtitle}</small>
            </label>)}
          </div>
          <div className="ce-selected">
            <strong>已选 {selected.length} 项</strong>
            <div className="tag-chips">
              {selected.map((l) => <span key={`${l.kind}:${l.refId}`} className="tag-chip mini">
                {KIND_LABEL[l.kind]} · {event.links.find((x) => x.kind === l.kind && x.refId === l.refId)?.title ?? l.refId}
                <button type="button" className="link-btn" aria-label="移除关联" onClick={() => setSelected((xs) => xs.filter((x) => x !== l))}>×</button>
              </span>)}
              {!selected.length && <small className="muted">未选择关联</small>}
            </div>
            <small className="ce-manager-hint">保存时会移除无权查看或已失效的旧关联；最多 20 项。</small>
          </div>
          {error && <div className="ce-error">{error}</div>}
        </div>
        <div className="modal-foot">
          <button type="button" onClick={onClose}>取消</button>
          <button type="button" className="primary" disabled={busy} onClick={() => void save()}>{busy ? '保存中…' : '保存关联'}</button>
        </div>
      </div>
    </div>
  );
}

/** 任务详情 / 笔记编辑器 / 会话头部反查「相关日程」，点击直达日历时间轴深链 */
export function RelatedEvents({ kind, refId, compact = false }: {
  kind: CalendarLinkKind; refId: string; compact?: boolean;
}) {
  const [items, setItems] = useState<CalendarEventRef[]>([]);
  useEffect(() => {
    if (!refId) return;
    let alive = true;
    api.get<{ items: CalendarEventRef[] }>(`/calendar/events/links?kind=${kind}&refId=${encodeURIComponent(refId)}`)
      .then((r) => { if (alive) setItems(r.items); })
      .catch(() => { if (alive) setItems([]); });
    return () => { alive = false; };
  }, [kind, refId]);
  if (!items.length) return null;
  return (
    <div className={`ce-related${compact ? ' compact' : ''}`}>
      <strong>相关日程 {items.length}</strong>
      <div className="ce-related-list">
        {items.map((e) => <a key={e.id} className={`ce-related-chip c-${e.color}`}
          href={`/calendar?view=calendar&date=${e.date}&schedule=timeline`}
          title={`${e.date} ${minuteLabel(e.startMinute)}–${minuteLabel(e.endMinute)} ${e.title}`}>
          {e.date.slice(5).replace('-', '/')} {minuteLabel(e.startMinute)} · {e.title}
        </a>)}
      </div>
    </div>
  );
}

// ---------- 时间轴日历 ----------
export function CalendarTimeline({ events, today, cursor, users, meId, initialDraft, onDraftHandled,
  onCursorChange, onChanged, onNotice, onError, onOpenLink }: {
  events: CalendarEvent[]; today: string; cursor: string; users: User[]; meId: string;
  initialDraft?: EventDraft | null; onDraftHandled?: () => void;
  onCursorChange: (date: string) => void; onChanged: () => void;
  onNotice: (msg: string) => void; onError: (msg: string) => void;
  onOpenLink: (link: CalendarEventLink) => void;
}) {
  const [mode, setMode] = useState<'day' | 'week'>(() => {
    try { return localStorage.getItem('xudian_calendar_timeline_mode') === 'day' ? 'day' : 'week'; } catch { return 'week'; }
  });
  const [card, setCard] = useState<CardState | null>(null);
  const [editor, setEditor] = useState<EventDraft | null>(null);
  const [linkManager, setLinkManager] = useState<CalendarEvent | null>(null);
  const [responses, setResponses] = useState<Record<string, EventResponse>>({});
  const [busy, setBusy] = useState(false);
  // 由任务详情等反向入口传入的草稿：打开一次编辑器后立即清空 prop
  useEffect(() => {
    if (!initialDraft) return;
    setCard(null); setEditor(initialDraft); onDraftHandled?.();
  }, [initialDraft, onDraftHandled]);
  const changeMode = (next: 'day' | 'week') => {
    setMode(next); setCard(null);
    try { localStorage.setItem('xudian_calendar_timeline_mode', next); } catch { /* 隐私模式禁用存储 */ }
  };
  // 服务端数据到达后清理已生效的乐观回复
  useEffect(() => {
    setResponses((prev) => {
      const next: Record<string, EventResponse> = {};
      for (const [id, r] of Object.entries(prev)) {
        const e = events.find((x) => x.id === id);
        if (e && e.myResponse !== r) next[id] = r;
      }
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
  }, [events]);
  const shown = useMemo(() => events.map((e) => responses[e.id]
    ? { ...e, myResponse: responses[e.id], attendees: e.attendees.map((a) => a.userId === meId ? { ...a, response: responses[e.id]! } : a) }
    : e), [events, responses, meId]);
  const days = useMemo(() => mode === 'day' ? [cursor]
    : Array.from({ length: 7 }, (_, i) => addCalendarDays(mondayOf(cursor), i)), [mode, cursor]);
  const hours = useMemo(() => Array.from({ length: END_HOUR - START_HOUR }, (_, i) => START_HOUR + i), []);
  const byDate = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>();
    for (const e of shown) {
      const list = map.get(e.date) ?? [];
      list.push(e); map.set(e.date, list);
    }
    return map;
  }, [shown]);
  const active = card ? shown.find((e) => e.id === card.eventId) : undefined;
  const outside = shown.filter((e) => days.includes(e.date) && (e.endMinute <= START_MINUTE || e.startMinute >= END_MINUTE));
  const nowMinute = chinaMinuteOfDay();
  const title = mode === 'day' ? dateLabel(cursor)
    : `${days[0].slice(5).replace('-', '/')} – ${days[6].slice(5).replace('-', '/')}`;

  const respond = async (event: CalendarEvent, response: EventResponse) => {
    if (busy) return;
    setBusy(true);
    setResponses((r) => ({ ...r, [event.id]: response }));
    try {
      await api.post(`/calendar/events/${event.id}/response`, { response });
      onNotice(`已回复：${RESPONSE_LABEL[response]}`);
      onChanged();
    } catch (e) {
      setResponses((r) => { const n = { ...r }; delete n[event.id]; return n; });
      onError(e instanceof Error ? e.message : '回复失败');
    } finally { setBusy(false); }
  };
  const removeEvent = async (event: CalendarEvent) => {
    setBusy(true);
    try {
      await api.delete(`/calendar/events/${event.id}`);
      setCard(null); onNotice('日程已删除'); onChanged();
    } catch (e) { onError(e instanceof Error ? e.message : '删除失败'); }
    finally { setBusy(false); }
  };
  const openEditor = (draft: EventDraft) => { setCard(null); setEditor(draft); };
  const quickAction = async (event: CalendarEvent, action: 'conversation' | 'note') => {
    if (busy) return;
    setBusy(true);
    try {
      const updated = await api.post<CalendarEvent>(`/calendar/events/${event.id}/links/${action}`, {});
      onNotice(action === 'conversation' ? '已创建讨论群并关联' : '已生成会议纪要并关联');
      onChanged();
      if (action === 'note') {
        const added = updated.links.find((l) => l.kind === 'note' && !event.links.some((x) => x.kind === 'note' && x.refId === l.refId));
        if (added?.status === 'ok') onOpenLink(added);
      }
    } catch (e) { onError(e instanceof Error ? e.message : '操作失败'); }
    finally { setBusy(false); }
  };

  return (
    <div className="ct-wrap">
      <div className="ct-head">
        <div className="ct-nav">
          <button type="button" title="上一页" onClick={() => { setCard(null); onCursorChange(addCalendarDays(cursor, mode === 'day' ? -1 : -7)); }}>‹</button>
          <button type="button" onClick={() => { setCard(null); onCursorChange(today || cursor); }}>今天</button>
          <button type="button" title="下一页" onClick={() => { setCard(null); onCursorChange(addCalendarDays(cursor, mode === 'day' ? 1 : 7)); }}>›</button>
          <strong>{title}</strong>
        </div>
        <div className="ct-tools">
          <div className="segmented">
            <button type="button" className={mode === 'day' ? 'on' : ''} onClick={() => changeMode('day')}>日</button>
            <button type="button" className={mode === 'week' ? 'on' : ''} onClick={() => changeMode('week')}>周</button>
          </div>
          <button type="button" className="primary" onClick={() => openEditor({ date: cursor, startMinute: 540 })}>+ 新建日程</button>
        </div>
      </div>
      <div className="ct-scroll-x">
        <div className={`ct-board ${mode}`}>
          <div className="ct-days-head" style={{ gridTemplateColumns: `52px repeat(${days.length}, minmax(0, 1fr))` }}>
            <div />
            {days.map((d) => <div key={d} className={`ct-day-head${d === today ? ' today' : ''}`}>
              <strong>{Number(d.slice(8, 10))}</strong><span>星期{WEEK_LABELS[weekdayIndex(d)]}</span>
            </div>)}
          </div>
          <div className="ct-scroll">
            <div className="ct-grid" style={{ height: hours.length * HOUR_HEIGHT }}>
              <div className="ct-gutter">
                {hours.map((h, i) => <span key={h} className="ct-hour-label" style={{ top: i * HOUR_HEIGHT }}>{pad(h)}:00</span>)}
              </div>
              <div className="ct-columns" style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}>
                {days.map((d) => {
                  const list = byDate.get(d) ?? [];
                  return (
                    <div key={d} className={`ct-day-col${d === today ? ' today' : ''}${d < today ? ' past' : ''}`}
                      title="点击空白处在该时段新建日程"
                      onClick={(ev) => {
                        if (card) { setCard(null); return; }
                        const rect = ev.currentTarget.getBoundingClientRect();
                        const raw = START_MINUTE + ((ev.clientY - rect.top) / HOUR_HEIGHT) * 60;
                        const minute = Math.max(START_MINUTE, Math.min(END_MINUTE - 60, Math.round(raw / 15) * 15));
                        openEditor({ date: d, startMinute: minute });
                      }}>
                      {hours.map((_, i) => <div key={i} className="ct-hour-line" style={{ top: i * HOUR_HEIGHT }} />)}
                      {d === today && nowMinute >= START_MINUTE && nowMinute <= END_MINUTE
                        && <div className="ct-now-line" style={{ top: ((nowMinute - START_MINUTE) / 60) * HOUR_HEIGHT }} />}
                      {layoutDayEvents(list).map(({ event, col, cols }) => {
                        const top = ((Math.max(event.startMinute, START_MINUTE) - START_MINUTE) / 60) * HOUR_HEIGHT;
                        const height = Math.max(20, ((Math.min(event.endMinute, END_MINUTE) - Math.max(event.startMinute, START_MINUTE)) / 60) * HOUR_HEIGHT - 2);
                        if (event.endMinute <= START_MINUTE || event.startMinute >= END_MINUTE) return null;
                        return (
                          <button key={event.id} type="button"
                            className={`ce-block c-${event.color} rsp-${event.myResponse}${card?.eventId === event.id ? ' selected' : ''}`}
                            style={{ top, height, left: `calc(${col / cols * 100}% + 3px)`, width: `calc(${100 / cols}% - 6px)` }}
                            title={`${event.title} · ${minuteLabel(event.startMinute)}–${minuteLabel(event.endMinute)}`}
                            aria-label={`查看日程 ${event.title}`}
                            onClick={(ev) => { ev.stopPropagation(); setCard({ eventId: event.id, anchor: ev.currentTarget }); }}>
                            <strong>{event.title}</strong>
                            {height >= 40 && <span>{minuteLabel(event.startMinute)} – {minuteLabel(event.endMinute)}</span>}
                            {height >= 52 && event.location && <span className="ce-block-loc">{event.location}</span>}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="ct-foot">
        <span className="ct-legend"><i className="ce-legend pending" />待答复（斜纹）<i className="ce-legend accepted" />已接受
          <i className="ce-legend tentative" />暂定<i className="ce-legend declined" />已拒绝</span>
        <span>显示 {pad(START_HOUR)}:00 – {pad(END_HOUR)}:00 · 点击色块查看详情，点击空白处新建</span>
        {outside.length > 0 && <span className="ct-outside">另有 {outside.length} 个日程在显示时段外</span>}
      </div>
      {active && card && <EventCard event={active} anchor={card.anchor} busy={busy}
        onClose={() => setCard(null)} onResponse={(r) => void respond(active, r)}
        onEdit={() => openEditor({ date: active.date, startMinute: active.startMinute, event: active })}
        onDelete={() => void removeEvent(active)} onOpenLink={onOpenLink}
        onManageLinks={() => { setCard(null); setLinkManager(active); }}
        onQuickAction={(a) => void quickAction(active, a)} />}
      {editor && <EventEditor draft={editor} users={users} meId={meId}
        onClose={() => setEditor(null)} onSaved={onChanged} onNotice={onNotice} onError={onError} />}
      {linkManager && <LinkManager event={linkManager} onClose={() => setLinkManager(null)}
        onSaved={onChanged} onNotice={onNotice} onError={onError} />}
    </div>
  );
}
