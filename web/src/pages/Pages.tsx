import { useEffect, useRef, useState } from 'react';
import type { AppConfig, UnreadSummary, User, Project } from '@shared/types';
import { api } from '../api';
import { divButton } from '../components/a11y';
import { LoadingSkeleton, RetryPanel } from '../components/States';
import { SystemPanels } from '../components/SystemPanels';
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

const time = (iso: string) => new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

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

export function ConfigPage({ config, onSave }: { config: AppConfig; onSave: (c: AppConfig) => void | Promise<void> }) {
  const [draft, setDraft] = useState<AppConfig>(structuredClone(config));
  const [saved, setSaved] = useState(false);
  const [wecomInfo, setWecomInfo] = useState('');
  const [configInfo, setConfigInfo] = useState('');
  const [aiKeyReady, setAiKeyReady] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api.get<{ apiKeyConfigured: boolean }>('/ai/config')
      .then((r) => setAiKeyReady(r.apiKeyConfigured))
      .catch((e) => { setAiKeyReady(false); setConfigInfo(e instanceof Error ? e.message : 'AI 状态读取失败'); });
  }, []);

  const exportConfig = async () => {
    try {
      const r = await api.get<{ config: AppConfig; exportedAt: string; note: string }>('/config/export');
      const blob = new Blob([JSON.stringify(r.config, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `todo-config-${new Date().toISOString().slice(0, 10)}.json`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setConfigInfo('已导出配置（凭据已脱敏）');
    } catch (e) { setConfigInfo(e instanceof Error ? e.message : '导出失败'); }
  };
  const importConfig = async (file: File) => {
    if (!window.confirm('导入配置将覆盖当前系统设置，确认继续？')) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as AppConfig;
      const result = await api.post<AppConfig>('/config/import', { config: parsed });
      setDraft(result);
      onSave(result);
      setConfigInfo('配置已导入并生效（凭据保留当前值）');
    } catch (e) { setConfigInfo(e instanceof Error ? `导入失败：${e.message}` : '导入失败'); }
  };
  const syncContacts = async () => {
    try {
      const r = await api.post<{ synced: number; note: string }>('/wecom/sync-contacts', {});
      setWecomInfo(`已同步 ${r.synced} 位成员 · ${r.note}`);
    } catch (e) { setWecomInfo(e instanceof Error ? e.message : '同步失败'); }
  };
  const [workbenchInfo, setWorkbenchInfo] = useState('');
  const workbenchOp = async (action: string) => {
    if (action === 'normal' && !window.confirm('恢复普通展示模式？企微工作台应用将不再显示关键数据卡片。')) return;
    setWorkbenchInfo('保存配置并处理中…');
    try {
      // 先保存当前编辑的指标与开关，避免服务端仍使用旧配置
      await onSave(draft);
      const r = await api.post<Record<string, unknown>>(`/wecom/workbench${action}`,
        action === '/template' ? { replace_user_data: true } : {});
      setWorkbenchInfo(action === '/sync' ? `已同步 ${(r as { ok: number }).ok} / ${(r as { total: number }).total} 位成员` : '操作成功');
      if (action === '/normal') set(['notification', 'wecomWorkbenchEnabled'], false);
    } catch (e) { setWorkbenchInfo(e instanceof Error ? e.message : '操作失败'); }
  };
  const [testMsgType, setTestMsgType] = useState<'text' | 'markdown' | 'textcard' | 'news' | 'template_card'>('text');
  const testPush = async () => {
    try {
      const r = await api.post<{ toUser: string; msgType: string }>('/wecom/test-push', { msgType: testMsgType });
      setWecomInfo(`测试消息（${r.msgType}）已推送给 ${r.toUser}`);
    } catch (e) { setWecomInfo(e instanceof Error ? e.message : '推送失败'); }
  };
  const showSyncLogs = async () => {
    try {
      const rows = await api.get<{ status: string; target: string; error?: string; createdAt: string }[]>('/wecom/sync-logs?limit=8');
      setWecomInfo(rows.length
        ? `最近 ${rows.length} 条：${rows.map((r) => `${r.target}/${r.status}${r.error ? `(${r.error.slice(0, 30)})` : ''}`).join('；')}`
        : '暂无同步日志');
    } catch (e) { setWecomInfo(e instanceof Error ? e.message : '读取日志失败'); }
  };
  const wecomLogin = async () => {
    try {
      const r = await api.get<{ url: string; real: boolean }>('/auth/wecom/url');
      if (!r.url) { setWecomInfo('未配置完整企微凭据，请先填写 CorpID / AgentID / Secret'); return; }
      window.open(r.url, '_blank');
    } catch (e) { setWecomInfo(e instanceof Error ? e.message : '无法发起登录'); }
  };
  const save = async () => {
    try {
      await onSave(draft);
      setSaved(true); setTimeout(() => setSaved(false), 2000);
    } catch (e) { setConfigInfo(e instanceof Error ? `保存失败：${e.message}` : '保存失败'); }
  };
  const set = (path: string[], value: unknown) => {
    const next = structuredClone(draft) as unknown as Record<string, unknown>;
    let cur = next;
    for (const k of path.slice(0, -1)) cur = cur[k] as Record<string, unknown>;
    cur[path[path.length - 1]] = value;
    setDraft(next as unknown as AppConfig);
  };
  return (
    <div className="page config-page">
      <Card title="品牌与外观">
        <label className="field"><span>品牌名称</span><input value={draft.brand.name} onChange={(e) => set(['brand', 'name'], e.target.value)} /></label>
        <label className="field"><span>主题色</span><input type="color" value={draft.brand.primaryColor} onChange={(e) => set(['brand', 'primaryColor'], e.target.value)} /><code>{draft.brand.primaryColor}</code></label>
        <label className="field"><span>字体</span><input value={draft.brand.fontFamily} disabled /><small>MiSans 固定，不可修改</small></label>
      </Card>
      <Card title="任务字段">
        <label className="field"><span>优先级</span><input type="checkbox" checked={draft.task.priority.enabled} onChange={(e) => set(['task', 'priority', 'enabled'], e.target.checked)} /><small>启用后可在任务中显示优先级</small></label>
        <label className="field"><span>标签</span><input type="checkbox" checked={draft.task.tags.enabled} onChange={(e) => set(['task', 'tags', 'enabled'], e.target.checked)} /></label>
        <label className="field"><span>子任务</span><input type="checkbox" checked={draft.task.subtasks.enabled} onChange={(e) => set(['task', 'subtasks', 'enabled'], e.target.checked)} /><small>启用后可在任务详情中显示并勾选子任务</small></label>
        <label className="field"><span>自动建议子任务</span><input type="checkbox" checked={!!draft.task.subtasks.autoSuggest} onChange={(e) => set(['task', 'subtasks', 'autoSuggest'], e.target.checked)} /><small>标题或描述命中规则时提示生成子任务草稿，不自动写库</small></label>
        <div className="sub-section"><strong>状态定义</strong>{draft.task.statuses.map((s, i) => <div key={s.key} className="field row"><input value={s.label} onChange={(e) => set(['task', 'statuses', String(i), 'label'], e.target.value)} /><input type="color" value={statusColor(s)} onChange={(e) => set(['task', 'statuses', String(i), 'color'], e.target.value)} /><code>{statusColor(s)}</code><code>{s.key}</code></div>)}</div>
        <div className="sub-section"><strong>自动判断规则</strong>{draft.task.priority.rules.map((r, i) => <div key={r.id} className="field row"><input value={r.keyword.join('、')} onChange={(e) => set(['task', 'priority', 'rules', String(i), 'keyword'], e.target.value.split(/[、,]/).map((s) => s.trim()).filter(Boolean))} /><code>→ {r.value}</code></div>)}</div>
        <div className="sub-section"><strong>子任务自动建议规则</strong>
          {(draft.task.subtasks.rules ?? []).map((r, i) => (
            <div key={r.id} className="field row">
              <input placeholder="关键词，多个用顿号分隔" value={r.keyword.join('、')}
                onChange={(e) => set(['task', 'subtasks', 'rules', String(i), 'keyword'], e.target.value.split(/[、,]/).map((s) => s.trim()).filter(Boolean))} />
              <code>→</code>
              <input placeholder="建议子任务，多个用顿号分隔" value={r.value}
                onChange={(e) => set(['task', 'subtasks', 'rules', String(i), 'value'], e.target.value)} />
              <button type="button" onClick={() => set(['task', 'subtasks', 'rules'], (draft.task.subtasks.rules ?? []).filter((_, j) => j !== i))}>删除</button>
            </div>
          ))}
          <button type="button" onClick={() => set(['task', 'subtasks', 'rules'], [...(draft.task.subtasks.rules ?? []), {
            id: `sr-${crypto.randomUUID().slice(0, 8)}`, field: 'subtasks', keyword: [], value: '', enabled: true,
          }])}>+ 新增规则</button>
          <small>命中关键词时提示生成草稿（如关键词「清单、检查」，建议「核对资料、确认签字」），由用户确认后才添加</small>
        </div>
      </Card>
      <Card title="企业微信通知">
        <label className="field"><span>启用</span><input type="checkbox" checked={draft.notification.wecomEnabled} onChange={(e) => set(['notification', 'wecomEnabled'], e.target.checked)} /></label>
        <label className="field"><span>CorpID</span><input value={draft.notification.wecomCorpId} onChange={(e) => set(['notification', 'wecomCorpId'], e.target.value)} /></label>
        <label className="field"><span>AgentID</span><input value={draft.notification.wecomAgentId} onChange={(e) => set(['notification', 'wecomAgentId'], e.target.value)} /></label>
        <label className="field"><span>Secret</span><input type="password" value={draft.notification.wecomSecret} onChange={(e) => set(['notification', 'wecomSecret'], e.target.value)} /></label>
        <label className="field"><span>群机器人 Webhook</span><input value={draft.notification.groupRobotWebhook ?? ''} onChange={(e) => set(['notification', 'groupRobotWebhook'], e.target.value)} /></label>
        <label className="field"><span>消息推送类型</span><select value={draft.notification.wecomMessageType ?? 'text'} onChange={(e) => set(['notification', 'wecomMessageType'], e.target.value)}>
          <option value="text">文本（text）</option>
          <option value="markdown">Markdown（markdown）</option>
          <option value="textcard">文本卡片（textcard）</option>
          <option value="news">图文（news）</option>
          <option value="template_card">模板卡片（template_card）</option>
        </select><small>应用消息与群机器人定时推送默认类型</small></label>
        <label className="field"><span>企微内自动登录</span><input type="checkbox" checked={draft.notification.wecomAutoLogin !== false} onChange={(e) => set(['notification', 'wecomAutoLogin'], e.target.checked)} /><small>在企微内置浏览器打开时走 snsapi_base 静默授权，免点击直达首页</small></label>
        <label className="field"><span>接收卡片回调</span><input type="checkbox" checked={draft.notification.wecomCardEnabled !== false} onChange={(e) => set(['notification', 'wecomCardEnabled'], e.target.checked)} /><small>接收 template_card_event，按签名与权限把任务标记为已完成</small></label>
        <label className="field"><span>今日到期自动推送确认卡片</span><input type="checkbox" checked={!!draft.notification.wecomCardAutoPush} onChange={(e) => set(['notification', 'wecomCardAutoPush'], e.target.checked)} /><small>到达「今日到期提醒时点」后按任务给负责人推送「标记完成」卡片（每人每天最多 5 张，超出合并文本提醒）；需真实企微凭据与 API 接收回调配置</small></label>
        <label className="field"><span>回调 Token</span><input type="password" value={draft.notification.wecomCallbackToken ?? ''} onChange={(e) => set(['notification', 'wecomCallbackToken'], e.target.value)} /><small>企微应用「接收消息 → API 接收」中设置的 Token</small></label>
        <label className="field"><span>EncodingAESKey</span><input type="password" value={draft.notification.wecomCallbackAesKey ?? ''} onChange={(e) => set(['notification', 'wecomCallbackAesKey'], e.target.value)} /><small>企微应用「接收消息 → API 接收」中设置的 43 位 EncodingAESKey</small></label>
        <div className="field row"><span style={{ width: 140 }}>回调 URL</span><code>{window.location.origin}/api/wecom/callback</code><button onClick={() => navigator.clipboard?.writeText(`${window.location.origin}/api/wecom/callback`)}>复制</button></div>
        <label className="field"><span>提前提醒天数</span><input type="number" min="0" max="30" value={draft.notification.remindBeforeDays} onChange={(e) => set(['notification', 'remindBeforeDays'], Number(e.target.value))} /></label>
        <label className="field"><span>今日到期提醒时点</span><input type="time" value={draft.notification.dueTodayRemindTime ?? '09:00'} onChange={(e) => set(['notification', 'dueTodayRemindTime'], e.target.value)} /><small>今天到期的任务在该时点后才提醒（含企微推送），逾期与提前到期提醒不受影响</small></label>
        <label className="field"><span>报告订阅</span><span className="report-subscribe">
          <label><input type="checkbox" checked={draft.notification.reportDailyEnabled !== false} onChange={(e) => set(['notification', 'reportDailyEnabled'], e.target.checked)} /> 日报（每天 09:00）</label>
          <label><input type="checkbox" checked={!!draft.notification.reportWeeklyEnabled} onChange={(e) => set(['notification', 'reportWeeklyEnabled'], e.target.checked)} /> 周报（周一 09:00）</label>
          <label><input type="checkbox" checked={!!draft.notification.reportMonthlyEnabled} onChange={(e) => set(['notification', 'reportMonthlyEnabled'], e.target.checked)} /> 月报（每月 1 日 09:00）</label>
        </span><small>自动归档到「报告中心」并推送企微摘要，含环比、风险与遗留问题闭环率</small></label>
        <div className="field row"><span style={{ width: 140 }}>运维操作</span><button onClick={wecomLogin}>企微扫码登录</button><button onClick={syncContacts}>同步通讯录</button>
          <select value={testMsgType} onChange={(e) => setTestMsgType(e.target.value as typeof testMsgType)} aria-label="测试推送消息类型">
            <option value="text">text</option><option value="markdown">markdown</option><option value="textcard">textcard</option>
            <option value="news">news</option><option value="template_card">template_card</option>
          </select>
          <button onClick={testPush}>测试应用推送</button><button onClick={showSyncLogs}>同步日志</button>
          <button onClick={() => void api.post('/reports/generate', { periodType: 'day', push: false })
            .then(() => setWecomInfo('日报已重新生成并归档到「报告中心」'))
            .catch((e) => setWecomInfo(e instanceof Error ? e.message : '生成失败'))}>立即生成日报</button>
          {wecomInfo && <small className="wecom-tip">{wecomInfo}</small>}
        </div>
      </Card>
      <Card title="企微工作台自定义展示（关键数据型）">
        <div className="rec-notice">需先在企微管理后台「应用管理 → 该应用 → 工作台自定义展示」启用，并点击「设置模板」；之后每 10 分钟自动同步每个已绑定成员的关键数据。回调地址 <code>{window.location.origin}/api/wecom/callback</code> 会接收开关事件自动启停同步。</div>
        <label className="field"><span>启用同步</span><input type="checkbox" checked={!!draft.notification.wecomWorkbenchEnabled} onChange={(e) => set(['notification', 'wecomWorkbenchEnabled'], e.target.checked)} /></label>
        <label className="field"><span>关键数据项（最多 4 项）</span><span className="admin-members">
          {(['mine', 'overdue', 'dueSoon', 'doneToday', 'unread'] as const).map((metric) => {
            const items = draft.notification.wecomWorkbenchItems ?? [];
            const idx = items.findIndex((x) => x.metric === metric);
            const defaultKey = ({ mine: '我的待办', overdue: '已逾期', dueSoon: '3 天内到期', doneToday: '今日完成', unread: '未读提醒' } as const)[metric];
            return <span key={metric} className="layout-option">
              <input type="checkbox" checked={idx >= 0} onChange={(e) => {
                const next = e.target.checked
                  ? [...items.slice(0, 3), { key: defaultKey, metric }]
                  : items.filter((x) => x.metric !== metric);
                set(['notification', 'wecomWorkbenchItems'], next);
              }} />
              <input style={{ width: 96 }} value={idx >= 0 ? items[idx].key : defaultKey} disabled={idx < 0}
                onChange={(e) => {
                  const next = items.map((x, i) => i === idx ? { ...x, key: e.target.value } : x);
                  set(['notification', 'wecomWorkbenchItems'], next);
                }} />
              <small>{defaultKey}</small>
            </span>;
          })}
        </span></label>
        <div className="field row"><span style={{ width: 140 }}>同步操作</span>
          <button onClick={() => workbenchOp('/template')}>设置模板并同步</button>
          <button onClick={() => workbenchOp('/sync')}>立即同步数据</button>
          <button onClick={() => workbenchOp('/normal')}>恢复普通展示</button>
          {workbenchInfo && <small className="wecom-tip">{workbenchInfo}</small>}
        </div>
        <small className="hint" style={{ marginLeft: 140 }}>执行同步操作时会先自动保存当前编辑；「设置模板并同步」会覆盖旧用户数据使新键名与计数立即生效。只有已绑定企微的成员会收到个人数据，单用户限 10 次/分钟。</small>
      </Card>
      <Card title="工作台默认布局（全员初始）">
        <div className="rec-notice">仅影响尚未自定义工作台的成员；成员可在工作台「自定义显示」中覆盖为自己的布局。</div>
        <label className="field"><span>显示模块</span><span className="admin-members">
          {([['metrics', '概览指标'], ['attention', '需要关注'], ['notices', '提醒与消息'], ['projectLoad', '项目负载'], ['recent', '最近动态']] as const).map(([k, label]) => (
            <label key={k} className="vis-options"><input type="checkbox" checked={!!draft.home?.modules.includes(k)}
              onChange={(e) => {
                const cur = draft.home?.modules ?? ['metrics', 'attention', 'notices', 'projectLoad', 'recent'];
                const next = e.target.checked ? [...cur, k] : cur.filter((x) => x !== k);
                set(['home', 'modules'], next);
              }} />{label}</label>
          ))}
        </span></label>
        <label className="field"><span>概览指标卡</span><span className="admin-members">
          {([['mine', '我的待办'], ['overdue', '已逾期'], ['dueSoon', '即将到期'], ['doneToday', '今日完成'], ['unread', '未读提醒'], ['completionRate', '完成率']] as const).map(([k, label]) => (
            <label key={k} className="vis-options"><input type="checkbox" checked={!!draft.home?.metrics.includes(k)}
              onChange={(e) => {
                const cur = draft.home?.metrics ?? ['mine', 'overdue', 'dueSoon', 'doneToday'];
                const next = e.target.checked ? [...cur, k] : cur.filter((x) => x !== k);
                set(['home', 'metrics'], next);
              }} />{label}</label>
          ))}
        </span></label>
        <div className="form-grid-2">
          <label className="field"><span>需要关注条数</span><input type="number" min={3} max={20} value={draft.home?.attentionLimit ?? 8} onChange={(e) => set(['home', 'attentionLimit'], Number(e.target.value))} /></label>
          <label className="field"><span>提醒条数</span><input type="number" min={3} max={10} value={draft.home?.noticeLimit ?? 5} onChange={(e) => set(['home', 'noticeLimit'], Number(e.target.value))} /></label>
          <label className="field"><span>动态条数</span><input type="number" min={3} max={10} value={draft.home?.recentLimit ?? 6} onChange={(e) => set(['home', 'recentLimit'], Number(e.target.value))} /></label>
          <label className="field"><span>临期天数</span><input type="number" min={1} max={7} value={draft.home?.dueSoonDays ?? 3} onChange={(e) => set(['home', 'dueSoonDays'], Number(e.target.value))} /></label>
        </div>
        <label className="field"><span>快捷操作按钮</span><input type="checkbox" checked={draft.home?.showActions ?? true} onChange={(e) => set(['home', 'showActions'], e.target.checked)} /></label>
      </Card>
      <Card title="AI 能力（预留接口）">
        <label className="field"><span>启用 AI</span><input type="checkbox" checked={draft.ai?.enabled ?? false} onChange={(e) => set(['ai', 'enabled'], e.target.checked)} /><small>默认关闭；所有 AI 输出仅作草稿建议，不会自动写入业务数据</small></label>
        <label className="field"><span>协议</span>
          <select value={draft.ai?.provider ?? 'openai-compatible'} onChange={(e) => set(['ai', 'provider'], e.target.value)}>
            <option value="openai-compatible">OpenAI 兼容协议</option><option value="none">不启用</option>
          </select>
        </label>
        <label className="field"><span>接口地址</span><input value={draft.ai?.endpoint ?? ''} onChange={(e) => set(['ai', 'endpoint'], e.target.value)} placeholder="https://api.openai.com/v1/chat/completions" /></label>
        <label className="field"><span>模型</span><input value={draft.ai?.model ?? ''} onChange={(e) => set(['ai', 'model'], e.target.value)} placeholder="gpt-4o-mini" /></label>
        <label className="field"><span>密钥环境变量名</span><input value={draft.ai?.apiKeyEnv ?? 'AI_API_KEY'} onChange={(e) => set(['ai', 'apiKeyEnv'], e.target.value)} />
          <small>密钥只从服务端环境变量读取，不入库、不回显；当前状态：{aiKeyReady ? '已配置' : '未配置'}</small></label>
        <label className="field"><span>超时（毫秒）</span><input type="number" min="1000" max="120000" value={draft.ai?.timeoutMs ?? 20000} onChange={(e) => set(['ai', 'timeoutMs'], Number(e.target.value))} /></label>
        <label className="field"><span>最大 token</span><input type="number" min="100" max="8000" value={draft.ai?.maxTokens ?? 1200} onChange={(e) => set(['ai', 'maxTokens'], Number(e.target.value))} /></label>
        <label className="field"><span>温度</span><input type="number" min="0" max="2" step="0.1" value={draft.ai?.temperature ?? 0.2} onChange={(e) => set(['ai', 'temperature'], Number(e.target.value))} /></label>
      </Card>
      <Card title="配置备份与迁移">
        <div className="field row"><span style={{ width: 140 }}>导入 / 导出</span>
          <button onClick={exportConfig}>导出配置 JSON</button>
          <button onClick={() => fileRef.current?.click()}>导入配置</button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) importConfig(f); e.target.value = ''; }} />
          {configInfo && <small className="wecom-tip">{configInfo}</small>}
        </div>
        <small className="hint" style={{ marginLeft: 140 }}>导出的配置中 Secret 已脱敏；导入时保留当前 Secret，避免密钥泄露。</small>
      </Card>
      <Card title="系统能力设置">
        <p className="panel-hint">回收站、数据迁移、通知偏好、周期任务与可观测性均从系统接口读写，独立于上方配置草稿。</p>
        <SystemPanels />
      </Card>
      <div className="config-actions"><button className="primary" onClick={save}>保存配置</button>{saved && <span className="saved-tip">已保存并生效</span>}</div>
    </div>
  );
}
