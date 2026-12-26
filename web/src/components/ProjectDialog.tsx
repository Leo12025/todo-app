import { useId, useRef, useState } from 'react';
import { useFocusTrap } from './a11y';
import { validateProjectPrefixFormat, normalizeProjectPrefix } from '@shared/projectPrefix';
import type { Project, ProjectVisibility, User } from '@shared/types';
import { api } from '../api';
import { ProjectPrefixField } from './ProjectPrefixField';

export interface ProjectFormPayload {
  name: string; codePrefix: string; description: string; memberIds: string[]; visibility: ProjectVisibility;
  ownerId?: string;
}

/** 项目新建/编辑弹窗：管理页、项目合集内新建、项目内「项目设置」共用；编辑时编号前缀只读 */
export function ProjectDialog({ project, projects, users, meId, mode = 'full', canManageOwner = true,
  title, submitLabel, onSubmit, onClose, onSaved }: {
  project?: Project | null; projects: Project[]; users: User[]; meId?: string;
  mode?: 'full' | 'settings'; canManageOwner?: boolean;
  title?: string; submitLabel?: string;
  onSubmit?: (payload: ProjectFormPayload) => Promise<unknown>;
  onClose: () => void; onSaved: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true, onClose);
  const isEdit = !!project;
  const isSettings = mode === 'settings';
  const [form, setForm] = useState<ProjectFormPayload>({
    name: project?.name ?? '', codePrefix: project?.codePrefix ?? '', description: project?.description ?? '',
    memberIds: project ? [...project.memberIds] : (meId ? [meId] : []), visibility: project?.visibility ?? 'private',
    ownerId: project?.ownerId ?? meId ?? '',
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (busy) return;
    if (!form.name.trim()) { setError('项目名称必填'); return; }
    if (!isEdit && !isSettings) {
      const prefixErr = validateProjectPrefixFormat(form.codePrefix);
      if (prefixErr) { setError(prefixErr); return; }
      const prefix = normalizeProjectPrefix(form.codePrefix);
      if (projects.some((p) => p.codePrefix.toUpperCase() === prefix)) {
        setError(`编号前缀 ${prefix} 已被其他项目使用，请更换`); return;
      }
    }
    if (!isSettings && form.visibility === 'public' && project?.visibility !== 'public') {
      if (!window.confirm('确认将该项目设为公开？公开后，其他用户可能看到项目名称、任务标题、描述及相关信息。如果项目中包含敏感内容，请谨慎操作。')) return;
    }
    setBusy(true); setError('');
    try {
      const payload: ProjectFormPayload = {
        ...form, name: form.name.trim(),
        codePrefix: isEdit ? project!.codePrefix : normalizeProjectPrefix(form.codePrefix),
      };
      if (onSubmit) await onSubmit(payload);
      else if (isSettings) {
        // 仅提交名称、负责人、描述；编号前缀不可修改
        await api.patch(`/projects/${project!.id}`, {
          name: payload.name, description: payload.description,
          ...(canManageOwner && payload.ownerId ? { ownerId: payload.ownerId } : {}),
        });
      } else if (isEdit) {
        const { codePrefix, ...rest } = payload;
        void codePrefix;
        await api.patch(`/projects/${project!.id}`, rest);
      } else await api.post('/projects', payload);
      onSaved(); onClose();
    } catch (e) { setError(e instanceof Error ? e.message : '保存失败'); }
    finally { setBusy(false); }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId}
        style={{ width: 'min(520px, 96vw)' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3 id={titleId}>{title ?? (isEdit ? '编辑项目' : '新建项目')}</h3><button onClick={onClose}>✕</button></div>
        <div className="modal-body admin-form">
          {error && <div className="inline-error">{error}</div>}
          <label className="field"><span>项目名称</span>
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="如：星河科技" /></label>
          <ProjectPrefixField name={form.name} value={form.codePrefix} projects={projects}
            excludeId={project?.id} disabled={isEdit}
            onChange={(v) => setForm({ ...form, codePrefix: v })} />
          {isEdit && <label className="field"><span>项目负责人</span>
            <select value={form.ownerId} disabled={!canManageOwner} onChange={(e) => setForm({ ...form, ownerId: e.target.value })}>
              {users.map((u) => <option key={u.id} value={u.id}>{u.name}{u.role === 'admin' ? '（管理员）' : ''}</option>)}
            </select>
            {!canManageOwner && <small>仅管理员或当前项目负责人可变更负责人</small>}
          </label>}
          <label className="field"><span>描述</span>
            <textarea rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="选填" /></label>
          {!isSettings && !isEdit && <>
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
          </>}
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
