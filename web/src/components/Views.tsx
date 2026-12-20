import { useEffect, useState } from 'react';
import type { Project, Task, TaskStatus, User, AppConfig } from '@shared/types';
import { api } from '../api';

export function Avatar({ name, small }: { name?: string; small?: boolean }) {
  return <div className={`avatar${small ? ' sm' : ''}`}>{name?.slice(0, 1) ?? '?'}</div>;
}

// ---------- 看板 ----------
export function Kanban({ tasks, config, users, onOpen, onMove }: {
  tasks: Task[]; config: AppConfig | null; users: User[]; onOpen: (id: string) => void;
  onMove: (id: string, status: TaskStatus) => void;
}) {
  const [dragOver, setDragOver] = useState<TaskStatus | null>(null);
  const statuses = config?.task.statuses ?? [];
  const name = (id?: string | null) => users.find((u) => u.id === id)?.name ?? '未分配';
  return (
    <div className="kanban">
      {statuses.map((s) => {
        const list = tasks.filter((t) => t.status === s.key);
        return (
          <div key={s.key} className={`kanban-col${dragOver === s.key ? ' drag-over' : ''}`}
            onDragOver={(e) => { e.preventDefault(); setDragOver(s.key); }}
            onDragLeave={() => setDragOver(null)}
            onDrop={(e) => { e.preventDefault(); const id = e.dataTransfer.getData('text/plain'); if (id) onMove(id, s.key); setDragOver(null); }}>
            <div className="kanban-col-head"><span className="status-dot" style={{ borderColor: s.color }} />{s.label}<span className="count">{list.length}</span></div>
            <div className="kanban-col-body">
              {list.map((t) => (
                <div key={t.id} className="kanban-card" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', t.id)} onClick={() => onOpen(t.id)}>
                  <div className="kanban-code">{t.code}</div>
                  <div className="kanban-title">{t.title}</div>
                  <div className="kanban-meta"><Avatar name={name(t.assigneeId)} small /><span>{t.dueDate?.slice(5).replace('-', '/') ?? '—'}</span></div>
                </div>
              ))}
              {list.length === 0 && <div className="kanban-empty">拖到此处</div>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ---------- 批量操作条 ----------
export function BatchBar({ count, users, onApply, onClear }: {
  count: number; users: User[];
  onApply: (patch: { status?: string; assigneeId?: string; dueDate?: string; archive?: boolean }) => void;
  onClear: () => void;
}) {
  const [status, setStatus] = useState('');
  const [assignee, setAssignee] = useState('');
  const [due, setDue] = useState('');
  if (!count) return null;
  return (
    <div className="batch-bar">
      <strong>已选 {count} 项</strong>
      <select value={status} onChange={(e) => setStatus(e.target.value)}><option value="">改状态</option><option value="TODO">待开始</option><option value="IN_PROGRESS">进行中</option><option value="DONE">已完成</option></select>
      <select value={assignee} onChange={(e) => setAssignee(e.target.value)}><option value="">改负责人</option>{users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>
      <input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
      <button className="primary" onClick={() => onApply({ status: status || undefined, assigneeId: assignee || undefined, dueDate: due || undefined })}>应用</button>
      <button onClick={() => onApply({ archive: true })}>归档</button>
      <button onClick={onClear}>取消</button>
    </div>
  );
}

// ---------- 任务模板 ----------
export function TemplatesPanel({ projectId, onCreated, onClose }: { projectId: string; onCreated: () => void; onClose: () => void }) {
  const [templates, setTemplates] = useState<{ id: string; name: string; description?: string; items: unknown[] }[]>([]);
  const [name, setName] = useState('');
  const [items, setItems] = useState('官网首页文案\n手机端适配\n验收清单');
  useEffect(() => { api.get<typeof templates>('/templates').then(setTemplates).catch(() => {}); }, []);
  const createTpl = async () => {
    const list = items.split('\n').map((s) => s.trim()).filter(Boolean).map((title) => ({ title }));
    await api.post('/templates', { name, items: list });
    setName(''); api.get<typeof templates>('/templates').then(setTemplates);
  };
  const applyTpl = async (id: string) => {
    await api.post(`/projects/${projectId}/tasks/from-template`, { templateId: id });
    onCreated(); onClose();
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3>任务模板</h3><button onClick={onClose}>✕</button></div>
        <div className="modal-body">
          <div className="tool-group"><strong>从模板创建</strong>
            {templates.length === 0 && <div className="empty">暂无模板</div>}
            {templates.map((t) => <div key={t.id} className="tpl-row" onClick={() => applyTpl(t.id)}><div><strong>{t.name}</strong><small>{t.items.length} 个任务</small></div><span>使用 →</span></div>)}
          </div>
          <div className="tool-group"><strong>新建模板</strong>
            <input placeholder="模板名称" value={name} onChange={(e) => setName(e.target.value)} />
            <textarea rows={4} placeholder="每行一个任务" value={items} onChange={(e) => setItems(e.target.value)} />
            <button onClick={createTpl} disabled={!name.trim()}>保存模板</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- 归档区 ----------
export function ArchivePanel({ projectId, onClose, onRestored }: { projectId: string; onClose: () => void; onRestored: () => void }) {
  const [items, setItems] = useState<{ id: string; code: string; title: string; updatedAt: string }[]>([]);
  const load = () => api.get<typeof items>(`/projects/${projectId}/archived`).then(setItems).catch(() => {});
  useEffect(() => { load(); }, [projectId]);
  const restore = async (id: string) => { await api.post(`/tasks/${id}/unarchive`, {}); load(); onRestored(); };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3>归档任务</h3><button onClick={onClose}>✕</button></div>
        <div className="modal-body">
          {items.length === 0 ? <div className="empty">暂无归档任务</div> : items.map((i) => (
            <div key={i.id} className="tpl-row"><div><strong>{i.code} · {i.title}</strong><small>{new Date(i.updatedAt).toLocaleDateString('zh-CN')}</small></div><button onClick={() => restore(i.id)}>恢复</button></div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---------- 全局搜索 ----------
export function GlobalSearch({ projects, onClose, onOpenTask }: {
  projects: Project[]; onClose: () => void; onOpenTask: (id: string) => void;
}) {
  const [q, setQ] = useState('');
  const [result, setResult] = useState<{ tasks: Task[]; comments: { taskId: string; code: string; title: string; content: string; createdAt: string }[] } | null>(null);
  useEffect(() => {
    if (!q.trim()) { setResult(null); return; }
    const timer = setTimeout(() => { api.get<typeof result>(`/search?q=${encodeURIComponent(q)}`).then(setResult).catch(() => {}); }, 200);
    return () => clearTimeout(timer);
  }, [q]);
  return (
    <div className="modal-backdrop search-backdrop" onClick={onClose}>
      <div className="modal search-modal" onClick={(e) => e.stopPropagation()}>
        <input autoFocus placeholder="搜索任务、编号、留言内容…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="search-results">
          {result?.tasks.map((t) => <div key={t.id} className="search-row" onClick={() => { onOpenTask(t.id); onClose(); }}><span className="badge">{t.code}</span><strong>{t.title}</strong><small>{projects.find((p) => p.id === t.projectId)?.name}</small></div>)}
          {result?.comments.map((c, i) => <div key={i} className="search-row" onClick={() => { onOpenTask(c.taskId); onClose(); }}><span className="badge">留言</span><div><strong>{c.title}</strong><small>{c.content}</small></div></div>)}
          {result && result.tasks.length === 0 && result.comments.length === 0 && <div className="empty">没有匹配结果</div>}
          {!q && <div className="empty">输入关键词开始搜索 · Esc 关闭</div>}
        </div>
      </div>
    </div>
  );
}

// 新建任务弹窗：替代 window.prompt，可同时指定负责人与截止日期
export function NewTaskDialog({ users, onCreate, onClose }: {
  users: User[];
  onCreate: (input: { title: string; assigneeId?: string; dueDate?: string }) => Promise<void>;
  onClose: () => void;
}) {
  const [title, setTitle] = useState('');
  const [assigneeId, setAssigneeId] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      await onCreate({ title: title.trim(), assigneeId: assigneeId || undefined, dueDate: dueDate || undefined });
      onClose();
    } finally { setBusy(false); }
  };
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ width: 'min(420px, 96vw)' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3>新建任务</h3><button onClick={onClose}>✕</button></div>
        <div className="modal-body">
          <label className="field"><span>任务名称</span><input autoFocus value={title} placeholder="例如：评审首页视觉稿"
            onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} /></label>
          <label className="field"><span>负责人</span><select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)}>
            <option value="">未分配</option>{users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select></label>
          <label className="field"><span>截止日期</span><input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} /></label>
        </div>
        <div className="modal-foot"><button onClick={onClose}>取消</button><button className="primary" disabled={!title.trim() || busy} onClick={submit}>{busy ? '创建中…' : '创建任务'}</button></div>
      </div>
    </div>
  );
}
