import { useEffect, useState } from 'react';
import type { Project, ProjectCollection, ProjectPermissionRole, Tag, TagGroup, Task, User } from '@shared/types';
import { api } from '../api';
import { LoadingSkeleton, RetryPanel } from '../components/States';
import { TagPicker } from '../components/TagPicker';
import { CollectionDialog } from '../components/CollectionDialog';
import { STATUS_LABEL } from '../components/StatusSwitcher';

type GlobalTask = Task & { projectName: string; projectVisibility?: string };
type PermissionFilter = 'all' | 'task' | 'manage' | 'readonly';

const ROLE_LABEL: Record<ProjectPermissionRole, string> = {
  admin: '管理员', owner: '项目负责人', member: '项目成员', collectionOwner: '合集负责人', viewer: '公开可见',
};
const PERMISSION_FILTERS: { key: PermissionFilter; label: string }[] = [
  { key: 'all', label: '全部' }, { key: 'task', label: '可操作任务' },
  { key: 'manage', label: '可管理项目' }, { key: 'readonly', label: '仅查看' },
];

// 项目中心：先列出我参与的项目，一层「项目合集」分组用于部门归档，也支持按标签跨项目聚合筛选
export function ProjectHubPage({
  projects, collections, users, meId, isAdmin, tagGroups, tags, onOpen, onOpenTask, onBack, onChange,
}: {
  projects: Project[];
  collections: ProjectCollection[];
  users: User[];
  meId: string;
  isAdmin: boolean;
  tagGroups: TagGroup[];
  tags: Tag[];
  onOpen: (id: string) => void;
  onOpenTask: (taskId: string) => void;
  onBack: () => void;
  onChange: () => void;
}) {
  // 服务端已按可见性过滤，前端不再二次收窄（合集负责人/项目所有者也需看到自己有权的项目）
  const mine = projects;
  const name = (id: string) => users.find((u) => u.id === id)?.name ?? id;
  const writable = mine.filter((p) => p.myPermission?.canWriteTasks);
  const manageable = mine.filter((p) => p.myPermission?.canEditProject);
  const readonly = mine.filter((p) => !p.myPermission?.canWriteTasks);
  const [view, setView] = useState<'all' | 'grouped' | 'permissions'>(collections.length ? 'grouped' : 'all');
  const [activeCollectionId, setActiveCollectionId] = useState('');
  const [permFilter, setPermFilter] = useState<PermissionFilter>('all');
  useEffect(() => {
    if (activeCollectionId && !collections.some((c) => c.id === activeCollectionId)) setActiveCollectionId('');
  }, [collections, activeCollectionId]);
  const [dialog, setDialog] = useState<ProjectCollection | null | undefined>(undefined);
  const [filterOpen, setFilterOpen] = useState(false);
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [globalTasks, setGlobalTasks] = useState<GlobalTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [nonce, setNonce] = useState(0);
  const permissionShown = mine.filter((p) => {
    if (permFilter === 'task') return !!p.myPermission?.canWriteTasks;
    if (permFilter === 'manage') return !!p.myPermission?.canEditProject;
    if (permFilter === 'readonly') return !p.myPermission?.canWriteTasks;
    return true;
  });

  useEffect(() => {
    if (!tagIds.length) { setGlobalTasks([]); return; }
    let alive = true;
    setLoading(true);
    api.get<GlobalTask[]>(`/global-tasks?tagIds=${tagIds.join(',')}`)
      .then((list) => { if (alive) { setGlobalTasks(list); setError(''); } })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : '加载失败'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [tagIds, nonce]);

  const renderCard = (p: Project) => {
    const myTotal = (p.myOpen ?? 0) + (p.myDone ?? 0);
    const rate = myTotal ? Math.round((p.myDone ?? 0) / myTotal * 100) : 0;
    const perm = p.myPermission;
    return (
      <button key={p.id} className="hub-card" onClick={() => onOpen(p.id)}>
        <div className="hub-card-top">
          <span className="hub-code">{p.codePrefix}</span>
          <span className="hub-badges">
            {perm && <span className={`hub-perm${perm.canWriteTasks ? ' write' : ' readonly'}`}>
              {perm.canWriteTasks ? '可操作任务' : perm.readOnlyReason === 'closed' ? '已结项·只读' : '仅查看'}</span>}
            <span className={`vis-badge ${p.visibility === 'public' ? 'public' : 'private'}`}>{p.visibility === 'public' ? '公开' : '私密'}</span>
            {p.status === 'CLOSED' && <span className="vis-badge closed">已结项</span>}
            <span className="hub-arrow">›</span>
          </span>
        </div>
        <h2>{p.name}</h2>
        <p className="hub-desc">{p.description || '暂无项目描述'}</p>
        {!!p.collections?.length && <div className="hub-collection-tags">
          {p.collections.map((c) => <span key={c.id} className="collection-mini-tag">{c.name}</span>)}
        </div>}
        <div className="hub-stats">
          <span>我的待办 <b>{p.myOpen ?? 0}</b></span>
          <span className={p.myOverdue ? 'hub-warn' : ''}>已逾期 <b>{p.myOverdue ?? 0}</b></span>
          <span>共 {p.taskCount ?? 0} 条</span>
        </div>
        <div className="ov-progress"><i style={{ width: `${rate}%` }} /></div>
        <div className="hub-foot">
          <div className="hub-avatars">{p.memberIds.slice(0, 4).map((id) => <span key={id} title={name(id)}>{name(id).slice(0, 1)}</span>)}</div>
          {p.memberCount ?? p.memberIds.length} 位成员 · 我的完成率 {rate}%
        </div>
      </button>
    );
  };

  const linkedIds = new Set(collections.flatMap((c) => (c.projects ?? []).map((p) => p.id)));
  const ungrouped = mine.filter((p) => !linkedIds.has(p.id));
  const shownCollections = activeCollectionId ? collections.filter((c) => c.id === activeCollectionId) : collections;

  return (
    <div className="page hub-page">
      <div className="hub-head">
        <div>
          <h1>项目任务</h1>
          <p>{view === 'permissions'
            ? '查看你在每个可见项目上的权限来源与可操作范围，权限由项目可见性、项目成员与合集负责人身份自动派生'
            : `你可见 ${mine.length} 个项目（${writable.length} 个可操作任务${readonly.length ? `、${readonly.length} 个仅查看` : ''}），选择一个进入任务列表；也可按项目合集或标签跨项目筛选`}</p>
        </div>
        <div className="hub-head-actions">
          <div className="popover-wrap">
            <button className={tagIds.length ? 'primary' : ''} onClick={() => setFilterOpen(!filterOpen)}>
              标签聚合{tagIds.length ? ` (${tagIds.length})` : ''}
            </button>
            {filterOpen && <div className="tag-filter-popover">
              <TagPicker groups={tagGroups} tags={tags} selectedIds={tagIds} onChange={setTagIds} />
              <div className="tag-picker-foot"><button className="primary" onClick={() => setFilterOpen(false)}>完成</button></div>
            </div>}
          </div>
          <button onClick={onBack}>返回工作台</button>
        </div>
      </div>

      {tagIds.length > 0 ? (
        <div className="page-card">
          <div className="page-card-head"><h2>跨项目标签聚合 {loading ? '…' : `(${globalTasks.length})`}</h2>
            <button onClick={() => setTagIds([])}>清除标签筛选</button></div>
          <div className="page-card-body">
            {error && <RetryPanel message={error} onRetry={() => setNonce((n) => n + 1)} busy={loading} />}
            {loading && <LoadingSkeleton lines={3} label="跨项目任务加载中" />}
            {!loading && !error && globalTasks.length === 0 ? <div className="empty">没有符合标签条件的可见任务</div> : (
              <div className="global-task-list">
                {globalTasks.map((t) => (
                  <button key={t.id} className="global-task-row" onClick={() => onOpenTask(t.id)}>
                    <span className="g-code">{t.code}</span>
                    <span className="g-title">{t.title}</span>
                    <span className="g-project">{t.projectName}</span>
                    <span className="g-status">{STATUS_LABEL[t.status] ?? t.status}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="hub-toolbar">
            <div className="hub-view-switch">
              <button className={view === 'all' ? 'active' : ''} onClick={() => setView('all')}>全部项目</button>
              <button className={view === 'grouped' ? 'active' : ''} onClick={() => setView('grouped')}>按合集分组{collections.length ? ` (${collections.length})` : ''}</button>
              <button className={view === 'permissions' ? 'active' : ''} onClick={() => setView('permissions')}>项目与权限</button>
            </div>
            {isAdmin && <button className="primary small" onClick={() => setDialog(null)}>+ 新建合集</button>}
          </div>

          {view === 'grouped' && collections.length > 0 && (
            <div className="collection-chips">
              <button className={!activeCollectionId ? 'active' : ''} onClick={() => setActiveCollectionId('')}>全部合集</button>
              {collections.map((c) => (
                <button key={c.id} className={activeCollectionId === c.id ? 'active' : ''} onClick={() => setActiveCollectionId(c.id)}>
                  <i style={{ background: c.color || '#2563EB' }} />
                  {c.name}
                  <span>{c.summary?.projectCount ?? 0}</span>
                </button>
              ))}
            </div>
          )}

          {view === 'permissions' ? (
            <div className="page-card perm-card">
              <div className="page-card-head"><h2>我的项目与权限</h2><span className="home-head-hint">仅展示你可见的项目</span></div>
              <div className="page-card-body">
                <div className="perm-summary">
                  <span>可见项目 <b>{mine.length}</b></span>
                  <span>可操作任务 <b>{writable.length}</b></span>
                  <span>仅查看 <b>{readonly.length}</b></span>
                  <span>可管理项目设置 <b>{manageable.length}</b></span>
                </div>
                <div className="perm-filters">
                  {PERMISSION_FILTERS.map((f) => <button key={f.key} className={permFilter === f.key ? 'active' : ''}
                    onClick={() => setPermFilter(f.key)}>{f.label}</button>)}
                </div>
                {permissionShown.length === 0 ? <div className="empty">没有符合条件的项目</div> : (
                  <div className="perm-list">
                    {permissionShown.map((p) => {
                      const perm = p.myPermission;
                      return <div key={p.id} className="perm-row">
                        <div className="perm-main">
                          <strong>{p.name}
                            <span className={`vis-badge ${p.visibility === 'public' ? 'public' : 'private'}`}>{p.visibility === 'public' ? '公开' : '私密'}</span>
                            {p.status === 'CLOSED' && <span className="vis-badge closed">已结项</span>}
                          </strong>
                          <small>编号前缀 {p.codePrefix} · {p.taskCount ?? 0} 条任务
                            {!!perm?.viaCollections.length && ` · 权限来源：${perm.viaCollections.join('、')}`}
                            {perm?.readOnlyReason === 'closed' && ' · 已结项，全部只读'}
                            {perm?.readOnlyReason === 'public' && ' · 公开项目，非成员仅可查看'}
                          </small>
                        </div>
                        <span className={`perm-role ${perm?.role ?? 'viewer'}`}>{ROLE_LABEL[perm?.role ?? 'viewer']}</span>
                        <div className="perm-caps">
                          <span className="on">查看</span>
                          <span className={perm?.canWriteTasks ? 'on' : ''}>操作任务</span>
                          <span className={perm?.canEditProject ? 'on' : ''}>项目设置</span>
                        </div>
                        <button onClick={() => onOpen(p.id)}>进入项目</button>
                      </div>;
                    })}
                  </div>
                )}
                <div className="perm-note">项目成员可操作任务；项目负责人或管理员可改项目设置与成员；合集负责人因负责的合集获得其内项目的查看与任务操作权，但不能修改项目设置；公开项目非成员与已结项项目只读。</div>
              </div>
            </div>
          ) : view === 'grouped' ? (
            collections.length === 0 ? (
              <div className="page-card"><div className="empty">暂无项目合集。{isAdmin ? '点击「新建合集」按部门归纳项目。' : '请联系管理员按部门建立合集。'}</div></div>
            ) : (
              <div className="collection-groups">
                {shownCollections.map((c) => (
                  <section key={c.id} className="collection-group">
                    <div className="collection-group-head">
                      <div className="collection-group-title">
                        <i className="collection-dot" style={{ background: c.color || '#2563EB' }} />
                        <h2>{c.name}</h2>
                        <span className={`vis-badge ${c.visibility === 'public' ? 'public' : 'private'}`}>{c.visibility === 'public' ? '公开' : '私密'}</span>
                      </div>
                      <div className="collection-group-meta">
                        <span>负责人 {name(c.ownerId)}</span>
                        <span>项目 {c.summary?.projectCount ?? 0}</span>
                        <span>进行中 {c.summary?.activeCount ?? 0}</span>
                        <span>已结项 {c.summary?.closedCount ?? 0}</span>
                        <span>我的待办 {c.summary?.myOpen ?? 0}</span>
                        {!!c.summary?.myOverdue && <span className="hub-warn">逾期 {c.summary.myOverdue}</span>}
                        {!!c.summary?.recordCount && <span>记录单 {c.summary.recordCount}</span>}
                        {c.canManage && <button className="small" onClick={() => setDialog(c)}>管理合集</button>}
                      </div>
                    </div>
                    {c.projects?.length ? <div className="hub-grid">{c.projects.map(renderCard)}</div>
                      : <div className="empty small-empty">该合集暂无你可见的项目</div>}
                  </section>
                ))}
                {!activeCollectionId && ungrouped.length > 0 && (
                  <section className="collection-group">
                    <div className="collection-group-head">
                      <div className="collection-group-title"><h2>未归集项目</h2></div>
                      <div className="collection-group-meta"><span>{ungrouped.length} 个项目</span></div>
                    </div>
                    <div className="hub-grid">{ungrouped.map(renderCard)}</div>
                  </section>
                )}
              </div>
            )
          ) : mine.length === 0 ? (
            <div className="page-card"><div className="empty">你还没有可见的项目，请联系管理员添加</div></div>
          ) : (
            <div className="hub-grid">{mine.map(renderCard)}</div>
          )}
        </>
      )}

      {dialog !== undefined && <CollectionDialog
        collection={dialog} isAdmin={isAdmin} users={users} projects={projects}
        onClose={() => setDialog(undefined)} onChange={onChange}
        onOpenProject={(id) => { setDialog(undefined); onOpen(id); }}
      />}
    </div>
  );
}
