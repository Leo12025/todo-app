import { useEffect, useMemo, useState } from 'react';
import type { Paged, ReportPeriodType, ReportRecord } from '@shared/types';
import { api } from '../api';
import { divButton } from '../components/a11y';
import { LoadingSkeleton, RetryPanel } from '../components/States';
import { PageShell } from '../components/PageShell';
import { readPref, writePref } from '../components/userPrefs';

type LeftoverItem = {
  taskId: string; problem: string; owner: string; deadline: string;
  projectId: string; projectName: string; version: number; status: string;
};
const PERIOD_LABEL: Record<ReportPeriodType, string> = { day: '日报', week: '周报', month: '月报' };
const RISK_LABEL = { OVERDUE: '逾期', STALLED: '停滞', BLOCKED: '阻塞' };
const delta = (n: number) => (n > 0 ? `+${n}` : String(n));

function download(filename: string, content: string, mime: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type: mime }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function toMarkdown(r: ReportRecord): string {
  const p = r.payload, o = p.overview;
  const lines = [
    `# 任务${PERIOD_LABEL[p.periodType]}（${p.from}${p.from === p.to ? '' : ` ~ ${p.to}`}）`,
    '',
    `生成于 ${r.generatedAt.replace('T', ' ').slice(0, 19)}`,
    '',
    '## 概览',
    `- 新增 ${o.created}（环比 ${delta(o.createdDelta)}）· 完成 ${o.completed}（环比 ${delta(o.completedDelta)}）`,
    `- 未完成 ${o.open} / 逾期 ${o.overdue} / 完成率 ${o.completionRate}%`,
    `- 结项项目 ${o.closedProjects} · 遗留闭环率 ${o.leftoverClosureRate}%（${o.leftoverClosed}/${o.leftoverTotal}）`,
    '',
    '## 分项目',
    '| 项目 | 总数 | 完成 | 新增 | 本周期完成 | 逾期 |',
    '|---|---:|---:|---:|---:|---:|',
    ...p.byProject.map((x) => `| ${x.name} | ${x.total} | ${x.done} | ${x.created} | ${x.completed} | ${x.overdue} |`),
    '',
    '## 风险清单',
    ...(p.risks.length ? p.risks.map((x) => `- [${RISK_LABEL[x.kind]}] ${x.code} ${x.title}（${x.detail} · ${x.assigneeName}）`) : ['- 无']),
    '',
    '## 关键事件',
    ...(p.highlights.length ? p.highlights.map((e) => `- ${e.day} ${e.code} ${e.action}（${e.actors.join('、')}）`) : ['- 无']),
    '',
    '## 关联记录单',
    ...(p.recordVersions.length ? p.recordVersions.map((x) => `- ${x.projectName} v${x.version} · ${x.eventNo}`) : ['- 无']),
  ];
  return lines.join('\n');
}

export function ReportsPage({ isAdmin, onOpenTask, onOpenRecord }: {
  isAdmin: boolean;
  onOpenTask: (id: string) => void;
  onOpenRecord?: (projectId: string, version?: number) => void;
}) {
  const [reports, setReports] = useState<ReportRecord[]>([]);
  const [leftovers, setLeftovers] = useState<{ summary: { total: number; closed: number; rate: number }; items: LeftoverItem[] }>({ summary: { total: 0, closed: 0, rate: 0 }, items: [] });
  const [selectedId, setSelectedId] = useState('');
  const [filter, setFilter] = useState<ReportPeriodType | 'all'>(
    () => readPref<ReportPeriodType | 'all'>('xudian_reports_filter', 'all', ['all', 'day', 'week', 'month']),
  );
  const chooseFilter = (f: ReportPeriodType | 'all') => { setFilter(f); writePref('xudian_reports_filter', f); };
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = async () => {
    const [res, left] = await Promise.all([
      api.get<ReportRecord[] | Paged<ReportRecord>>('/reports?limit=60'),
      api.get<{ summary: { total: number; closed: number; rate: number }; items: LeftoverItem[] }>('/reports/leftovers'),
    ]);
    const list = Array.isArray(res) ? res : res?.items;
    if (!Array.isArray(list)) throw new Error('报告列表格式错误');
    setReports(list); setLeftovers(left);
    setSelectedId((cur) => (list.some((r) => r.id === cur) ? cur : list[0]?.id ?? ''));
  };
  const reload = () => {
    setLoadError(''); setLoading(true);
    void load().catch((e) => setLoadError(e instanceof Error ? e.message : '加载报告失败')).finally(() => setLoading(false));
  };
  useEffect(() => { reload(); }, []);
  const visible = useMemo(() => filter === 'all' ? reports : reports.filter((r) => r.payload.periodType === filter), [reports, filter]);
  const selected = reports.find((r) => r.id === selectedId) ?? visible[0] ?? null;

  const generate = async (periodType: ReportPeriodType) => {
    setBusy(periodType); setError('');
    try {
      const rec = await api.post<ReportRecord>('/reports/generate', { periodType, push: true });
      await load(); setSelectedId(rec.id);
    } catch (e) { setError(e instanceof Error ? e.message : '生成失败'); }
    finally { setBusy(''); }
  };
  const convertLeftover = async (item: LeftoverItem) => {
    setBusy(item.taskId); setError('');
    try {
      await api.post(`/projects/${item.projectId}/leftover/${item.taskId}/convert`, {});
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : '转任务失败'); }
    finally { setBusy(''); }
  };

  return (
    <PageShell title="报告中心" subtitle="日 / 周 / 月报自动归档 · 事件折叠口径统一"
      actions={isAdmin && <div className="toolbar">
        {(['day', 'week', 'month'] as const).map((t) => (
          <button key={t} disabled={!!busy} onClick={() => void generate(t)}>{busy === t ? '生成中…' : `立即生成${PERIOD_LABEL[t]}`}</button>
        ))}
      </div>}>
      {error && <div className="inline-error">{error}</div>}
      {loadError && <RetryPanel message={loadError} onRetry={reload} busy={loading} />}
      <div className="reports-layout shell-split">
            <div className="reports-list">
              <div className="segmented" style={{ marginBottom: 10 }}>
                {(['all', 'day', 'week', 'month'] as const).map((t) => (
                  <button key={t} className={filter === t ? 'on' : ''} onClick={() => chooseFilter(t)}>{t === 'all' ? '全部' : PERIOD_LABEL[t]}</button>
                ))}
              </div>
              {loading && <LoadingSkeleton lines={3} label="报告加载中" />}
              {!loading && visible.length === 0 ? <div className="empty">暂无报告，点击上方「立即生成」或等待定时任务</div> : visible.map((r) => {
                const o = r.payload.overview;
                return (
                  <div key={r.id} className={`report-item${selected?.id === r.id ? ' on' : ''}`}
                    {...divButton(() => setSelectedId(r.id), `查看${PERIOD_LABEL[r.payload.periodType]} ${r.payload.from}`)}>
                    <strong>{PERIOD_LABEL[r.payload.periodType]} · {r.payload.from}{r.payload.from === r.payload.to ? '' : ` ~ ${r.payload.to}`}</strong>
                    <small>新增 {o.created} · 完成 {o.completed} · 逾期 {o.overdue}</small>
                  </div>
                );
              })}
            </div>

            <div className="reports-detail">
              {!selected ? <div className="empty">请选择一份报告</div> : (() => {
                const p = selected.payload, o = p.overview;
                return (
                  <>
                    <div className="report-detail-head">
                      <h3>任务{PERIOD_LABEL[p.periodType]} · {p.from}{p.from === p.to ? '' : ` ~ ${p.to}`}</h3>
                      <div className="tool-group" style={{ flexDirection: 'row', margin: 0 }}>
                        <button onClick={() => download(`报告-${p.periodType}-${p.periodKey}.md`, toMarkdown(selected), 'text/markdown;charset=utf-8')}>导出 Markdown</button>
                        <button onClick={() => download(`报告-${p.periodType}-${p.periodKey}.json`, JSON.stringify(selected, null, 2), 'application/json;charset=utf-8')}>导出 JSON</button>
                        {isAdmin && <button disabled={!!busy} onClick={() => void generate(p.periodType)}>重新生成</button>}
                      </div>
                    </div>
                    <div className="report-metrics">
                      <div><small>新增（环比）</small><strong>{o.created}</strong><em>{delta(o.createdDelta)}</em></div>
                      <div><small>完成（环比）</small><strong>{o.completed}</strong><em>{delta(o.completedDelta)}</em></div>
                      <div><small>未完成</small><strong>{o.open}</strong></div>
                      <div><small>逾期</small><strong className="red">{o.overdue}</strong></div>
                      <div><small>完成率</small><strong>{o.completionRate}%</strong></div>
                      <div><small>结项 / 遗留闭环</small><strong>{o.closedProjects} / {o.leftoverClosureRate}%</strong></div>
                    </div>

                    <h4>分项目</h4>
                    {p.byProject.length ? <table className="report-table"><thead><tr><th>项目</th><th>总数</th><th>完成</th><th>新增</th><th>本周期完成</th><th>逾期</th></tr></thead>
                      <tbody>{p.byProject.map((x) => <tr key={x.id}><td>{x.name}</td><td>{x.total}</td><td>{x.done}</td><td>{x.created}</td><td>{x.completed}</td><td>{x.overdue}</td></tr>)}</tbody>
                    </table> : <div className="empty">无可见项目数据</div>}

                    {p.byMember.length > 0 && <>
                      <h4>成员工作量</h4>
                      <table className="report-table"><thead><tr><th>成员</th><th>负责</th><th>已完成</th><th>新增</th><th>本周期完成</th><th>逾期</th></tr></thead>
                        <tbody>{p.byMember.map((x) => <tr key={x.id}><td>{x.name}</td><td>{x.total}</td><td>{x.done}</td><td>{x.created}</td><td>{x.completed}</td><td>{x.overdue}</td></tr>)}</tbody>
                      </table>
                    </>}

                    <h4>风险清单</h4>
                    {p.risks.length ? <div className="report-list">{p.risks.map((r) => (
                      <div key={r.taskId} className="report-row" {...divButton(() => onOpenTask(r.taskId), `打开任务 ${r.code}`)}>
                        <span className={`badge ${r.kind === 'OVERDUE' ? 'badge-overdue' : 'badge-due_soon'}`}>{RISK_LABEL[r.kind]}</span>
                        <strong>{r.code} {r.title}</strong><small>{r.detail} · {r.assigneeName}</small>
                      </div>
                    ))}</div> : <div className="empty">无风险项</div>}

                    <h4>关键事件（折叠）</h4>
                    {p.highlights.length ? <div className="report-list">{p.highlights.map((e, i) => (
                      <div key={`${e.taskId}-${i}`} className="report-row"
                        {...(e.taskId ? divButton(() => { if (e.taskId) onOpenTask(e.taskId); }, '打开相关任务') : {})}>
                        <small>{e.day}</small><strong>{e.code} {e.action}</strong><small>{e.actors.join('、')}</small>
                      </div>
                    ))}</div> : <div className="empty">本周期无关键事件</div>}

                    {p.recordVersions.length > 0 && <>
                      <h4>关联事件折叠记录单</h4>
                      <div className="report-list">{p.recordVersions.map((r) => (
                        <div key={`${r.projectId}-${r.version}`} className="report-row"
                          {...divButton(() => onOpenRecord?.(r.projectId, r.version), `打开记录单 ${r.eventNo}`)}>
                          <strong>{r.projectName} · v{r.version}</strong><small>{r.eventNo} · {r.generatedAt.replace('T', ' ').slice(0, 16)}</small>
                        </div>
                      ))}</div>
                    </>}
                  </>
                );
              })()}

              <h4>遗留问题闭环跟踪（{leftovers.summary.closed}/{leftovers.summary.total} · {leftovers.summary.rate}%）</h4>
              {leftovers.items.length ? <div className="report-list">{leftovers.items.map((x) => (
                <div key={x.taskId} className="report-row">
                  <span className={`badge ${x.status === 'DONE' ? 'badge-done' : 'badge-overdue'}`}>{x.status === 'DONE' ? '已闭环' : x.status === 'DELETED' ? '已删除' : '待跟进'}</span>
                  <strong onClick={() => onOpenTask(x.taskId)}>{x.problem}</strong>
                  <small>{x.projectName} v{x.version} · {x.owner} · 截止 {x.deadline}</small>
                  {x.status !== 'DONE' && x.status !== 'DELETED' && <button className="small" disabled={!!busy} onClick={() => void convertLeftover(x)}>转为新任务</button>}
                </div>
              ))}</div> : <div className="empty">暂无遗留问题</div>}
            </div>
          </div>
    </PageShell>
  );
}
