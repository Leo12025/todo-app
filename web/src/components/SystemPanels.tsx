import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { BackupInfo, NotificationPreferences, Paged, Project, TaskRecurrence } from '@shared/types';
import type { TrashItem } from '@shared/types';
import { api } from '../api';
import { InlineLoading, LoadingSkeleton, RetryPanel } from './States';

/** 系统能力设置面板集合：各面板内部自行请求，可直接挂在设置页或 App 里（无需 props） */
export type SystemPanelProps = { onChanged?: () => void };

const errText = (e: unknown, fallback: string) => e instanceof Error ? e.message : fallback;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown, fallback = ''): string =>
  v === null || v === undefined ? fallback
    : typeof v === 'string' ? v
      : typeof v === 'number' || typeof v === 'boolean' ? String(v)
        : JSON.stringify(v);
/** 兼容「无分页返回数组 / 带分页返回 {items}」两种契约 */
function rowsOf<T>(v: unknown): T[] {
  if (Array.isArray(v)) return v as T[];
  if (isRecord(v) && Array.isArray(v.items)) return v.items as T[];
  return [];
}
const stamp = (v: unknown) => {
  const s = text(v);
  if (!s) return '';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString('zh-CN', { hour12: false });
};
const sizeText = (n: unknown) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return text(n);
  return v >= 1024 * 1024 ? `${(v / 1024 / 1024).toFixed(1)} MB` : `${(v / 1024).toFixed(1)} KB`;
};

function usePanelData<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoading(true); setError('');
    api.get<T>(path)
      .then((v) => { if (alive) setData(v); })
      .catch((e) => { if (alive) setError(errText(e, '数据加载失败')); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [path, nonce]);
  return { data, setData, loading, error, setError, reload: () => setNonce((n) => n + 1) };
}

function PanelSection({ title, hint, loading, error, onRetry, actions, children }: {
  title: string; hint?: string; loading?: boolean; error?: string;
  onRetry?: () => void; actions?: ReactNode; children?: ReactNode;
}) {
  return (
    <section className="panel-section">
      <h3>{title}</h3>
      {hint && <p className="panel-hint">{hint}</p>}
      {error && onRetry && <RetryPanel message={error} onRetry={onRetry} busy={!!loading} />}
      {loading ? <LoadingSkeleton lines={3} label={`${title}加载中`} /> : children}
      {actions && <div className="panel-actions">{actions}</div>}
    </section>
  );
}

// ---------- 回收站 ----------
export function TrashPanel({ onChanged }: SystemPanelProps = {}) {
  const q = usePanelData<TrashItem[] | Paged<TrashItem>>('/system/trash');
  const [busy, setBusy] = useState('');
  const [actionError, setActionError] = useState('');
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(20);
  const items = rowsOf<TrashItem>(q.data);
  const keyword = search.trim().toLowerCase();
  const filtered = keyword
    ? items.filter((t) => [t.code, t.title, t.projectName, t.deletedByName].some((v) => text(v).toLowerCase().includes(keyword)))
    : items;
  const shown = filtered.slice(0, limit);
  const run = async (key: string, fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key); setActionError('');
    try { await fn(); q.reload(); onChanged?.(); }
    catch (e) { setActionError(errText(e, '操作失败')); }
    finally { setBusy(''); }
  };
  return (
    <PanelSection title="回收站" hint="删除的任务保留在回收站，可单条恢复或彻底清除。"
      loading={q.loading} error={q.error || actionError} onRetry={() => { setActionError(''); q.reload(); }}
      actions={<>
        <button type="button" disabled={!!busy || items.length === 0} onClick={() => {
          if (window.confirm(`确定清空回收站中的 ${items.length} 条任务？该操作不可恢复。`)) {
            void run('empty', () => api.delete('/system/trash'));
          }
        }}>{busy === 'empty' ? '清空中…' : '清空回收站'}</button>
        <span className="spacer" />
        <button type="button" disabled={!!busy} onClick={q.reload}>刷新</button>
      </>}>
      {items.length > 0 && <div className="panel-search">
        <input type="text" aria-label="搜索回收站" placeholder="按编号、标题、项目或删除人筛选" value={search}
          onChange={(e) => { setSearch(e.target.value); setLimit(20); }} />
        <span className="panel-hint">{filtered.length} / {items.length} 条</span>
      </div>}
      {shown.length === 0 ? <div className="panel-empty">{items.length === 0 ? '回收站为空' : '无匹配结果'}</div> : <>
        {shown.map((t) => (
          <div className="trash-row" key={String(t.id)}>
            <div className="trash-row-main">
              <strong>{text(t.code)} · {text(t.title)}</strong>
              <small>{text(t.projectName)} · 删除于 {stamp(t.deletedAt)} · 由 {text(t.deletedByName, '未知')} 删除</small>
            </div>
            <span className="panel-badge">{text(t.status)}</span>
            <button type="button" disabled={!!busy} onClick={() => void run(`restore-${t.id}`, () => api.post(`/system/trash/${t.id}/restore`, {}))}>恢复</button>
            <button type="button" disabled={!!busy} onClick={() => {
              if (window.confirm(`彻底删除「${text(t.title)}」？`)) void run(`purge-${t.id}`, () => api.delete(`/system/trash/${t.id}`));
            }}>彻底删除</button>
          </div>
        ))}
        {filtered.length > shown.length && <button type="button" className="panel-more" onClick={() => setLimit((n) => n + 20)}>
          显示更多（剩余 {filtered.length - shown.length} 条）
        </button>}
      </>}
    </PanelSection>
  );
}

function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------- 数据导入导出 ----------
export function DataTransferPanel({ onChanged }: SystemPanelProps = {}) {
  const projects = usePanelData<Project[]>('/projects');
  const [format, setFormat] = useState<'csv' | 'json'>('csv');
  const [projectId, setProjectId] = useState('');
  const [info, setInfo] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const options = rowsOf<Project>(projects.data);
  const selectedProject = projectId || options[0]?.id || '';

  const run = async (key: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(key); setError(''); setInfo('');
    try { await fn(); onChanged?.(); }
    catch (e) { setError(errText(e, '操作失败')); }
    finally { setBusy(''); }
  };
  const doExport = () => void run('export', async () => {
    const qs = new URLSearchParams({ format });
    if (selectedProject) qs.set('projectId', selectedProject);
    if (format === 'json') {
      const rows = await api.get<unknown>(`/system/export?${qs.toString()}`);
      downloadBlob(`tasks-${new Date().toISOString().slice(0, 10)}.json`,
        new Blob([JSON.stringify(rowsOf(rows), null, 2)], { type: 'application/json;charset=utf-8' }));
      setInfo(`已导出 ${rowsOf(rows).length} 条任务（JSON）`);
    } else {
      const res = await fetch(`/api/system/export?${qs.toString()}`);
      if (!res.ok) throw new Error(`导出失败 (${res.status})`);
      const blob = await res.blob();
      downloadBlob(`tasks-${new Date().toISOString().slice(0, 10)}.csv`, blob);
      setInfo('已导出 CSV 文件');
    }
  });
  const doImport = (file: File) => void run('import', async () => {
    if (!selectedProject) throw new Error('请先选择导入目标项目');
    const content = await file.text();
    let body: unknown = content;
    if (format === 'json') { try { body = JSON.parse(content) as unknown; } catch { throw new Error('JSON 文件格式无效'); } }
    const r = await api.post<{ imported?: number; codes?: string[] }>('/system/import',
      { format, content: body, projectId: selectedProject });
    setInfo(`已导入 ${r.imported ?? r.codes?.length ?? 0} 条任务${r.codes?.length ? `：${r.codes.slice(0, 8).join('、')}${r.codes.length > 8 ? '…' : ''}` : ''}`);
  });
  return (
    <PanelSection title="数据导入导出" hint="导出可见任务（csv / json）；导入会写入指定项目，单次最多 500 条。"
      loading={projects.loading} error={projects.error || error}
      onRetry={() => { setError(''); projects.reload(); }}
      actions={<>
        <select value={format} aria-label="文件格式" onChange={(e) => setFormat(e.target.value as 'csv' | 'json')}>
          <option value="csv">CSV</option><option value="json">JSON</option>
        </select>
        <select value={selectedProject} aria-label="目标项目" onChange={(e) => setProjectId(e.target.value)}>
          {options.length === 0 && <option value="">暂无可导入项目</option>}
          {options.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <button type="button" className="primary" disabled={!!busy} onClick={doExport}>{busy === 'export' ? '导出中…' : '导出'}</button>
        <button type="button" disabled={!!busy} onClick={() => fileRef.current?.click()}>{busy === 'import' ? '导入中…' : '导入文件'}</button>
        <input ref={fileRef} type="file" hidden accept={format === 'csv' ? '.csv,text/csv' : '.json,application/json'}
          onChange={(e) => { const f = e.target.files?.[0]; if (f) doImport(f); e.target.value = ''; }} />
        {busy && <InlineLoading />}
      </>}>
      {info && <div className="panel-kv"><span>结果</span><strong>{info}</strong></div>}
      <div className="panel-kv"><span>提示</span><strong>导入字段以 code/title/status/dueDate 等列为准，导入后会按项目现有编号自增。</strong></div>
    </PanelSection>
  );
}

// ---------- 通知偏好 ----------
const EMPTY_PREFS: NotificationPreferences = { channels: { inbox: true, wecom: true }, mutedTypes: [], quietHours: null };
/** 静音类型预设：aliases 兼容历史/别名事件码（如 COMMENTED） */
const MUTED_TYPE_OPTIONS: { value: string; label: string; aliases: string[] }[] = [
  { value: 'ASSIGNED', label: '指派', aliases: ['ASSIGNED'] },
  { value: 'STATUS_CHANGED', label: '状态变更', aliases: ['STATUS_CHANGED'] },
  { value: 'COMMENT_ADDED', label: '留言', aliases: ['COMMENT_ADDED', 'COMMENTED'] },
  { value: 'DUE_SOON', label: '临期', aliases: ['DUE_SOON'] },
  { value: 'OVERDUE', label: '逾期', aliases: ['OVERDUE'] },
  { value: 'DIRECT_MESSAGE', label: '私信', aliases: ['DIRECT_MESSAGE'] },
  { value: 'MENTIONED', label: '@提及', aliases: ['MENTIONED'] },
  { value: 'REPORT', label: '报告', aliases: ['REPORT'] },
];
const splitMutedTypes = (raw: string) => raw.split(/[、,\s]+/).map((s) => s.trim()).filter(Boolean);
/** 与后端 shouldNotify 同口径：按本地 HH:mm 判断，start===end 视为不开启，支持跨夜 */
function isWithinQuietHours(start: string, end: string, clock: string): boolean {
  if (!start || !end || start === end) return false;
  return start < end ? clock >= start && clock < end : clock >= start || clock < end;
}
function localClock(now: Date): string {
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}
export function NotificationPrefsPanel({ onChanged }: SystemPanelProps = {}) {
  const q = usePanelData<NotificationPreferences>('/system/notification-preferences');
  const [draft, setDraft] = useState<NotificationPreferences>(EMPTY_PREFS);
  const [quietOn, setQuietOn] = useState(false);
  const [mutedText, setMutedText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!q.data) return;
    const next: NotificationPreferences = {
      channels: { inbox: q.data.channels?.inbox ?? true, wecom: q.data.channels?.wecom ?? true },
      mutedTypes: q.data.mutedTypes ?? [],
      quietHours: q.data.quietHours ? { ...q.data.quietHours } : null,
    };
    setDraft(next);
    setQuietOn(!!next.quietHours);
    setMutedText((next.mutedTypes ?? []).join('、'));
  }, [q.data]);
  const mutedTokens = splitMutedTypes(mutedText);
  const toggleMutedType = (opt: typeof MUTED_TYPE_OPTIONS[number], checked: boolean) => {
    const kept = mutedTokens.filter((t) => !opt.aliases.includes(t));
    setMutedText([...kept, ...(checked ? [opt.value] : [])].join('、'));
  };
  const clock = localClock(now);
  const quietActive = quietOn && !!draft.quietHours
    && isWithinQuietHours(draft.quietHours.start, draft.quietHours.end, clock);
  const save = async () => {
    if (busy) return;
    setBusy(true); setError(''); setInfo('');
    try {
      const next = await api.patch<NotificationPreferences>('/system/notification-preferences', {
        channels: draft.channels,
        mutedTypes: mutedTokens,
        quietHours: quietOn && draft.quietHours ? draft.quietHours : null,
      });
      q.setData(next); setInfo('通知偏好已保存'); onChanged?.();
    } catch (e) { setError(errText(e, '保存失败')); }
    finally { setBusy(false); }
  };
  return (
    <PanelSection title="通知偏好" hint="按个人设置生效；免打扰时段内不推送企微与站内提醒，群机器人不受影响。"
      loading={q.loading} error={q.error || error} onRetry={() => { setError(''); q.reload(); }}
      actions={<>
        <button type="button" className="primary" disabled={busy || q.loading} onClick={() => void save()}>{busy ? '保存中…' : '保存偏好'}</button>
        <span className="spacer" />
        {info && <small className="panel-hint">{info}</small>}
      </>}>
      <div className="pref-row"><label><input type="checkbox" checked={draft.channels.inbox}
        onChange={(e) => setDraft((d) => ({ ...d, channels: { ...d.channels, inbox: e.target.checked } }))} />站内收件箱提醒</label>
        <span className="panel-badge">inbox</span></div>
      <div className="pref-row"><label><input type="checkbox" checked={draft.channels.wecom}
        onChange={(e) => setDraft((d) => ({ ...d, channels: { ...d.channels, wecom: e.target.checked } }))} />企业微信推送</label>
        <span className="panel-badge">wecom</span></div>
      <div className="pref-row muted-types-row">
        <label>屏蔽的通知类型</label>
        <div className="muted-type-list" role="group" aria-label="静音通知类型">
          {MUTED_TYPE_OPTIONS.map((opt) => {
            const checked = opt.aliases.some((alias) => mutedTokens.includes(alias));
            return <label key={opt.value} className={`muted-type-chip${checked ? ' checked' : ''}`} title={opt.value}>
              <input type="checkbox" checked={checked} onChange={(e) => toggleMutedType(opt, e.target.checked)} />
              <span>{opt.label}</span>
            </label>;
          })}
        </div>
      </div>
      <div className="pref-row"><label htmlFor="muted-types">自定义类型</label>
        <input id="muted-types" type="text" value={mutedText} placeholder="可选：其他事件码，用顿号或逗号分隔"
          onChange={(e) => setMutedText(e.target.value)} /></div>
      <div className="pref-row"><label><input type="checkbox" checked={quietOn}
        onChange={(e) => { setQuietOn(e.target.checked); setDraft((d) => ({ ...d, quietHours: d.quietHours ?? { start: '22:00', end: '08:00' } })); }} />启用免打扰时段</label>
        <input type="time" aria-label="免打扰开始" disabled={!quietOn} value={draft.quietHours?.start ?? '22:00'}
          onChange={(e) => setDraft((d) => ({ ...d, quietHours: { start: e.target.value, end: d.quietHours?.end ?? '08:00' } }))} />
        <span className="panel-hint">至</span>
        <input type="time" aria-label="免打扰结束" disabled={!quietOn} value={draft.quietHours?.end ?? '08:00'}
          onChange={(e) => setDraft((d) => ({ ...d, quietHours: { start: d.quietHours?.start ?? '22:00', end: e.target.value } }))} /></div>
      <div className="pref-row quiet-preview-row">
        <span className={`quiet-preview${quietActive ? ' active' : ''}`}>
          {!quietOn || !draft.quietHours ? '未启用免打扰'
            : quietActive ? `当前（${clock}）处于免打扰时段`
              : `当前（${clock}）不在免打扰时段`}
        </span>
        <small className="panel-hint">按本地时间判断，支持跨夜时段；免打扰仅影响个人提醒，群机器人不受影响。</small>
      </div>
    </PanelSection>
  );
}

type RecurrenceView = { id: string; title: string; rule: string; nextRun: string; enabled: boolean; projectId: string };
const toRecurrence = (v: unknown): RecurrenceView => {
  const r = isRecord(v) ? v : {};
  return {
    id: text(r.id), title: text(r.title, '未命名规则'), rule: text(r.rule, 'daily'),
    nextRun: stamp(r.nextRun), enabled: r.enabled === true, projectId: text(r.projectId),
  };
};

// ---------- 周期任务 ----------
export function RecurrencePanel({ onChanged }: SystemPanelProps = {}) {
  const q = usePanelData<TaskRecurrence[] | Paged<TaskRecurrence>>('/recurrences');
  const projects = usePanelData<Project[]>('/projects');
  const [title, setTitle] = useState('');
  const [rule, setRule] = useState('weekly');
  const [interval, setInterval] = useState(1);
  const [startDate, setStartDate] = useState(new Date().toISOString().slice(0, 10));
  const [projectId, setProjectId] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const items = rowsOf<unknown>(q.data).map(toRecurrence);
  const options = rowsOf<Project>(projects.data);
  const selectedProject = projectId || options[0]?.id || '';
  const run = async (key: string, fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key); setError(''); setInfo('');
    try { await fn(); q.reload(); onChanged?.(); }
    catch (e) { setError(errText(e, '操作失败')); }
    finally { setBusy(''); }
  };
  return (
    <PanelSection title="周期任务" hint="按规则重复创建任务；可暂停、恢复或删除规则。"
      loading={q.loading || projects.loading} error={q.error || projects.error || error}
      onRetry={() => { setError(''); q.reload(); projects.reload(); }}
      actions={<>
        <input type="text" aria-label="任务标题" placeholder="任务标题" value={title} onChange={(e) => setTitle(e.target.value)} />
        <select aria-label="重复规则" value={rule} onChange={(e) => setRule(e.target.value)}>
          <option value="daily">每天</option><option value="weekly">每周</option><option value="monthly">每月</option>
          <option value="weekdays">工作日</option><option value="custom">自定义</option>
        </select>
        <input type="number" aria-label="间隔" min={1} max={365} value={interval} onChange={(e) => setInterval(Number(e.target.value))} />
        <input type="date" aria-label="开始日期" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
        <select aria-label="所属项目" value={selectedProject} onChange={(e) => setProjectId(e.target.value)}>
          {options.length === 0 && <option value="">暂无项目</option>}
          {options.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <button type="button" className="primary" disabled={!!busy || !title.trim() || !selectedProject}
          onClick={() => void run('create', async () => {
            await api.post('/recurrences', { title: title.trim(), rule, interval, startDate, projectId: selectedProject, enabled: true });
            setTitle(''); setInfo('周期规则已创建');
          })}>新建规则</button>
        <span className="spacer" />
        {info && <small className="panel-hint">{info}</small>}
      </>}>
      {items.length === 0 ? <div className="panel-empty">暂无周期规则</div> : items.map((r) => (
        <div className="recur-row" key={r.id}>
          <div className="recur-row-main"><strong>{r.title}</strong><small>{r.rule} · 下次 {r.nextRun || '—'}</small></div>
          <span className="panel-badge">{r.enabled ? '启用中' : '已暂停'}</span>
          <button type="button" disabled={!!busy}
            onClick={() => void run(`toggle-${r.id}`, () => api.patch(`/recurrences/${r.id}`, { enabled: !r.enabled }))}>
            {r.enabled ? '暂停' : '恢复'}</button>
          <button type="button" disabled={!!busy} onClick={() => {
            if (window.confirm(`删除周期规则「${r.title}」？`)) void run(`delete-${r.id}`, () => api.delete(`/recurrences/${r.id}`));
          }}>删除</button>
        </div>
      ))}
    </PanelSection>
  );
}

type ObservabilityData = {
  counts?: Record<string, number>; live?: Record<string, unknown>;
  features?: Record<string, unknown>; migrationVersion?: number; today?: string;
  recentAccessLogs?: unknown[]; slowRequests?: unknown[];
};

// ---------- 系统能力 / 可观测性 / 备份 ----------
const COUNT_LABELS: Record<string, string> = {
  users: '成员数', projects: '项目数', tasks: '任务数', comments: '留言数',
  attachments: '附件数', notifications: '通知数', reports: '报告数', backups: '备份数',
};
const FEATURE_LABELS: Record<string, string> = {
  trashRetentionDays: '回收站保留天数', realtime: '实时推送', demoMode: '演示模式',
  wecomEnabled: '企微通知', aiEnabled: 'AI 能力', maxUploadBytes: '附件大小上限',
};
const metricLabel = (key: string) => COUNT_LABELS[key] ?? FEATURE_LABELS[key] ?? key;

export function ObservabilityPanel({ onChanged }: SystemPanelProps = {}) {
  const q = usePanelData<ObservabilityData>('/system/observability');
  const b = usePanelData<BackupInfo[] | Paged<BackupInfo>>('/system/backups');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const backups = rowsOf<BackupInfo>(b.data);
  const counts = q.data?.counts ?? {};
  const features = q.data?.features ?? {};
  const run = async (key: string, fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key); setError(''); setInfo('');
    try { await fn(); q.reload(); b.reload(); onChanged?.(); }
    catch (e) { setError(errText(e, '操作失败')); }
    finally { setBusy(''); }
  };
  return (
    <PanelSection title="系统能力与可观测性" hint="管理员可见运行时统计、功能开关与备份列表；恢复备份需重启后生效。"
      loading={q.loading || b.loading} error={q.error || b.error || error}
      onRetry={() => { setError(''); q.reload(); b.reload(); }}
      actions={<>
        <button type="button" disabled={!!busy} onClick={() => { setError(''); q.reload(); b.reload(); }}>刷新指标</button>
        <button type="button" className="primary" disabled={!!busy} onClick={() => void run('backup', async () => {
          await api.post('/system/backups', {});
          setInfo('备份已创建');
        })}>{busy === 'backup' ? '创建中…' : '创建备份'}</button>
        {info && <small className="panel-hint">{info}</small>}
      </>}>
      <div className="panel-grid">
        {Object.entries(counts).map(([k, v]) => <div className="panel-kv" key={k}><span>{metricLabel(k)}</span><strong>{String(v)}</strong></div>)}
        <div className="panel-kv"><span>迁移版本</span><strong>{String(q.data?.migrationVersion ?? 0)}</strong></div>
        <div className="panel-kv"><span>业务日期</span><strong>{q.data?.today ?? '—'}</strong></div>
        <div className="panel-kv"><span>慢请求 / 最近访问日志</span>
          <strong>{q.data?.slowRequests?.length ?? 0} / {q.data?.recentAccessLogs?.length ?? 0}</strong></div>
      </div>
      <h4 className="panel-subhead">功能开关</h4>
      {Object.entries(features).length === 0 ? <div className="panel-empty">暂无功能开关数据</div>
        : Object.entries(features).map(([k, v]) => (
          <div className="pref-row" key={k}><span>{metricLabel(k)}<small className="panel-key"> ({k})</small></span><span className="panel-badge">{text(v)}</span></div>
        ))}
      <h4 className="panel-subhead">备份（{backups.length}）</h4>
      <p className="panel-hint">恢复前会自动生成当前数据安全副本，并在下次重启时生效；恢复按钮属于高风险操作。</p>
      {backups.length === 0 ? <div className="panel-empty">暂无备份</div> : backups.map((x) => (
        <div className="panel-row" key={text(x.name)}>
          <div className="panel-row-main"><strong>{text(x.name)}</strong>
            <small>{stamp(x.createdAt)} · {sizeText(x.size)}{x.includesAttachments ? ' · 含附件' : ''}</small></div>
          <button type="button" disabled={!!busy} onClick={() => {
            if (window.confirm(`从「${text(x.name)}」恢复？会先生成当前数据的安全副本，重启后生效。`)) {
              void run(`restore-${text(x.name)}`, () => api.post(`/system/backups/${encodeURIComponent(text(x.name))}/restore`, {}));
            }
          }}>恢复</button>
        </div>
      ))}
    </PanelSection>
  );
}

/** 管理员运维面板集合（个人通知偏好不在此处，见个人设置） */
export function AdminSystemPanels({ onChanged }: SystemPanelProps = {}) {
  return (
    <div className="system-panels">
      <TrashPanel onChanged={onChanged} />
      <DataTransferPanel onChanged={onChanged} />
      <RecurrencePanel onChanged={onChanged} />
      <ObservabilityPanel onChanged={onChanged} />
    </div>
  );
}
