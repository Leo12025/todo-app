import type { Project, User } from '@shared/types';

// 项目中心：进入「项目任务」后先列出我参与的项目，再点进对应项目
export function ProjectHubPage({
  projects, users, meId, onOpen, onBack,
}: {
  projects: Project[];
  users: User[];
  meId: string;
  onOpen: (id: string) => void;
  onBack: () => void;
}) {
  const mine = projects.filter((p) => p.memberIds.includes(meId));
  const name = (id: string) => users.find((u) => u.id === id)?.name ?? id;

  return (
    <div className="page hub-page">
      <div className="hub-head">
        <div>
          <h1>项目任务</h1>
          <p>你参与 {mine.length} 个项目，选择一个进入任务列表</p>
        </div>
        <button onClick={onBack}>返回工作台</button>
      </div>

      {mine.length === 0 ? (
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
                  <span className="hub-arrow">›</span>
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
