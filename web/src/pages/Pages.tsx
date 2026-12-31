import { useEffect, useRef, useState } from 'react';
import type { UnreadSummary, User, Project } from '@shared/types';
import { formatChinaTime } from '@shared/timezone';
import { api } from '../api';
import { divButton } from '../components/a11y';
import { LoadingSkeleton, RetryPanel } from '../components/States';
import { RelatedEvents } from '../components/CalendarTimeline';
import { PageShell } from '../components/PageShell';

type InboxItem = {
  id: string; userId: string; type: string; taskId?: string; conversationId?: string;
  payload: Record<string, string>; isRead: boolean; createdAt: string;
};
type ActivityItem = {
  id: string; taskId?: string; projectId?: string; actorId: string; type: string;
  payload: Record<string, unknown>; createdAt: string;
};
type UserLite = Pick<User, 'id' | 'name'>;
const DEFAULT_STATUS_COLORS: Record<string, string> = { TODO: '#94A3B8', IN_PROGRESS: '#EAB308', DONE: '#22C55E' };
const statusColor = (s: { key: string; color?: string }) =>
  /^#[0-9A-Fa-f]{6}$/.test(s.color ?? '') ? s.color! : (DEFAULT_STATUS_COLORS[s.key] ?? '#94A3B8');

const time = (iso: string) => formatChinaTime(iso, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function Card({ title, actions, children }: { title: string; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="page-card">
      <div className="page-card-head"><h2>{title}</h2>{actions}</div>
      <div className="page-card-body">{children}</div>
    </div>
  );
}

export function InboxPage({ users, onOpenTask, onOpenConversation, onChanged, embedded }: {
  users: UserLite[]; onOpenTask: (id: string) => void;
  onOpenConversation?: (id: string) => void; onChanged?: () => void; embedded?: boolean;
}) {
  const [items, setItems] = useState<InboxItem[]>([]);
  const [filter, setFilter] = useState<'ALL' | 'UNREAD'>('ALL');
  const filterDecided = useRef(false);
  const prevUnread = useRef(0);
  const [markAllBusy, setMarkAllBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    setLoading(true); setLoadError('');
    api.get<InboxItem[]>('/inbox').then((list) => {
      setItems(list);
      // 首次进入按未读数落位：有未读直接进「未读」，没有则进「全部」看历史
      if (!filterDecided.current) {
        filterDecided.current = true;
        prevUnread.current = list.filter((i) => !i.isRead).length;
        if (prevUnread.current > 0) setFilter('UNREAD');
      }
    }).catch((e) => setLoadError(e instanceof Error ? e.message : '收件箱加载失败'))
      .finally(() => setLoading(false));
  }, [nonce]);
  useEffect(() => {
    const n = items.filter((i) => !i.isRead).length;
    // 未读清零后自动回「全部」，不覆盖用户手动切到空「未读」视图的选择
    if (filter === 'UNREAD' && prevUnread.current > 0 && n === 0) setFilter('ALL');
    prevUnread.current = n;
  }, [items, filter]);
  const name = (id: string) => users.find((u) => u.id === id)?.name ?? id;
  const label: Record<string, string> = {
    ASSIGNED: '指派给你', STATUS_CHANGED: '状态更新', COMMENTED: '新留言',
    DIRECT_MESSAGE: '私信提醒', MENTIONED: '消息提醒', DUE_SOON: '即将到期', OVERDUE: '已逾期',
  };
  const unreadCount = items.filter((i) => !i.isRead).length;
  const noticeUnread = items.filter((i) => !i.conversationId && !i.isRead).length;
  const shown = items.filter((i) => filter === 'ALL' || !i.isRead);
  const titleOf = (i: InboxItem) => {
    const base = i.payload.title ?? i.payload.content ?? '任务动态';
    return i.conversationId && i.payload.senderId ? `${name(i.payload.senderId)}：${i.payload.content ?? base}` : base;
  };
  const open = (i: InboxItem) => {
    // 会话提醒直达对应会话，任务通知仍跳任务详情
    if (i.conversationId && onOpenConversation) onOpenConversation(i.conversationId);
    else if (i.taskId) onOpenTask(i.taskId);
    api.patch(`/inbox/${i.id}/read`, {}).then(() => {
      setItems((xs) => xs.map((x) => x.id === i.id ? { ...x, isRead: true } : x));
      onChanged?.();
    }).catch((e) => setError(e instanceof Error ? e.message : '标记已读失败'));
  };
  const markAllRead = async () => {
    if (markAllBusy || !noticeUnread) return;
    setMarkAllBusy(true); setError('');
    try {
      await api.post('/inbox/read-all', {});
      setItems((xs) => xs.map((x) => x.conversationId ? x : { ...x, isRead: true }));
      onChanged?.();
    } catch (e) { setError(e instanceof Error ? e.message : '操作失败'); }
    finally { setMarkAllBusy(false); }
  };
  const card = (
      <Card title="收件箱" actions={<div className="toolbar"><button className={filter === 'ALL' ? 'on' : ''} onClick={() => setFilter('ALL')}>全部</button><button className={filter === 'UNREAD' ? 'on' : ''} onClick={() => setFilter('UNREAD')}>未读 {unreadCount}</button></div>}>
        {filter === 'UNREAD' && unreadCount > 0 && (
          <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
            <span className="home-head-hint">共 {unreadCount} 条未读消息{unreadCount > noticeUnread ? `（含 ${unreadCount - noticeUnread} 条会话提醒，请在会话中查看）` : ''}</span>
            <button className="primary small" disabled={markAllBusy || !noticeUnread} onClick={markAllRead}>{markAllBusy ? '处理中…' : '一键全部已读（通知）'}</button>
          </div>
        )}
        {error && <div className="inline-error">{error}</div>}
        {loadError && <RetryPanel message={loadError} onRetry={() => setNonce((n) => n + 1)} busy={loading} />}
        {loading && items.length === 0 && <LoadingSkeleton lines={3} label="收件箱加载中" />}
        {shown.length === 0 ? <div className="empty">{filter === 'UNREAD' ? '暂无未读消息' : '暂无消息'}</div> : shown.map((i) => (
          <div key={i.id} className={`list-item${i.isRead ? '' : ' unread'}`}
            {...divButton(() => open(i), `查看消息 ${titleOf(i)}`)}>
            <span className={`badge badge-${i.type.toLowerCase()}`}>{label[i.type] ?? i.type}</span>
            <div className="list-item-main"><strong>{titleOf(i)}</strong><small>{i.payload.code ?? ''}{i.payload.to ? ` · 状态 ${i.payload.to}` : ''}{i.payload.calendarLabel ? ` · 关联日程 ${i.payload.calendarLabel}` : ''}</small></div>
            <time>{time(i.createdAt)}</time>
          </div>
        ))}
      </Card>
  );
  return embedded ? <>{card}</> : <div className="page">{card}</div>;
}

export function ActivitiesPage({ users, projects }: { users: UserLite[]; projects: Project[] }) {
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [projectId, setProjectId] = useState('');
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    setLoading(true); setLoadError('');
    api.get<ActivityItem[]>('/activities').then(setItems)
      .catch((e) => setLoadError(e instanceof Error ? e.message : '操作记录加载失败'))
      .finally(() => setLoading(false));
  }, [nonce]);
  const name = (id: string) => users.find((u) => u.id === id)?.name ?? id;
  const desc = (a: ActivityItem) => {
    const p = a.payload;
    switch (a.type) {
      case 'STATUS_CHANGED': return `将状态从 ${p.from} 改为 ${p.to}`;
      case 'ASSIGNEE_CHANGED': return `将负责人改为 ${name(String(p.to ?? ''))}`;
      case 'COMMENT_ADDED': return `留言：${String(p.content)}`;
      case 'TASK_CREATED': return `创建任务 ${String(p.code)} · ${String(p.title ?? '')}`;
      case 'ATTACHMENT_ADDED': return `上传附件 ${String(p.fileName)}`;
      case 'DUE_DATE_CHANGED': return `调整截止日期`;
      case 'CONFIG_CHANGED': return '修改了系统配置';
      default: return a.type;
    }
  };
  const shown = items.filter((a) => !projectId || a.projectId === projectId);
  return (
    <PageShell title="操作记录" subtitle="项目任务变更与系统操作审计"
      actions={<select className="mini-select" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
        <option value="">全部项目</option>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>}>
      <div className="page-card">
        <div className="page-card-body">
          {loadError && <RetryPanel message={loadError} onRetry={() => setNonce((n) => n + 1)} busy={loading} />}
          {loading && items.length === 0 && <LoadingSkeleton lines={3} label="操作记录加载中" />}
          {shown.length === 0 ? <div className="empty">暂无记录</div> : shown.map((a) => (
            <div key={a.id} className="list-item"><div className="avatar sm">{name(a.actorId).slice(0, 1)}</div><div className="list-item-main"><strong>{name(a.actorId)}</strong> {desc(a)}<small>{projects.find((p) => p.id === a.projectId)?.name ?? ''}</small></div><time>{time(a.createdAt)}</time></div>
          ))}
        </div>
      </div>
    </PageShell>
  );
}

type Conversation = { id: string; type: 'DIRECT' | 'GROUP'; name?: string; memberIds: string[]; lastMessage: string; unread: number; lastMessageAt: string };
type ChatMessage = { id: string; conversationId: string; senderId: string; content: string; createdAt: string };

export function MessagesPage({ users, meId, initialConversationId, onChanged, embedded }: {
  users: UserLite[]; meId: string; initialConversationId?: string;
  onChanged?: () => void; embedded?: boolean;
}) {
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [active, setActive] = useState<string>('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [newOpen, setNewOpen] = useState(false);
  const [newType, setNewType] = useState<'DIRECT' | 'GROUP'>('DIRECT');
  const [newMember, setNewMember] = useState('');
  const [newName, setNewName] = useState('');
  // 手机端会话列表与聊天窗口互斥显示，平板/桌面保持双栏
  const [mobileChat, setMobileChat] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const name = (id: string) => users.find((u) => u.id === id)?.name ?? id;

  // 从收件箱/工作台跳转过来时按 ?conversation= 选中会话，会话不存在则回落到第一条
  const loadConvs = () => api.get<Conversation[]>('/conversations').then((cs) => {
    setConvs(cs);
    const wanted = initialConversationId && cs.some((c) => c.id === initialConversationId) ? initialConversationId : '';
    setActive((cur) => wanted || (cur && cs.some((c) => c.id === cur) ? cur : (cs[0]?.id ?? '')));
    if (wanted) setMobileChat(true);
  });
  const reload = () => { setLoadError(''); setLoading(true); setNonce((n) => n + 1); };
  useEffect(() => {
    loadConvs().catch((e) => setLoadError(e instanceof Error ? e.message : '会话加载失败'))
      .finally(() => setLoading(false));
  }, [nonce]);
  useEffect(() => {
    if (active) {
      api.get<ChatMessage[]>(`/conversations/${active}/messages`).then(setMessages)
        .catch((e) => { setMessages([]); setLoadError(e instanceof Error ? e.message : '消息加载失败'); });
      api.patch(`/conversations/${active}/read`, {}).then(loadConvs).then(() => onChanged?.())
        .catch((e) => setLoadError(e instanceof Error ? e.message : '标记会话已读失败'));
    }
  }, [active]);

  const send = async () => {
    if (!draft.trim() || !active) return;
    const text = draft.trim(); setDraft('');
    const temp: ChatMessage = { id: `tmp-${Date.now()}`, conversationId: active, senderId: meId, content: text, createdAt: new Date().toISOString() };
    setMessages((ms) => [...ms, temp]);
    try {
      const saved = await api.post<ChatMessage>(`/conversations/${active}/messages`, { content: text });
      setMessages((ms) => ms.map((m) => m.id === temp.id ? saved : m));
      loadConvs();
    } catch { setMessages((ms) => ms.filter((m) => m.id !== temp.id)); setDraft(text); }
  };

  const create = async () => {
    if (!newMember) return;
    try {
      const c = await api.post<Conversation>('/conversations', {
        type: newType, name: newType === 'GROUP' ? newName || '新群聊' : undefined,
        memberIds: [newMember, ...(newType === 'GROUP' ? users.filter((u) => u.id !== meId && u.id !== newMember).map((u) => u.id) : [])],
      });
      setNewOpen(false); setActive(c.id); setMobileChat(true); loadConvs();
    } catch { /* ignore */ }
  };

  const current = convs.find((c) => c.id === active);
  return (
    <div className={`${embedded ? '' : 'page '}messages-page${mobileChat && current ? ' chat-open' : ''}`}>
      <div className="msg-sidebar">
        <div className="msg-side-head"><strong>消息</strong><button onClick={() => setNewOpen(!newOpen)}>+ 新建</button></div>
        {newOpen && <div className="new-conv">
          <div className="toolbar"><button className={newType === 'DIRECT' ? 'on' : ''} onClick={() => setNewType('DIRECT')}>一对一</button><button className={newType === 'GROUP' ? 'on' : ''} onClick={() => setNewType('GROUP')}>群聊</button></div>
          {newType === 'GROUP' && <input placeholder="群名称" value={newName} onChange={(e) => setNewName(e.target.value)} />}
          <select value={newMember} onChange={(e) => setNewMember(e.target.value)}><option value="">选择成员</option>{users.filter((u) => u.id !== meId).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>
          <button className="primary" onClick={create}>创建</button>
        </div>}
        {loadError && <RetryPanel message={loadError} onRetry={reload} busy={loading} />}
        {loading && convs.length === 0 && <LoadingSkeleton lines={3} label="会话加载中" />}
        {convs.map((c) => <div key={c.id} className={`conv-item${c.id === active ? ' active' : ''}`}
          {...divButton(() => { setActive(c.id); setMobileChat(true); }, `打开会话 ${c.name ?? ''}`)}>
          <div className="avatar sm">{c.type === 'GROUP' ? '群' : name(c.memberIds.find((m) => m !== meId) ?? '').slice(0, 1)}</div>
          <div><strong>{c.type === 'GROUP' ? c.name : name(c.memberIds.find((m) => m !== meId) ?? '')}</strong><small>{c.lastMessage || '暂无消息'}</small></div>
          {c.unread > 0 && <span className="unread-dot">{c.unread}</span>}
        </div>)}
        {convs.length === 0 && <div className="empty">暂无会话，点击「新建」开始</div>}
      </div>
      <div className="msg-main">
        {!current ? <div className="empty">选择一个会话</div> : <>
          <div className="msg-head"><button className="msg-back" onClick={() => setMobileChat(false)}>‹ 会话列表</button><strong>{current.type === 'GROUP' ? current.name : name(current.memberIds.find((m) => m !== meId) ?? '')}</strong><small>{current.memberIds.length} 位成员</small></div>
          <RelatedEvents kind="conversation" refId={current.id} compact />
          <div className="msg-list">{messages.map((m) => <div key={m.id} className={`bubble${m.senderId === meId ? ' mine' : ''}`}><div className="avatar sm">{name(m.senderId).slice(0, 1)}</div><div><small>{name(m.senderId)} · {time(m.createdAt)}</small><p>{m.content}</p></div></div>)}</div>
          <div className="msg-composer"><input placeholder="发消息... （输入 @ 提及成员）" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && send()} /><button onClick={send}>发送</button></div>
        </>}
      </div>
    </div>
  );
}

// 消息中心：一个入口、两个 Tab；/inbox 与 /messages 深链分别落到对应 Tab
export type MessageCenterTab = 'notices' | 'chats';
export function MessageCenterPage({ tab, onTabChange, unread, users, meId, onOpenTask, onOpenConversation, conversationId, onChanged }: {
  tab: MessageCenterTab; onTabChange: (tab: MessageCenterTab) => void; unread: UnreadSummary;
  users: UserLite[]; meId: string; onOpenTask: (id: string) => void;
  onOpenConversation: (id: string) => void; conversationId?: string; onChanged?: () => void;
}) {
  return (
    <PageShell title="消息中心" subtitle="任务通知与会话消息集中处理" fullBleed
      className="message-center-page"
      actions={<div className="segmented">
        <button className={tab === 'notices' ? 'on' : ''} onClick={() => onTabChange('notices')}>通知{unread.notices ? ` ${unread.notices}` : ''}</button>
        <button className={tab === 'chats' ? 'on' : ''} onClick={() => onTabChange('chats')}>会话{unread.chats ? ` ${unread.chats}` : ''}</button>
      </div>}>
      {tab === 'notices'
        ? <InboxPage embedded users={users} onOpenTask={onOpenTask} onOpenConversation={onOpenConversation} onChanged={onChanged} />
        : <MessagesPage embedded users={users} meId={meId} initialConversationId={conversationId} onChanged={onChanged} />}
    </PageShell>
  );
}
