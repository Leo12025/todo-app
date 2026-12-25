import { useState } from 'react';
import { validateProjectPrefixFormat, normalizeProjectPrefix } from '@shared/projectPrefix';
import type { Project, ProjectVisibility, User } from '@shared/types';
import { api } from '../api';
import { ProjectPrefixField } from './ProjectPrefixField';

export interface ProjectFormPayload {
  name: string; codePrefix: string; description: string; memberIds: string[]; visibility: ProjectVisibility;
}

/** 项目新建/编辑弹窗：管理页与项目合集内新建项目共用，统一前缀格式、重名与可见性校验 */
export function ProjectDialog({ project, projects, users, meId, title, submitLabel, onSubmit, onClose, onSaved }: {
  project?: Project | null; projects: Project[]; users: User[]; meId?: string;
  title?: string; submitLabel?: string;
  onSubmit?: (payload: ProjectFormPayload) => Promise<unknown>;
  onClose: () => void; onSaved: () => void;
}) {
  const isEdit = !!project;
  const [form, setForm] = useState<ProjectFormPayload>({
    name: project?.name ?? '', codePrefix: project?.codePrefix ?? '', description: project?.description ?? '',
    memberIds: project ? [...project.memberIds] : (meId ? [meId] : []), visibility: project?.visibility ?? 'private',
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const prefixDisabled = isEdit && (project?.taskCount ?? 0) > 0;

  const save = async () => {
    if (busy) return;
    if (!form.name.trim()) { setError('项目名称必填'); return; }
    const prefixErr = validateProjectPrefixFormat(form.codePrefix);
    if (prefixErr) { setError(prefixErr); return; }
    const prefix = normalizeProjectPrefix(form.codePrefix);
    if (projects.some((p) => p.id !== project?.id && p.codePrefix.toUpperCase() === prefix)) {
      setError(`编号前缀 ${prefix} 已被其他项目使用，请更换`); return;
    }
    if (form.visibility === 'public' && project?.visibility !== 'public') {
      if (!window.confirm('确认将该项目设为公开？公开后，其他用户可能看到项目名称、任务标题、描述及相关信息。如果项目中包含敏感内容，请谨慎操作。')) return;
    }
    setBusy(true); setError('');
    try {
      const payload: ProjectFormPayload = { ...form, name: form.name.trim(), codePrefix: prefix };
      if (onSubmit) await onSubmit(payload);
      else if (isEdit) await api.patch(`/projects/${project!.id}`, payload);
      else await api.post('/projects', payload);
      onSaved(); onClose();
    } catch (e) { setError(e instanceof Error ? e.message : '保存失败'); }
    finally { setBusy(false); }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title ?? (isEdit ? '编辑项目' : '新建项目')}
        style={{ width: 'min(520px, 96vw)' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3>{title ?? (isEdit ? '编辑项目' : '新建项目')}</h3><button onClick={onClose}>✕</button></div>
        <div className="modal-body admin-form">
          {error && <div className="inline-error">{error}</div>}
          <label className="field"><span>项目名称</span>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="如：星河科技" /></label>
          <ProjectPrefixField name={form.name} value={form.codePrefix} projects={projects}
            excludeId={project?.id} disabled={prefixDisabled}
            onChange={(v) => setForm({ ...form, codePrefix: v })} />
          <label className="field"><span>描述</span>
            <input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="选填" /></label>
          <label className="field"><span>可见范围</span>
            <div className="vis-options">
              <label><input type="radio" name="project-vis" checked={form.visibility !== 'public'}
                onChange={() => setForm({ ...form, visibility: 'private' })} /> 私密（仅项目成员与管理员可见）</label>
              <label><input type="radio" name="project-vis" checked={form.visibility === 'public'}
                onChange={() => setForm({ ...form, visibility: 'public' })} /> 公开（所有登录用户可查看）</label>
            </div>
          </label>
          <label className="field"><span>项目成员</span></label>
          <div className="member-picker">
            {users.map((u) => (
              <label key={u.id} className="member-option">
                <input type="checkbox" checked={form.memberIds.includes(u.id)} onChange={(e) => setForm({
                  ...form,
                  memberIds: e.target.checked ? [...form.memberIds, u.id] : form.memberIds.filter((id) => id !== u.id),
                })} />
                {u.name}
              </label>
            ))}
          </div>
        </div>
        <div className="modal-foot">
          <button onClick={onClose}>取消</button>
          <button className="primary" disabled={busy} onClick={() => void save()}>
            {busy ? '保存中…' : (submitLabel ?? (isEdit ? '保存修改' : '创建项目'))}
          </button>
        </div>
      </div>
    </div>
  );
}
