import { useEffect, useId, useRef, useState } from 'react';
import { useFocusTrap } from './a11y';
import type { EventRecordPayload, Project, ProjectRecord } from '@shared/types';
import { api } from '../api';

type RecordDiff = {
  from: number; to: number;
  stats: { total: number; done: number; open: number; overdue: number; completionRate: number };
  summaryChanged: boolean; conclusionChanged: boolean;
  timelineDelta: number; processDelta: number;
  leftoverAdded: string[]; leftoverRemoved: string[];
};

function download(filename: string, content: string, mime: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type: mime }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function toMarkdown(p: EventRecordPayload): string {
  return [
    `# 事件折叠记录单 · ${p.index.projectName}（v${p.version}）`,
    '',
    `- 单号：${p.index.eventNo} · 归档日期：${p.index.archiveDate} · 闭环状态：${p.index.closureStatus}`,
    `- 任务：共 ${p.stats.total} / 完成 ${p.stats.done} / 未完成 ${p.stats.open} / 逾期 ${p.stats.overdue} / 完成率 ${p.stats.completionRate}%`,
    '',
    '## 概要', p.summary, '',
    '## 结论', p.conclusion, '',
    '## 关键事件', ...p.process.filter((x) => x.action).map((x) => `- ${x.time} ${x.action}（${x.executor} · ${x.result}）`), '',
    '## 遗留问题', ...(p.leftover.length ? p.leftover.map((x) => `- ${x.problem} · ${x.owner} · 截止 ${x.deadline}`) : ['- 无']), '',
    '## 经验与改进', p.lessons || '—',
  ].join('\n');
}

type DraftResult = { summary?: string; conclusion?: string; lessons?: string } | null;

const emptyMeta = () => ({
  category: '', location: '', level: '', source: '', reporter: '',
  closureStatus: '', responseDuration: '', closureDuration: '', handlerSign: '',
  archivist: '', archiveDate: '', confidentiality: '', retention: '',
  summary: '', conclusion: '', lessons: '',
});

function Field({ label, value, onChange, placeholder, multiline }: {
  label: string; value: string; onChange: (v: string) => void; placeholder?: string; multiline?: boolean;
}) {
  return (
    <label className="rec-field">
      <span>{label}</span>
      {multiline
        ? <textarea rows={3} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />
        : <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />}
    </label>
  );
}

/** 事件折叠记录单：A4 双面三折，正面归档面 + 背面流转与审批 */
export function EventRecordSheet({ payload, onOpenTask, onConvert }: {
  payload: EventRecordPayload; onOpenTask?: (id: string) => void; onConvert?: (taskId: string) => void;
}) {
  const p = payload;
  const idx = p.index;
  return (
    <div className="record-print-root">
      {/* ===== 正面 ===== */}
      <section className="record-sheet front">
        <div className="rec-block">
          <div className="rec-block-head"><span className="rec-num">1</span><strong>事件处理过程</strong><small>PROCESS LOG</small></div>
          <div className="rec-line"><span>事件编号：{idx.eventNo}</span><span>记录人：{idx.reporter}</span></div>
          <table className="rec-table">
            <thead><tr><th style={{ width: '14%' }}>时间</th><th style={{ width: '44%' }}>处理动作</th><th style={{ width: '16%' }}>执行人</th><th>结果 / 反馈</th></tr></thead>
            <tbody>
              {p.process.map((r, i) => (
                <tr key={i}>
                  <td>{r.time || String(i + 1).padStart(2, '0')}</td>
                  <td>{r.action}</td>
                  <td>{r.executor}</td>
                  <td>{r.result}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="rec-fold"><span>① 沿此线向背面折叠（山折）</span></div>
        <div className="rec-block">
          <div className="rec-block-head"><span className="rec-num">2</span><strong>备忘</strong><small>MEMO &amp; FOLLOW-UP</small></div>
          <div className="rec-line"><span>关联人员 / 部门：{p.memo.relatedPeople}</span><span>关联单号 / 来源：{p.memo.relatedSource}</span></div>
          <div className="rec-subhead">待办与跟进</div>
          <div className="rec-checks">{(p.memo.todos.length ? p.memo.todos : ['无']).map((t, i) => <div key={i}><i />{t}</div>)}</div>
          <div className="rec-subhead">风险与注意事项</div>
          <div className="rec-checks">{(p.memo.risks.length ? p.memo.risks : ['无']).map((r, i) => <div key={i}><i />{r}</div>)}</div>
          <div className="rec-line"><span>附件 / 凭证：{['照片', '记录', '聊天', '其他'].map((k) => `${p.memo.evidenceKinds.includes(k) ? '☑' : '□'}${k}`).join('  ')}</span><span>交接确认　交出：{p.memo.handoverOut}　接收：{p.memo.handoverIn}</span></div>
          {p.memo.noteSummary && p.memo.noteSummary.length > 0 && <>
            <div className="rec-subhead">项目笔记摘要</div>
            <div className="rec-checks">{p.memo.noteSummary.map((n, i) => <div key={i}><i />{n.title}（{n.authorName} · {n.updatedAt}）</div>)}</div>
          </>}
        </div>
        <div className="rec-fold"><span>② 沿此线向背面折叠（山折）· 折后藏于第③部分背后</span></div>
        <div className="rec-block rec-archive">
          <div className="rec-title-row"><div><h2>事件记录单</h2><small>EVENT RECORD · SUMMARY &amp; CLOSURE</small></div><span className="rec-stamp">归档面</span></div>
          <div className="rec-index">
            <div className="rec-line"><span>事件编号：{idx.eventNo}</span><span>发生日期：{idx.occurredDate}</span><span>事件类别：{idx.category}</span></div>
            <div className="rec-line"><span>发生地点：{idx.location}</span><span>事件等级：{idx.level}</span><span>关联单号 / 来源：{idx.source}</span><span>报告人：{idx.reporter}</span></div>
          </div>
          <div className="rec-subhead">事件概要</div>
          <p className="rec-text">{p.summary}</p>
          <div className="rec-subhead">原因与处置结论</div>
          <p className="rec-text">{p.conclusion}</p>
          <div className="rec-index">
            <div className="rec-line"><span>闭环状态：{['已闭环', '待跟进', '转办'].map((s) => `${idx.closureStatus === s ? '☑' : '□'}${s}`).join('　')}</span></div>
            <div className="rec-line"><span>响应时长：{idx.responseDuration}</span><span>闭环时长：{idx.closureDuration}</span><span>处理人签字：{idx.handlerSign || '____________'}</span></div>
          </div>
          <div className="rec-seal-row"><span className="rec-seal-box">封口贴</span><span>折叠后此面朝外 · 便于汇总</span><span>归档人：{idx.archivist}　日期：{idx.archiveDate}</span></div>
        </div>
      </section>

      {/* ===== 背面 ===== */}
      <section className="record-sheet back">
        <div className="rec-block">
          <div className="rec-block-head"><span className="rec-num dark">背1</span><strong>事件流转与附件记录</strong><small>Handover &amp; Evidence</small></div>
          <div className="rec-line"><span>事件编号：{idx.eventNo}</span><span>事件标题：{idx.projectName}</span><span>密级：{p.confidentiality}</span><span>归档期限：{p.retention}</span></div>
          <div className="rec-subhead">流转签收</div>
          <table className="rec-table">
            <thead><tr><th style={{ width: '18%' }}>时间</th><th style={{ width: '22%' }}>交出人</th><th style={{ width: '22%' }}>接收人</th><th>备注</th></tr></thead>
            <tbody>
              {(p.handovers.length ? p.handovers : [{ time: '', from: '', to: '', note: '' }]).map((r, i) => (
                <tr key={i}><td>{r.time}</td><td>{r.from}</td><td>{r.to}</td><td>{r.note}</td></tr>
              ))}
            </tbody>
          </table>
          <div className="rec-subhead">附件与证据清单</div>
          <div className="rec-line"><span>{['照片', '录音', '工单', '聊天记录', '其他'].map((k) => `□${k}`).join(' ')}　数量：{p.attachments.length}</span><span>存放位置（档案盒 / 云盘路径）：{p.attachments.map((a) => a.location).join('、') || '—'}</span></div>
          <div className="rec-line"><span>流程核对：{p.checklist.map((c) => `☑ ${c}`).join(' → ')}　责任人 / 日期：{idx.archivist} / {idx.archiveDate}</span></div>
          <div className="rec-tip">正面为归档面 · 背面为流转与附件记录 · 折好后请在封口贴处签封</div>
        </div>
        <div className="rec-fold"><span>背面折线 ① · 与正面对齐</span></div>
        <div className="rec-block">
          <div className="rec-block-head"><span className="rec-num dark">背2</span><strong>详细经过 / 延伸备忘</strong><small>Detail &amp; Follow-up</small></div>
          <div className="rec-subhead">详细经过（时间轴）</div>
          <div className="rec-timeline">
            {(p.timeline.length ? p.timeline : [{ time: '', text: '' }]).map((t, i) => (
              <div key={i}><span>{t.time}</span><span>{t.text}</span></div>
            ))}
          </div>
          <div className="rec-subhead">遗留问题跟踪</div>
          <table className="rec-table">
            <thead><tr><th style={{ width: '36%' }}>问题 / 待办</th><th style={{ width: '16%' }}>责任人</th><th style={{ width: '28%' }}>下一步</th><th>期限</th></tr></thead>
            <tbody>
              {(p.leftover.length ? p.leftover : [{ problem: '无', owner: '', nextStep: '', deadline: '' }]).map((r, i) => (
                <tr key={i}><td>{r.problem}{r.taskId && <div style={{ marginTop: 4 }}>
                  {onOpenTask && <button className="link-btn" onClick={() => onOpenTask(r.taskId!)}>查看任务 ›</button>}
                  {onConvert && <button className="link-btn" onClick={() => onConvert(r.taskId!)}>转为新任务</button>}
                </div>}</td><td>{r.owner}</td><td>{r.nextStep}</td><td>{r.deadline}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="rec-fold"><span>背面折线 ② · 与正面对齐</span></div>
        <div className="rec-block">
          <div className="rec-block-head"><span className="rec-num dark">背3</span><strong>沟通记录与审批意见</strong><small>Communication &amp; Approval</small></div>
          <table className="rec-table">
            <thead><tr><th style={{ width: '17%' }}>时间</th><th style={{ width: '17%' }}>对象</th><th style={{ width: '48%' }}>内容摘要</th><th>结论</th></tr></thead>
            <tbody>
              {(p.communications.length ? p.communications : [{ time: '', target: '', summary: '', conclusion: '' }, { time: '', target: '', summary: '', conclusion: '' }]).map((r, i) => (
                <tr key={i}><td>{r.time}</td><td>{r.target}</td><td>{r.summary}</td><td>{r.conclusion}</td></tr>
              ))}
            </tbody>
          </table>
          <div className="rec-subhead">经验与改进建议</div>
          <p className="rec-text">{p.lessons || ''}</p>
          <div className="rec-fold inner"><span>封存签缝 · 折好后跨此线签名</span></div>
          <div className="rec-subhead">封存与启封签条</div>
          <div className="rec-line"><span>封存人：{p.seal.sealedBy || '____________'}</span><span>封存日期：{p.seal.sealedDate || '____________'}</span><span>启封人：{p.seal.openedBy || '____________'}</span><span>启封日期：{p.seal.openedDate || '____________'}</span></div>
          <div className="rec-tip">折好后在此签封；启封须签名并注明日期，便于追溯。</div>
        </div>
      </section>
    </div>
  );
}

export function EventRecordDialog({
  project, existingRecords, focusVersion = 0, onClose, onClosed, onAiDraft, onOpenTask,
}: {
  project: Project;
  existingRecords: ProjectRecord[];
  focusVersion?: number;
  onClose: () => void;
  onClosed: () => void;
  onAiDraft?: (kind: 'summarize_project') => Promise<DraftResult>;
  onOpenTask?: (id: string) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true, onClose);
  const [meta, setMeta] = useState(emptyMeta());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [records, setRecords] = useState(existingRecords);
  const [viewing, setViewing] = useState<ProjectRecord | null>(
    focusVersion ? existingRecords.find((r) => r.version === focusVersion) ?? null
      : project.status === 'CLOSED' ? existingRecords[0] ?? null : null,
  );
  const [preview, setPreview] = useState<ProjectRecord | null>(null);
  const [diff, setDiff] = useState<RecordDiff | null>(null);
  useEffect(() => {
    setRecords(existingRecords);
    setPreview(null); setDiff(null);
    setViewing(focusVersion ? existingRecords.find((r) => r.version === focusVersion) ?? null
      : project.status === 'CLOSED' ? existingRecords[0] ?? null : null);
  }, [project.id, project.status, existingRecords, focusVersion]);
  const set = (k: string, v: string) => setMeta((m) => ({ ...m, [k]: v }));
  const isClosed = project.status === 'CLOSED';

  const draft = async () => {
    if (!onAiDraft) return;
    setAiBusy(true);
    try {
      const r = await onAiDraft('summarize_project');
      if (r) setMeta((m) => ({ ...m, summary: r.summary || m.summary, conclusion: r.conclusion || m.conclusion, lessons: r.lessons || m.lessons }));
    } catch (e) { setError(e instanceof Error ? e.message : 'AI 草稿生成失败'); }
    finally { setAiBusy(false); }
  };

  const submit = async () => {
    if (!window.confirm('结项后项目将变为只读并生成记录单，确认结项？')) return;
    setBusy(true); setError('');
    try {
      const rec = await api.post<ProjectRecord>(`/projects/${project.id}/close`, meta);
      setRecords((prev) => [rec, ...prev]);
      setViewing(rec);
      onClosed();
    } catch (e) { setError(e instanceof Error ? e.message : '结项失败'); }
    finally { setBusy(false); }
  };

  const reopen = async () => {
    if (busy || !window.confirm('重新开放后项目可继续编辑，已生成的记录单会保留。确认继续？')) return;
    setBusy(true); setError('');
    try {
      await api.post(`/projects/${project.id}/reopen`, {});
      setViewing(null);
      onClosed();
    } catch (e) { setError(e instanceof Error ? e.message : '重新开放失败'); }
    finally { setBusy(false); }
  };

  const loadPreview = async () => {
    setBusy(true); setError(''); setDiff(null);
    try {
      const rec = await api.get<ProjectRecord>(`/projects/${project.id}/records/preview`);
      setPreview(rec); setViewing(rec);
    } catch (e) { setError(e instanceof Error ? e.message : '预览失败'); }
    finally { setBusy(false); }
  };
  const loadDiff = async () => {
    if (records.length < 2) return;
    setBusy(true); setError('');
    try {
      const from = records[records.length - 1].version;
      const to = records[0].version;
      setDiff(await api.get<RecordDiff>(`/projects/${project.id}/records/diff?from=${from}&to=${to}`));
    } catch (e) { setError(e instanceof Error ? e.message : '对比失败'); }
    finally { setBusy(false); }
  };
  const convertLeftover = async (taskId: string) => {
    setBusy(true); setError('');
    try {
      await api.post(`/projects/${project.id}/leftover/${taskId}/convert`, {});
      onClosed(); setError('已转为新任务，请刷新记录单查看');
    } catch (e) { setError(e instanceof Error ? e.message : '转任务失败'); }
    finally { setBusy(false); }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="modal record-modal" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3 id={titleId}>{viewing ? `事件折叠记录单 · ${project.name}（v${viewing.version}）` : `项目结项 · ${project.name}`}</h3>
          <button onClick={onClose}>×</button>
        </div>
        <div className="modal-body">
          {error && <div className="inline-error">{error}</div>}
          {viewing ? (
            <>
              <div className="record-toolbar">
                <button className="primary" onClick={() => window.print()}>打印 / 另存为 PDF</button>
                <button onClick={() => download(`记录单-${project.name}-v${viewing.version}.md`, toMarkdown(viewing.payload), 'text/markdown;charset=utf-8')}>导出 Markdown</button>
                <button onClick={() => download(`记录单-${project.name}-v${viewing.version}.json`, JSON.stringify(viewing.payload, null, 2), 'application/json;charset=utf-8')}>导出 JSON</button>
                <button disabled={busy} onClick={() => void loadPreview()}>实时预览当前</button>
                {records.length > 1 && <select value={viewing.version} onChange={(e) => { setDiff(null); setViewing(records.find((r) => r.version === Number(e.target.value)) ?? viewing); }}>
                  {records.map((r) => <option key={r.id} value={r.version}>版本 v{r.version} · {r.generatedAt.slice(0, 16).replace('T', ' ')}</option>)}
                </select>}
                {records.length > 1 && <button disabled={busy} onClick={() => void loadDiff()}>{diff ? '收起版本对比' : '版本对比'}</button>}
                {isClosed && <button onClick={reopen}>重新开放项目</button>}
                {!isClosed && <button onClick={() => setViewing(null)}>返回结项表单</button>}
              </div>
              {diff && <div className="rec-notice">
                <strong>版本对比 v{diff.from} → v{diff.to}：</strong>
                总数 {diff.stats.total >= 0 ? '+' : ''}{diff.stats.total} · 完成 {diff.stats.done >= 0 ? '+' : ''}{diff.stats.done} ·
                未完成 {diff.stats.open >= 0 ? '+' : ''}{diff.stats.open} · 完成率 {diff.stats.completionRate >= 0 ? '+' : ''}{diff.stats.completionRate}% ·
                时间轴 +{diff.timelineDelta} 条
                {diff.summaryChanged ? ' · 概要已修改' : ''}{diff.conclusionChanged ? ' · 结论已修改' : ''}
                {diff.leftoverAdded.length ? <div>新增遗留：{diff.leftoverAdded.join('；')}</div> : null}
                {diff.leftoverRemoved.length ? <div>消除遗留：{diff.leftoverRemoved.join('；')}</div> : null}
              </div>}
              <div className="record-preview-scroll">
                <EventRecordSheet payload={viewing.payload} onOpenTask={onOpenTask} onConvert={convertLeftover} />
              </div>
            </>
          ) : (
            <div className="rec-form">
              <div className="rec-notice">
                结项后将生成「事件折叠记录单」只读快照，项目转为归档只读状态。允许带未完成任务结项，未完成任务会自动写入记录单背面「遗留问题跟踪」。
              </div>
              {records.length > 0 && <div className="rec-notice">已有 {records.length} 版记录单：<button className="link-btn" onClick={() => setViewing(records[0])}>查看最新版本</button></div>}
              <div className="rec-notice"><button className="link-btn" disabled={busy} onClick={() => void loadPreview()}>实时预览当前事件折叠记录单（不结项）</button></div>
              <div className="rec-form-grid">
                <Field label="事件类别" value={meta.category} onChange={(v) => set('category', v)} placeholder="如：项目任务 / 活动执行" />
                <Field label="发生地点" value={meta.location} onChange={(v) => set('location', v)} placeholder="选填" />
                <Field label="事件等级" value={meta.level} onChange={(v) => set('level', v)} placeholder="如：一般 / 重要" />
                <Field label="关联单号 / 来源" value={meta.source} onChange={(v) => set('source', v)} placeholder="选填" />
                <Field label="报告人" value={meta.reporter} onChange={(v) => set('reporter', v)} placeholder="默认项目创建者" />
                <Field label="闭环状态" value={meta.closureStatus} onChange={(v) => set('closureStatus', v)} placeholder="默认按未完成任务自动判断" />
                <Field label="响应时长" value={meta.responseDuration} onChange={(v) => set('responseDuration', v)} placeholder="选填" />
                <Field label="闭环时长" value={meta.closureDuration} onChange={(v) => set('closureDuration', v)} placeholder="选填" />
                <Field label="处理人签字" value={meta.handlerSign} onChange={(v) => set('handlerSign', v)} placeholder="可留空手签" />
                <Field label="归档人" value={meta.archivist} onChange={(v) => set('archivist', v)} placeholder="默认当前用户" />
                <Field label="归档日期" value={meta.archiveDate} onChange={(v) => set('archiveDate', v)} placeholder="默认今天" />
                <Field label="密级" value={meta.confidentiality} onChange={(v) => set('confidentiality', v)} placeholder="默认：内部" />
                <Field label="归档期限" value={meta.retention} onChange={(v) => set('retention', v)} placeholder="默认：长期" />
              </div>
              <div className="rec-draft-row">
                <strong>事件概要</strong>
                {onAiDraft && <button className="link-btn" disabled={aiBusy} onClick={() => void draft()}>{aiBusy ? '生成中…' : 'AI 生成草稿'}</button>}
              </div>
              <Field label="" value={meta.summary} onChange={(v) => set('summary', v)} placeholder="留空则根据项目描述与任务统计自动生成" multiline />
              <Field label="原因与处置结论" value={meta.conclusion} onChange={(v) => set('conclusion', v)} placeholder="留空则根据任务完成情况自动生成" multiline />
              <Field label="经验与改进建议" value={meta.lessons} onChange={(v) => set('lessons', v)} placeholder="选填，打印在背面第③部分" multiline />
            </div>
          )}
        </div>
        {!viewing && <div className="modal-foot">
          <button onClick={onClose}>取消</button>
          <button className="primary" disabled={busy} onClick={() => void submit()}>{busy ? '生成中…' : '结项并生成记录单'}</button>
        </div>}
      </div>
    </div>
  );
}
