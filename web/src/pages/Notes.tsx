import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Note, NoteRevision, Project, Task } from '@shared/types';
import { chinaDateTimeLabel } from '@shared/timezone';
import { api } from '../api';
import { NoteMarkdown } from '../components/NoteMarkdown';
import { divButton } from '../components/a11y';
import { LoadingSkeleton, RetryPanel } from '../components/States';
import { RelatedEvents } from '../components/CalendarTimeline';
import { PageShell } from '../components/PageShell';
import { readPref, writePref } from '../components/userPrefs';

const time = (iso: string) => chinaDateTimeLabel(iso);
const download = (filename: string, content: string, mime: string) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type: mime }));
  a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

export function NotesPage({ projects, tasks, onOpenTask, initialNoteId = '', onFocusHandled,
  fixedScope, fixedProjectId, embedded = false }: {
  projects: Project[]; tasks: Task[]; onOpenTask: (id: string) => void;
  initialNoteId?: string; onFocusHandled?: () => void;
  fixedScope?: 'project'; fixedProjectId?: string; embedded?: boolean;
}) {
  const isFixedProject = fixedScope === 'project' && !!fixedProjectId;
  const [notes, setNotes] = useState<Note[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [scope, setScope] = useState<'all' | 'personal' | 'project'>(
    () => isFixedProject ? 'project' : readPref<'all' | 'personal' | 'project'>('xudian_notes_scope', 'all', ['all', 'personal', 'project']),
  );
  const chooseScope = (s: 'all' | 'personal' | 'project') => { setScope(s); writePref('xudian_notes_scope', s); };
  const [q, setQ] = useState('');
  const [onlyPinned, setOnlyPinned] = useState(false);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [projectId, setProjectId] = useState('');
  const [taskIds, setTaskIds] = useState<string[]>([]);
  const [preview, setPreview] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [revisions, setRevisions] = useState<NoteRevision[]>([]);
  const [saveState, setSaveState] = useState<'saved' | 'dirty' | 'saving'>('saved');
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  const loadedRef = useRef('');

  const load = useCallback(async () => {
    const qs = new URLSearchParams();
    if (isFixedProject) { qs.set('scope', 'project'); qs.set('projectId', fixedProjectId!); }
    else if (scope !== 'all') qs.set('scope', scope);
    if (q.trim()) qs.set('q', q.trim());
    if (onlyPinned) qs.set('pinned', '1');
    const list = await api.get<Note[]>(`/notes?${qs.toString()}`);
    setNotes(list);
    return list;
  }, [scope, q, onlyPinned, isFixedProject, fixedProjectId]);
  const reload = () => {
    setLoadError(''); setLoading(true);
    void load().catch((e) => setLoadError(e instanceof Error ? e.message : '加载笔记失败')).finally(() => setLoading(false));
  };
  useEffect(() => { reload(); }, [load]);

  useEffect(() => {
    if (!initialNoteId) return;
    let alive = true;
    api.get<Note>(`/notes/${initialNoteId}`)
      .then((n) => { if (alive) setSelectedId(n.id); })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : '打开笔记失败'); })
      .finally(() => { if (alive) onFocusHandled?.(); });
    return () => { alive = false; };
  }, [initialNoteId, onFocusHandled]);

  const selected = notes.find((n) => n.id === selectedId) ?? null;
  useEffect(() => {
    if (!selected) { loadedRef.current = ''; setTitle(''); setContent(''); setProjectId(''); setTaskIds([]); setSaveState('saved'); return; }
    loadedRef.current = selected.id;
    setTitle(selected.title); setContent(selected.content);
    setProjectId(isFixedProject ? fixedProjectId! : (selected.projectId ?? '')); setTaskIds(selected.taskIds ?? []);
    setSaveState('saved'); setShowHistory(false); setRevisions([]); setPreview(false);
  }, [selected?.id, isFixedProject, fixedProjectId]);

  // 自动保存（防抖 800ms），仅在内容相对已加载版本变更时触发
  useEffect(() => {
    if (!selected || loadedRef.current !== selected.id) return;
    const changed = title !== selected.title || content !== selected.content
      || (projectId || null) !== selected.projectId
      || JSON.stringify(taskIds) !== JSON.stringify(selected.taskIds ?? []);
    if (!changed) { setSaveState('saved'); return; }
    setSaveState('dirty');
    const timer = setTimeout(async () => {
      setSaveState('saving'); setError('');
      try {
        const updated = await api.patch<Note>(`/notes/${selected.id}`, {
          title, content, projectId: projectId || null, taskIds,
        });
        setNotes((xs) => xs.map((n) => n.id === updated.id ? updated : n));
        setSaveState('saved');
      } catch (e) { setSaveState('dirty'); setError(e instanceof Error ? e.message : '自动保存失败'); }
    }, 800);
    return () => clearTimeout(timer);
  }, [title, content, projectId, taskIds, selected?.id, selected?.updatedAt, selected?.title, selected?.content, selected?.projectId, selected?.taskIds]);

  const create = async () => {
    setError('');
    try {
      const n = await api.post<Note>('/notes', { title: '未命名笔记', content: '', projectId: isFixedProject ? fixedProjectId : null });
      setSelectedId(n.id);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : '创建失败'); }
  };
  const remove = async () => {
    if (!selected || !window.confirm(`确定删除笔记「${selected.title}」？`)) return;
    try {
      await api.delete(`/notes/${selected.id}`);
      setSelectedId(''); await load();
    } catch (e) { setError(e instanceof Error ? e.message : '删除失败'); }
  };
  const togglePin = async () => {
    if (!selected) return;
    try {
      const n = await api.post<Note>(`/notes/${selected.id}/pin`, { pinned: !selected.pinned });
      setNotes((xs) => xs.map((x) => x.id === n.id ? n : x));
    } catch (e) { setError(e instanceof Error ? e.message : '置顶失败'); }
  };
  const loadHistory = async () => {
    if (!selected) return;
    if (showHistory) { setShowHistory(false); return; }
    try { setRevisions(await api.get<NoteRevision[]>(`/notes/${selected.id}/revisions`)); setShowHistory(true); }
    catch (e) { setError(e instanceof Error ? e.message : '读取历史失败'); }
  };
  const restore = async (rev: NoteRevision) => {
    if (!selected || !window.confirm('恢复该历史版本？当前内容会先保存为一个新版本。')) return;
    try {
      const n = await api.post<Note>(`/notes/${selected.id}/restore`, { revisionId: rev.id });
      setNotes((xs) => xs.map((x) => x.id === n.id ? n : x));
      setTitle(n.title); setContent(n.content); setShowHistory(false);
    } catch (e) { setError(e instanceof Error ? e.message : '恢复失败'); }
  };
  const toTask = async () => {
    if (!selected) return;
    try {
      const target = projectId || window.prompt('该笔记为个人笔记，转任务请输入项目 ID（留空则转为个人任务）', '');
      const r = await api.post<{ id: string; code: string; source: string }>(`/notes/${selected.id}/to-task`,
        target ? { projectId: target } : {});
      setError(`已转为${r.source === 'project' ? `任务 ${r.code}` : '个人任务'}`);
    } catch (e) { setError(e instanceof Error ? e.message : '转任务失败'); }
  };
  const addTaskLink = (id: string) => {
    if (id && !taskIds.includes(id)) setTaskIds((xs) => [...xs, id]);
  };

  const grouped = useMemo(() => {
    const personal = notes.filter((n) => !n.projectId);
    const byProject = new Map<string, Note[]>();
    for (const n of notes) if (n.projectId) {
      const list = byProject.get(n.projectId) ?? [];
      list.push(n); byProject.set(n.projectId, list);
    }
    return { personal, byProject: [...byProject.entries()] };
  }, [notes]);
  const renderNoteRow = (n: Note) => (
    <div key={n.id} className={`note-item${selectedId === n.id ? ' on' : ''}`}
      {...divButton(() => setSelectedId(n.id), `打开笔记 ${n.title}`)}>
      <strong>{n.pinned ? '📌 ' : ''}{n.title}</strong>
      <small>{n.content.replace(/[#*`>\n]/g, ' ').trim().slice(0, 60) || '空白笔记'}</small>
      <small>{time(n.updatedAt)} · {n.authorName ?? ''}</small>
    </div>
  );

  const body = <>
    {error && <div className="inline-error">{error}</div>}
    {loadError && <RetryPanel message={loadError} onRetry={reload} busy={loading} />}
    <div className={`notes-layout${embedded ? '' : ' shell-split'}`}>
            <div className="notes-sidebar">
              {!isFixedProject && <div className="segmented" style={{ marginBottom: 8 }}>
                {(['all', 'personal', 'project'] as const).map((s) => (
                  <button key={s} className={scope === s ? 'on' : ''} onClick={() => chooseScope(s)}>
                    {s === 'all' ? '全部' : s === 'personal' ? '个人' : '项目'}
                  </button>
                ))}
              </div>}
              <div className="notes-filters">
                <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索标题或内容…" />
                <label><input type="checkbox" checked={onlyPinned} onChange={(e) => setOnlyPinned(e.target.checked)} /> 只看置顶</label>
              </div>
              <div className="notes-list">
                {loading && notes.length === 0 && <LoadingSkeleton lines={3} label="笔记加载中" />}
                {grouped.personal.length > 0 && <>
                  <div className="notes-group-head">个人笔记</div>
                  {grouped.personal.map(renderNoteRow)}
                </>}
                {grouped.byProject.map(([pid, list]) => (
                  <div key={pid}>
                    <div className="notes-group-head">{projects.find((p) => p.id === pid)?.name ?? '项目'}</div>
                    {list.map(renderNoteRow)}
                  </div>
                ))}
                {notes.length === 0 && !loading && <div className="empty">暂无笔记，点击「新建笔记」开始记录</div>}
              </div>
            </div>

            <div className="notes-editor">
              {!selected ? <div className="empty">选择左侧笔记，或新建一条开始记录</div> : <>
                <div className="notes-editor-head">
                  <span className={`note-save ${saveState}`}>{saveState === 'saved' ? '已自动保存' : saveState === 'saving' ? '保存中…' : '待保存'}</span>
                  <div className="tool-group" style={{ flexDirection: 'row', margin: 0, flexWrap: 'wrap' }}>
                    <button onClick={() => setPreview(!preview)}>{preview ? '编辑' : '预览'}</button>
                    <button disabled={!selected.isMine} onClick={() => void togglePin()}>{selected.pinned ? '取消置顶' : '置顶'}</button>
                    <button onClick={() => void loadHistory()}>历史版本</button>
                    <button onClick={() => void toTask()}>转为任务</button>
                    <button onClick={() => window.open(`/api/notes/${selected.id}/export?format=md`, '_blank')}>导出 MD</button>
                    <button onClick={() => window.open(`/api/notes/${selected.id}/export?format=json`, '_blank')}>导出 JSON</button>
                    {selected.canEdit && <button className="danger small" onClick={() => void remove()}>删除</button>}
                  </div>
                </div>
                {showHistory && <div className="notes-history">
                  <strong>历史版本（自动保留最近 30 个快照）</strong>
                  {revisions.length ? revisions.map((r) => (
                    <div key={r.id} className="report-row">
                      <small>{time(r.createdAt)} · {r.savedByName ?? ''}</small>
                      <strong>{r.title}</strong>
                      <button className="small" disabled={!selected.canEdit} onClick={() => void restore(r)}>恢复</button>
                    </div>
                  )) : <div className="empty">暂无历史版本</div>}
                </div>}
                <div className="notes-meta-row">
                  {isFixedProject ? <label className="field"><span>所属项目</span>
                    <span>{projects.find((p) => p.id === fixedProjectId)?.name ?? '当前项目'} · 项目笔记（按项目可见性共享）</span>
                  </label> : <label className="field"><span>所属范围</span>
                    <select disabled={!selected.canEdit} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                      <option value="">个人空间（仅自己可见）</option>
                      {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </label>}
                </div>
                {preview ? <div className="notes-preview">
                  <h3>{title}</h3>
                  <NoteMarkdown content={content} />
                </div> : <>
                  <input className="note-title-input" disabled={!selected.canEdit} value={title}
                    onChange={(e) => setTitle(e.target.value)} placeholder="笔记标题" />
                  <textarea className="note-content-input" disabled={!selected.canEdit} value={content}
                    onChange={(e) => setContent(e.target.value)} placeholder="支持轻量 Markdown：# 标题、**加粗**、- 列表、`代码`、> 引用…"
                    rows={18} />
                </>}
                <div className="notes-links">
                  <strong>关联任务</strong>
                  <div className="tag-options">
                    {(taskIds ?? []).map((id) => {
                      const t = tasks.find((x) => x.id === id);
                      return <span key={id} className="tag-option on">{t ? `${t.code} ${t.title}` : id}
                        {selected.canEdit && <button className="link-btn" onClick={() => setTaskIds((xs) => xs.filter((x) => x !== id))}>×</button>}</span>;
                    })}
                  </div>
                  {selected.canEdit && <select value="" onChange={(e) => addTaskLink(e.target.value)}>
                    <option value="">+ 关联任务…</option>
                    {tasks.filter((t) => !taskIds.includes(t.id)).map((t) => <option key={t.id} value={t.id}>{t.code} {t.title}</option>)}
                  </select>}
                </div>
                <RelatedEvents kind="note" refId={selected.id} />
                <div className="notes-foot">作者 {selected.authorName ?? ''} · 创建 {time(selected.createdAt)} · 更新 {time(selected.updatedAt)}</div>
              </>}
            </div>
          </div>
  </>;

  if (embedded) return (
    <div className="notes-embedded">
      <div className="notes-embedded-bar"><strong>{projects.find((p) => p.id === fixedProjectId)?.name ?? '当前项目'} · 项目笔记</strong>
        <button className="primary small" onClick={() => void create()}>+ 新建笔记</button></div>
      {body}
    </div>
  );
  return (
    <PageShell title="笔记" subtitle="个人笔记仅自己可见 · 项目笔记按项目可见性共享"
      actions={<button className="primary" onClick={() => void create()}>+ 新建笔记</button>}>
      {body}
    </PageShell>
  );
}
