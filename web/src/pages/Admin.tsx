import { useEffect, useState } from 'react';
import type { Project, User } from '@shared/types';
import { api } from '../api';
import { ProjectDialog } from '../components/ProjectDialog';

function Card({ title, actions, children }: { title: string; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="page-card">
      <div className="page-card-head"><h2>{title}</h2>{actions}</div>
      <div className="page-card-body">{children}</div>
    </div>
  );
}

// ---------- 项目管理 ----------
export function ProjectsPage({ projects, users, meId, onChange, onRecord }: {
  projects: Project[]; users: User[]; meId: string; onChange: () => void; onRecord?: (p: Project) => void;
}) {
  const [editing, setEditing] = useState<Project | null | undefined>(undefined); // undefined=关闭，null=新建
  const [error, setError] = useState('');
  const nameOf = (id: string) => users.find((u) => u.id === id)?.name ?? id;

  const remove = async (p: Project) => {
    if (!window.confirm(`确定删除项目「${p.name}」？此操作不可恢复。`)) return;
    try { await api.delete(`/projects/${p.id}`); onChange(); }
    catch (e) { setError(e instanceof Error ? e.message : '删除失败'); }
  };

  return (
    <div className="page">
      <Card title="项目管理" actions={<button className="primary small" onClick={() => { setEditing(null); setError(''); }}>+ 新建项目</button>}>
        {error && <div className="inline-error">{error}</div>}
        {projects.length === 0 ? <div className="empty">暂无项目</div> : (
          <div className="admin-list">
            {projects.map((p) => (
              <div key={p.id} className="admin-row">
                <div className="admin-main">
                  <strong>{p.name}
                    <span className={`vis-badge ${p.visibility === 'public' ? 'public' : 'private'}`}>{p.visibility === 'public' ? '公开' : '私密'}</span>
                    {p.status === 'CLOSED' && <span className="vis-badge closed">已结项</span>}
                  </strong>
                  <small>编号前缀 {p.codePrefix} · 下一个 {p.codePrefix}-{p.nextSeq} · {p.taskCount ?? 0} 条任务</small>
                  {p.description && <small>{p.description}</small>}
                </div>
                <div className="admin-members">
                  {p.memberIds.map((id) => <span key={id} className="member-chip">{nameOf(id)}</span>)}
                </div>
                <div className="admin-actions">
                  <button onClick={() => { setEditing(p); setError(''); }}>编辑</button>
                  {onRecord && <button onClick={() => onRecord(p)}>记录单</button>}
                  <button className="danger" onClick={() => remove(p)}>删除</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
      {editing !== undefined && <ProjectDialog project={editing} projects={projects} users={users} meId={meId}
        onClose={() => setEditing(undefined)} onSaved={onChange} />}
    </div>
  );
}

// ---------- 成员管理 ----------
type EditUser = { id?: string; name: string; role: 'admin' | 'member'; projectIds: string[]; wecomUserId: string; username: string; password: string };
const emptyUser = (): EditUser => ({ name: '', role: 'member', projectIds: [], wecomUserId: '', username: '', password: '' });

export function UsersPage({ users, projects, meId, onChange }: {
  users: User[]; projects: Project[]; meId: string; onChange: () => void;
}) {
  const [editing, setEditing] = useState<EditUser | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const nameOf = (id: string) => projects.find((p) => p.id === id)?.name ?? id;

  const openEdit = (u?: User) => {
    setEditing(u ? {
      id: u.id, name: u.name, role: u.role, projectIds: [...u.projectIds], wecomUserId: u.wecomUserId ?? '',
      username: u.username ?? '', password: '',
    } : emptyUser());
    setError('');
  };

  const save = async () => {
    if (!editing || busy) return;
    if (!editing.name.trim()) { setError('成员姓名必填'); return; }
    if (editing.password && editing.password.length < 6) { setError('密码至少 6 位'); return; }
    if (editing.id === meId && editing.role !== 'admin' && !window.confirm('将当前登录账号从管理员降权为普通成员后，你将失去管理入口，确认继续？')) return;
    setBusy(true); setError('');
    try {
      const credentials = {
        ...(editing.username.trim() ? { username: editing.username.trim() } : {}),
        ...(editing.password ? { password: editing.password } : {}),
      };
      if (editing.id) {
        await api.patch(`/users/${editing.id}`, {
          name: editing.name, role: editing.role, projectIds: editing.projectIds, wecomUserId: editing.wecomUserId || null,
          ...credentials,
        });
      } else {
        await api.post('/users', {
          name: editing.name, role: editing.role, projectIds: editing.projectIds, wecomUserId: editing.wecomUserId || undefined,
          ...credentials,
        });
      }
      setEditing(null); onChange();
    } catch (e) { setError(e instanceof Error ? e.message : '保存失败'); }
    finally { setBusy(false); }
  };

  const remove = async (u: User) => {
    if (!window.confirm(`确定删除成员「${u.name}」？`)) return;
    try { await api.delete(`/users/${u.id}`); onChange(); }
    catch (e) { setError(e instanceof Error ? e.message : '删除失败'); }
  };

  return (
    <div className="page">
      <Card title="成员管理" actions={<button className="primary small" onClick={() => openEdit()}>+ 新增成员</button>}>
        {error && <div className="inline-error">{error}</div>}
        <div className="admin-list">
          {users.map((u) => (
            <div key={u.id} className="admin-row">
              <div className="admin-main">
                <strong>{u.name} {u.role === 'admin' && <span className="role-tag">管理员</span>}</strong>
                <small>负责 {u.taskCount ?? 0} 条任务{u.username ? ` · 账号 ${u.username}` : ''}{u.wecomUserId ? ` · 企微 ${u.wecomUserId}` : ''}</small>
              </div>
              <div className="admin-members">
                {u.projectIds.map((id) => <span key={id} className="member-chip">{nameOf(id)}</span>)}
              </div>
              <div className="admin-actions">
                <button onClick={() => openEdit(u)}>编辑</button>
                <button className="danger" onClick={() => remove(u)}>删除</button>
              </div>
            </div>
          ))}
        </div>
      </Card>

      {editing && (
        <Card title={editing.id ? '编辑成员' : '新增成员'}>
          <div className="admin-form">
            <label className="field"><span>姓名</span><input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></label>
            <label className="field"><span>角色</span>
              <select value={editing.role} onChange={(e) => setEditing({ ...editing, role: e.target.value as 'admin' | 'member' })}>
                <option value="member">普通成员</option><option value="admin">管理员</option>
              </select>
            </label>
            <label className="field"><span>登录用户名</span><input value={editing.username} onChange={(e) => setEditing({ ...editing, username: e.target.value })} placeholder={editing.id ? '留空则不修改' : '留空则自动生成'} /></label>
            <label className="field"><span>登录密码</span><input type="password" value={editing.password} onChange={(e) => setEditing({ ...editing, password: e.target.value })} placeholder={editing.id ? '留空则不修改' : '默认 123456'} /></label>
            <label className="field"><span>企微 UserID</span><input value={editing.wecomUserId} onChange={(e) => setEditing({ ...editing, wecomUserId: e.target.value })} placeholder="选填，也可由扫码绑定" /></label>
            <label className="field"><span>所属项目</span></label>
            <div className="member-picker">
              {projects.map((p) => (
                <label key={p.id} className="member-option">
                  <input type="checkbox" checked={editing.projectIds.includes(p.id)} onChange={(e) => setEditing({
                    ...editing,
                    projectIds: e.target.checked ? [...editing.projectIds, p.id] : editing.projectIds.filter((id) => id !== p.id),
                  })} />
                  {p.name}
                </label>
              ))}
            </div>
            <div className="config-actions"><button className="primary" onClick={save}>保存</button><button onClick={() => setEditing(null)}>取消</button></div>
          </div>
        </Card>
      )}
    </div>
  );
}
