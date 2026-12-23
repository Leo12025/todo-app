import { useEffect, useState } from 'react';
import type { Project, ProjectCollection, ProjectVisibility, User } from '@shared/types';
import { api } from '../api';

type Form = {
  name: string; code: string; description: string; ownerId: string;
  memberIds: string[]; visibility: ProjectVisibility; color: string; sortOrder: number;
};

export function CollectionDialog({
  collection, isAdmin, users, projects, onClose, onChange, onOpenProject,
}: {
  collection: ProjectCollection | null; // null 表示新建（仅管理员）
  isAdmin: boolean;
  users: User[];
  projects: Project[];
  onClose: () => void;
  onChange: () => void;
  onOpenProject?: (id: string) => void;
}) {
  const isNew = !collection;
  const [form, setForm] = useState<Form>({
    name: collection?.name ?? '', code: collection?.code ?? '', description: collection?.description ?? '',
    ownerId: collection?.ownerId ?? '', memberIds: [...(collection?.memberIds ?? [])],
    visibility: collection?.visibility ?? 'private', color: collection?.color ?? '#2563EB', sortOrder: collection?.sortOrder ?? 100,
  });
  const [linkId, setLinkId] = useState('');
  const [creatingProject, setCreatingProject] = useState(false);
  const [newProject, setNewProject] = useState({ name: '', codePrefix: '', description: '', visibility: 'private' as ProjectVisibility });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // 父级刷新后同步表单（只跟随集合身份与更新时间，不覆盖正在输入的内容）
  useEffect(() => {
    setForm({
      name: collection?.name ?? '', code: collection?.code ?? '', description: collection?.description ?? '',
      ownerId: collection?.ownerId ?? '', memberIds: [...(collection?.memberIds ?? [])],
      visibility: collection?.visibility ?? 'private', color: collection?.color ?? '#2563EB', sortOrder: collection?.sortOrder ?? 100,
    });
  }, [collection?.id, collection?.updatedAt]);
  const nameOf = (id: string) => users.find((u) => u.id === id)?.name ?? id;
  const canManage = isNew ? isAdmin : !!collection?.canManage;
  const canCreateProject = !isNew && !!collection?.canCreateProject;
  const linkedIds = new Set((collection?.projects ?? []).map((p) => p.id));
  const available = projects.filter((p) => !linkedIds.has(p.id));

  const run = async (fn: () => Promise<unknown>, close = true): Promise<boolean> => {
    setBusy(true); setError('');
    try { await fn(); onChange(); if (close) onClose(); return true; }
    catch (e) { setError(e instanceof Error ? e.message : '操作失败'); return false; }
    finally { setBusy(false); }
  };

  const save = () => {
    if (!form.name.trim()) { setError('合集名称必填'); return; }
    if (!form.ownerId) { setError('请指派部门负责人'); return; }
    if (isNew) {
      void run(() => api.post('/collections', {
        name: form.name.trim(), code: form.code.trim() || null, description: form.description,
        ownerId: form.ownerId, memberIds: form.memberIds, visibility: form.visibility,
        color: form.color || null, sortOrder: form.sortOrder,
      }));
    } else {
      const patch: Record<string, unknown> = {
        name: form.name.trim(), description: form.description,
        memberIds: form.memberIds, color: form.color || null, sortOrder: form.sortOrder,
      };
      if (isAdmin) {
        patch.code = form.code.trim() || null;
        patch.ownerId = form.ownerId;
        patch.visibility = form.visibility;
      }
      void run(() => api.patch(`/collections/${collection!.id}`, patch));
    }
  };

  const linkProject = async () => {
    if (!linkId) return;
    if (await run(() => api.post(`/collections/${collection!.id}/projects`, { projectId: linkId }), false)) setLinkId('');
  };

  const createProject = async () => {
    if (!newProject.name.trim() || !newProject.codePrefix.trim()) { setError('项目名称与编号前缀必填'); return; }
    const ok = await run(() => api.post(`/collections/${collection!.id}/projects`, {
      create: true, name: newProject.name.trim(), codePrefix: newProject.codePrefix.trim(),
      description: newProject.description, visibility: newProject.visibility,
    }), false);
    if (ok) { setNewProject({ name: '', codePrefix: '', description: '', visibility: 'private' }); setCreatingProject(false); }
  };

  const unlink = (projectId: string) => {
    void run(() => api.delete(`/collections/${collection!.id}/projects/${projectId}`), false);
  };

  const remove = () => {
    if (!collection) return;
    if (!window.confirm(`确认删除合集「${collection.name}」？仅解除项目归属，不会删除项目本身。`)) return;
    void run(() => api.delete(`/collections/${collection.id}`));
  };

  const toggleArchive = () => {
    if (!collection) return;
    if (!collection.archivedAt && !window.confirm(`确认归档合集「${collection.name}」？归档后仅可查看。`)) return;
    void run(() => api.patch(`/collections/${collection.id}`, {
      archivedAt: collection.archivedAt ? null : new Date().toISOString(),
    }));
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal collection-modal" role="dialog" aria-modal="true" aria-label="项目合集" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>{isNew ? '新建项目合集' : `项目合集 · ${collection!.name}`}</h3>
          <button onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">
          {error && <div className="inline-error">{error}</div>}
          {isNew ? <p className="collection-hint">仅管理员可新建合集并指派部门负责人；合集成员可在所属合集内新建项目，负责人还可维护项目归属。</p> : (
            <div className="collection-summary">
              <span>负责人 <b>{nameOf(collection!.ownerId)}</b></span>
              <span>可见范围 <b>{collection!.visibility === 'public' ? '公开' : '私密'}</b></span>
              <span>项目 <b>{collection!.summary?.projectCount ?? 0}</b></span>
              <span>进行中 <b>{collection!.summary?.activeCount ?? 0}</b></span>
              <span>已结项 <b>{collection!.summary?.closedCount ?? 0}</b></span>
              <span>我的待办 <b>{collection!.summary?.myOpen ?? 0}</b></span>
              <span>记录单 <b>{collection!.summary?.recordCount ?? 0}</b></span>
            </div>
          )}

          <div className="admin-form">
            <div className="form-grid-2">
              <label className="field"><span>合集名称</span>
                <input value={form.name} disabled={!canManage} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="如：技术服务部" /></label>
              <label className="field"><span>编码（选填）</span>
                <input value={form.code} disabled={!canManage || !isAdmin} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="如：TECH" /></label>
            </div>
            <label className="field"><span>描述</span>
              <input value={form.description} disabled={!canManage} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="选填" /></label>
            <div className="form-grid-2">
              <label className="field"><span>部门负责人</span>
                <select value={form.ownerId} disabled={!canManage || !isAdmin} onChange={(e) => setForm({ ...form, ownerId: e.target.value })}>
                  <option value="">请选择</option>
                  {users.map((u) => <option key={u.id} value={u.id}>{u.name}{u.role === 'admin' ? '（管理员）' : ''}</option>)}
                </select></label>
              <label className="field"><span>可见范围</span>
                <select value={form.visibility} disabled={!canManage || !isAdmin} onChange={(e) => setForm({ ...form, visibility: e.target.value as ProjectVisibility })}>
                  <option value="private">私密（负责人与成员可见）</option>
                  <option value="public">公开（所有登录用户可见）</option>
                </select></label>
            </div>
            <div className="form-grid-2">
              <label className="field"><span>标识色</span>
                <input type="color" value={form.color || '#2563EB'} disabled={!canManage} onChange={(e) => setForm({ ...form, color: e.target.value })} /></label>
              <label className="field"><span>排序</span>
                <input type="number" value={form.sortOrder} disabled={!canManage} onChange={(e) => setForm({ ...form, sortOrder: Number(e.target.value) || 0 })} /></label>
            </div>
            <label className="field"><span>合集成员（可查看该合集）</span></label>
            <div className="member-picker">
              {users.map((u) => (
                <label key={u.id} className="member-option">
                  <input type="checkbox" disabled={!canManage} checked={form.memberIds.includes(u.id) || form.ownerId === u.id}
                    onChange={(e) => setForm({
                      ...form,
                      memberIds: e.target.checked ? [...new Set([...form.memberIds, u.id])] : form.memberIds.filter((id) => id !== u.id),
                    })} />
                  {u.name}
                </label>
              ))}
            </div>
          </div>

          {!isNew && (canManage || canCreateProject) && (
            <div className="collection-manage">
              <h4>项目归属（多对多，一个项目可归入多个合集）</h4>
              <div className="collection-links">
                {collection!.projects?.length ? collection!.projects.map((p) => (
                  <div key={p.id} className="collection-link-row">
                    <button className="link" onClick={() => onOpenProject?.(p.id)}>{p.codePrefix} · {p.name}</button>
                    <span className={`vis-badge ${p.visibility === 'public' ? 'public' : 'private'}`}>{p.visibility === 'public' ? '公开' : '私密'}</span>
                    {p.status === 'CLOSED' && <span className="vis-badge closed">已结项</span>}
                    {canManage && <button className="danger small" disabled={busy} onClick={() => unlink(p.id)}>移出</button>}
                  </div>
                )) : <div className="empty small-empty">该合集暂无可见项目</div>}
              </div>
              <div className="collection-add-row">
                {canManage && <>
                  <select value={linkId} onChange={(e) => setLinkId(e.target.value)}>
                    <option value="">选择已有项目拉入…</option>
                    {available.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <button disabled={!linkId || busy} onClick={linkProject}>拉入项目</button>
                </>}
                {canCreateProject && <button onClick={() => setCreatingProject(!creatingProject)}>{creatingProject ? '收起' : '+ 在合集内新建项目'}</button>}
              </div>
              {creatingProject && canCreateProject && (
                <div className="admin-form collection-create-project">
                  <div className="form-grid-2">
                    <label className="field"><span>项目名称</span>
                      <input value={newProject.name} onChange={(e) => setNewProject({ ...newProject, name: e.target.value })} placeholder="如：季度审计" /></label>
                    <label className="field"><span>编号前缀</span>
                      <input value={newProject.codePrefix} onChange={(e) => setNewProject({ ...newProject, codePrefix: e.target.value.toUpperCase() })} placeholder="如：SJ" /></label>
                  </div>
                  <div className="form-grid-2">
                    <label className="field"><span>描述</span>
                      <input value={newProject.description} onChange={(e) => setNewProject({ ...newProject, description: e.target.value })} placeholder="选填" /></label>
                    <label className="field"><span>可见范围</span>
                      <select value={newProject.visibility} onChange={(e) => setNewProject({ ...newProject, visibility: e.target.value as ProjectVisibility })}>
                        <option value="private">私密</option>
                        <option value="public">公开</option>
                      </select></label>
                  </div>
                  <button className="primary small" disabled={busy} onClick={createProject}>创建并归入该合集</button>
                </div>
              )}
            </div>
          )}
        </div>
        <div className="modal-foot">
          {!isNew && isAdmin && (
            <>
              <button className="danger" disabled={busy} onClick={remove}>删除合集</button>
              <button disabled={busy} onClick={toggleArchive}>{collection!.archivedAt ? '取消归档' : '归档合集'}</button>
            </>
          )}
          <span className="foot-spacer" />
          <button onClick={onClose}>关闭</button>
          {canManage && <button className="primary" disabled={busy} onClick={save}>{isNew ? '创建合集' : '保存修改'}</button>}
        </div>
      </div>
    </div>
  );
}
