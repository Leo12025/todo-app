import { useEffect, useState } from 'react';
import type { Project, Tag, TagGroup, Task, User } from '@shared/types';
import { api } from '../api';
import { TagPicker } from '../components/TagPicker';

type GlobalTask = Task & { projectName: string; projectVisibility?: string };

// 项目中心：先列出我参与的项目，也支持按标签跨项目聚合筛选
export function ProjectHubPage({
  projects, users, meId, tagGroups, tags, onOpen, onOpenTask, onBack,
}: {
  projects: Project[];
  users: User[];
  meId: string;
  tagGroups: TagGroup[];
  tags: Tag[];
  onOpen: (id: string) => void;
  onOpenTask: (taskId: string) => void;
  onBack: () => void;
}) {
  const mine = projects.filter((p) => p.memberIds.includes(meId) || p.visibility === 'public');
  const name = (id: string) => users.find((u) => u.id === id)?.name ?? id;
  const [filterOpen, setFilterOpen] = useState(false);
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [globalTasks, setGlobalTasks] = useState<GlobalTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!tagIds.length) { setGlobalTasks([]); return; }
    let alive = true;
    setLoading(true);
    api.get<GlobalTask[]>(`/global-tasks?tagIds=${tagIds.join(',')}`)
      .then((list) => { if (alive) { setGlobalTasks(list); setError(''); } })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : '加载失败'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [tagIds]);

  return (
    <div className="page hub-page">
      <div className="hub-head">
        <div>
          <h1>项目任务</h1>
          <p>你参与 {mine.length} 个项目，选择一个进入任务列表；也可按标签跨项目筛选</p>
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
            {error && <div className="inline-error">{error}</div>}
            {!loading && !error && globalTasks.length === 0 ? <div className="empty">没有符合标签条件的可见任务</div> : (
              <div className="global-task-list">
                {globalTasks.map((t) => (
                  <button key={t.id} className="global-task-row" onClick={() => onOpenTask(t.id)}>
                    <span className="g-code">{t.code}</span>
                    <span className="g-title">{t.title}</span>
                    <span className="g-project">{t.projectName}</span>
                    <span className="g-status">{t.status === 'DONE' ? '已完成' : t.status === 'IN_PROGRESS' ? '进行中' : '待开始'}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : mine.length === 0 ? (
        <div className="page-card"><div className="empty">你还没有参与任何项目，请联系管理员添加</div></div>
      ) : (
        <div className="hub-grid">
          {mine.map((p) => {
            const myTotal = (p.myOpen ?? 0) + (p.myDone ?? 0);
            const rate = myTotal ? Math.round((p.myDone ?? 0) / myTotal * 100) : 0;
            return (
              <button key={p.id} className="hub-card" onClick={() => onOpen(p.id)}>
                <div className="hub-card-top">
                  <span className="hub-code">{p.codePrefix}</span>
                  <span className="hub-badges">
                    <span className={`vis-badge ${p.visibility === 'public' ? 'public' : 'private'}`}>{p.visibility === 'public' ? '公开' : '私密'}</span>
                    {p.status === 'CLOSED' && <span className="vis-badge closed">已结项</span>}
                    <span className="hub-arrow">›</span>
                  </span>
                </div>
                <h2>{p.name}</h2>
                <p className="hub-desc">{p.description || '暂无项目描述'}</p>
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
          })}
        </div>
      )}
    </div>
  );
}
