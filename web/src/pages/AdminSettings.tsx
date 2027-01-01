import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AppConfig } from '@shared/types';
import { chinaDate } from '@shared/timezone';
import { api } from '../api';
import { AdminSystemPanels } from '../components/SystemPanels';

type Notice = { kind: 'success' | 'error' | 'info'; text: string };
type SectionKey = 'brand' | 'task' | 'wecom' | 'home' | 'ai' | 'ops';
type PatchKey = 'brand' | 'task' | 'notification' | 'home' | 'ai';

const SECTIONS: { key: SectionKey; title: string; desc: string; patchKey?: PatchKey }[] = [
  { key: 'brand', title: '基础外观', desc: '品牌名称与主题色', patchKey: 'brand' },
  { key: 'task', title: '任务字段', desc: '状态、优先级与自动规则', patchKey: 'task' },
  { key: 'wecom', title: '企业微信集成', desc: '通知、回调与工作台同步', patchKey: 'notification' },
  { key: 'home', title: '工作台布局', desc: '全员默认首页模块', patchKey: 'home' },
  { key: 'ai', title: 'AI 能力', desc: '预留接口与模型参数', patchKey: 'ai' },
  { key: 'ops', title: '运维与数据', desc: '配置迁移、回收站与备份' },
];
const SECTION_KEYS = SECTIONS.map((s) => s.key);
const initialSection = (): SectionKey => {
  const q = new URLSearchParams(location.search).get('settings');
  return SECTION_KEYS.includes(q as SectionKey) ? q as SectionKey : 'brand';
};

const DEFAULT_STATUS_COLORS: Record<string, string> = { TODO: '#94A3B8', IN_PROGRESS: '#EAB308', DONE: '#22C55E' };
const statusColor = (s: { key: string; color?: string }) =>
  /^#[0-9A-Fa-f]{6}$/.test(s.color ?? '') ? s.color! : (DEFAULT_STATUS_COLORS[s.key] ?? '#94A3B8');

type SectionProps = {
  draft: AppConfig;
  set: (path: string[], value: unknown) => void;
  announce: (text: string, kind?: Notice['kind']) => void;
  onSave: (c: AppConfig) => void;
  dirty: boolean;
};

function SettingRow({ label, htmlFor, hint, children }: { label: string; htmlFor?: string; hint?: string; children: ReactNode }) {
  return (
    <div className="setting-row">
      {htmlFor ? <label className="setting-label" htmlFor={htmlFor}><span>{label}</span></label>
        : <div className="setting-label"><span>{label}</span></div>}
      <div className="setting-control">{children}{hint && <small className="setting-hint">{hint}</small>}</div>
    </div>
  );
}

function SettingGroup({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="settings-section">
      <div className="settings-section-head"><h2>{title}</h2>{hint && <p>{hint}</p>}</div>
      <div className="settings-section-body">{children}</div>
    </section>
  );
}

function SecretField({ label, value, hint, onChange }: { label: string; value: string; hint: string; onChange: (v: string) => void }) {
  const [reveal, setReveal] = useState(false);
  const configured = value === '******';
  return (
    <div className="setting-row">
      <div className="setting-label"><span>{label}</span><small className="setting-state">{configured ? '已配置' : '未配置'}</small></div>
      <div className="setting-control">
        <div className="secret-input">
          <input type={reveal ? 'text' : 'password'} value={value} onChange={(e) => onChange(e.target.value)} />
          {!configured && <button type="button" className="link-btn" onClick={() => setReveal(!reveal)}>{reveal ? '隐藏' : '显示'}</button>}
        </div>
        <small className="setting-hint">{configured ? '已保存凭据留空或保持 ****** 即不修改；输入新值将覆盖。' : hint}</small>
      </div>
    </div>
  );
}

function BrandSection({ draft, set }: SectionProps) {
  return (
    <SettingGroup title="品牌与外观" hint="品牌名与主色同步作用于顶栏、登录页及移动端主题色。">
      <SettingRow label="品牌名称" htmlFor="brand-name">
        <input id="brand-name" type="text" value={draft.brand.name} onChange={(e) => set(['brand', 'name'], e.target.value)} />
      </SettingRow>
      <SettingRow label="主题色" htmlFor="brand-color">
        <div className="setting-inline"><input id="brand-color" type="color" value={draft.brand.primaryColor}
          onChange={(e) => set(['brand', 'primaryColor'], e.target.value)} /><code>{draft.brand.primaryColor}</code></div>
      </SettingRow>
      <SettingRow label="字体" hint="MiSans 固定，不可修改">
        <input type="text" value={draft.brand.fontFamily} disabled />
      </SettingRow>
    </SettingGroup>
  );
}

function TaskSection({ draft, set }: SectionProps) {
  const rules = draft.task.priority.rules;
  const subtaskRules = draft.task.subtasks.rules ?? [];
  return (
    <>
      <SettingGroup title="任务字段开关">
        <SettingRow label="优先级" hint="启用后可在任务中显示优先级">
          <label className="setting-check"><input type="checkbox" checked={draft.task.priority.enabled}
            onChange={(e) => set(['task', 'priority', 'enabled'], e.target.checked)} />启用</label>
        </SettingRow>
        <SettingRow label="标签">
          <label className="setting-check"><input type="checkbox" checked={draft.task.tags.enabled}
            onChange={(e) => set(['task', 'tags', 'enabled'], e.target.checked)} />启用</label>
        </SettingRow>
        <SettingRow label="子任务" hint="启用后可在任务详情中显示并勾选子任务">
          <label className="setting-check"><input type="checkbox" checked={draft.task.subtasks.enabled}
            onChange={(e) => set(['task', 'subtasks', 'enabled'], e.target.checked)} />启用</label>
        </SettingRow>
        <SettingRow label="自动建议子任务" hint="标题或描述命中规则时提示生成子任务草稿，不自动写库">
          <label className="setting-check"><input type="checkbox" checked={!!draft.task.subtasks.autoSuggest}
            onChange={(e) => set(['task', 'subtasks', 'autoSuggest'], e.target.checked)} />启用</label>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="状态定义" hint="状态名称与颜色展示在任务列表、看板与筛选器中；「不提醒」状态不计入待办、逾期与前置依赖。">
        {draft.task.statuses.map((s, i) => (
          <div key={s.key} className="setting-row setting-rule-row">
            <div className="setting-label"><span>{s.key}</span></div>
            <div className="setting-control setting-inline">
              <input type="text" aria-label={`${s.key} 名称`} value={s.label}
                onChange={(e) => set(['task', 'statuses', String(i), 'label'], e.target.value)} />
              <input type="color" aria-label={`${s.key} 颜色`} value={statusColor(s)}
                onChange={(e) => set(['task', 'statuses', String(i), 'color'], e.target.value)} />
              <code>{statusColor(s)}</code>
              <span className="tag">{s.kind === 'inactive' ? '不提醒' : s.kind === 'done' ? '已完成' : '活跃'}</span>
            </div>
          </div>
        ))}
      </SettingGroup>
      <SettingGroup title="优先级自动判断规则" hint="命中关键词时自动推导任务优先级。">
        {rules.map((r, i) => (
          <div key={r.id} className="setting-row setting-rule-row">
            <div className="setting-label"><span>关键词</span></div>
            <div className="setting-control setting-inline">
              <input type="text" aria-label="关键词" value={r.keyword.join('、')}
                onChange={(e) => set(['task', 'priority', 'rules', String(i), 'keyword'], e.target.value.split(/[、,]/).map((x) => x.trim()).filter(Boolean))} />
              <code>→ {r.value}</code>
            </div>
          </div>
        ))}
      </SettingGroup>
      <SettingGroup title="子任务自动建议规则" hint="命中关键词时提示生成草稿（如关键词「清单、检查」，建议「核对资料、确认签字」），由用户确认后才添加。">
        {subtaskRules.map((r, i) => (
          <div key={r.id} className="setting-row setting-rule-row">
            <div className="setting-label"><span>规则 {i + 1}</span></div>
            <div className="setting-control setting-inline">
              <input type="text" aria-label="触发关键词" placeholder="关键词，多个用顿号分隔" value={r.keyword.join('、')}
                onChange={(e) => set(['task', 'subtasks', 'rules', String(i), 'keyword'], e.target.value.split(/[、,]/).map((x) => x.trim()).filter(Boolean))} />
              <code>→</code>
              <input type="text" aria-label="建议子任务" placeholder="建议子任务，多个用顿号分隔" value={r.value}
                onChange={(e) => set(['task', 'subtasks', 'rules', String(i), 'value'], e.target.value)} />
              <button type="button" className="danger" onClick={() => set(['task', 'subtasks', 'rules'], subtaskRules.filter((_, j) => j !== i))}>删除</button>
            </div>
          </div>
        ))}
        <button type="button" className="settings-add-btn" onClick={() => set(['task', 'subtasks', 'rules'], [...subtaskRules, {
          id: `sr-${crypto.randomUUID().slice(0, 8)}`, field: 'subtasks', keyword: [], value: '', enabled: true,
        }])}>+ 新增规则</button>
      </SettingGroup>
    </>
  );
}

function WecomSection({ draft, set, announce, dirty }: SectionProps) {
  const [wecomInfo, setWecomInfo] = useState('');
  const [workbenchInfo, setWorkbenchInfo] = useState('');
  const [testMsgType, setTestMsgType] = useState<'text' | 'markdown' | 'textcard' | 'news' | 'template_card'>('text');
  const n = draft.notification;
  const callbackUrl = `${window.location.origin}/api/wecom/callback`;

  const runWecom = async (label: string, fn: () => Promise<string>) => {
    setWecomInfo(`${label}中…`);
    try { setWecomInfo(await fn()); }
    catch (e) { const msg = e instanceof Error ? e.message : `${label}失败`; setWecomInfo(msg); announce(msg, 'error'); }
  };
  const workbenchOp = async (action: '/template' | '/sync' | '/normal') => {
    if (dirty) { announce('当前有未保存的配置更改，请先保存后再执行工作台同步', 'error'); return; }
    if (action === '/normal' && !window.confirm('恢复普通展示模式？企微工作台应用将不再显示关键数据卡片。')) return;
    setWorkbenchInfo('处理中…');
    try {
      const r = await api.post<Record<string, unknown>>(`/wecom/workbench${action}`,
        action === '/template' ? { replace_user_data: true } : {});
      setWorkbenchInfo(action === '/sync' ? `已同步 ${(r as { ok: number }).ok} / ${(r as { total: number }).total} 位成员` : '操作成功');
      announce('工作台操作已生效');
    } catch (e) {
      const msg = e instanceof Error ? e.message : '操作失败';
      setWorkbenchInfo(msg); announce(msg, 'error');
    }
  };

  return (
    <>
      <SettingGroup title="应用凭据" hint="凭据只在管理员侧脱敏展示，保存时留空或保持 ****** 即不修改。">
        <SettingRow label="启用企微通知">
          <label className="setting-check"><input type="checkbox" checked={n.wecomEnabled}
            onChange={(e) => set(['notification', 'wecomEnabled'], e.target.checked)} />启用</label>
        </SettingRow>
        <SettingRow label="CorpID" htmlFor="wecom-corp">
          <input id="wecom-corp" type="text" value={n.wecomCorpId} onChange={(e) => set(['notification', 'wecomCorpId'], e.target.value)} />
        </SettingRow>
        <SettingRow label="AgentID" htmlFor="wecom-agent">
          <input id="wecom-agent" type="text" value={n.wecomAgentId} onChange={(e) => set(['notification', 'wecomAgentId'], e.target.value)} />
        </SettingRow>
        <SecretField label="Secret" value={n.wecomSecret} hint="企微应用 Secret"
          onChange={(v) => set(['notification', 'wecomSecret'], v)} />
        <SecretField label="群机器人 Webhook" value={n.groupRobotWebhook ?? ''} hint="企业微信群机器人地址，仅允许企微官方域名"
          onChange={(v) => set(['notification', 'groupRobotWebhook'], v)} />
        <SettingRow label="消息推送类型" htmlFor="wecom-msg-type" hint="应用消息与群机器人定时推送默认类型">
          <select id="wecom-msg-type" value={n.wecomMessageType ?? 'text'} onChange={(e) => set(['notification', 'wecomMessageType'], e.target.value)}>
            <option value="text">文本（text）</option>
            <option value="markdown">Markdown（markdown）</option>
            <option value="textcard">文本卡片（textcard）</option>
            <option value="news">图文（news）</option>
            <option value="template_card">模板卡片（template_card）</option>
          </select>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title="回调与自动登录" hint="先在企微应用「接收消息 → API 接收」中配置以下回调地址与凭据。">
        <SettingRow label="企微内自动登录" hint="在企微内置浏览器打开时走 snsapi_base 静默授权，免点击直达首页">
          <label className="setting-check"><input type="checkbox" checked={n.wecomAutoLogin !== false}
            onChange={(e) => set(['notification', 'wecomAutoLogin'], e.target.checked)} />启用</label>
        </SettingRow>
        <SettingRow label="接收卡片回调" hint="接收 template_card_event，按签名与权限把任务标记为已完成">
          <label className="setting-check"><input type="checkbox" checked={n.wecomCardEnabled !== false}
            onChange={(e) => set(['notification', 'wecomCardEnabled'], e.target.checked)} />启用</label>
        </SettingRow>
        <SettingRow label="今日到期自动推送确认卡片" hint="到达「今日到期提醒时点」后按任务给负责人推送「标记完成」卡片（每人每天最多 5 张，超出合并文本提醒）；需真实企微凭据与 API 接收回调配置">
          <label className="setting-check"><input type="checkbox" checked={!!n.wecomCardAutoPush}
            onChange={(e) => set(['notification', 'wecomCardAutoPush'], e.target.checked)} />启用</label>
        </SettingRow>
        <SecretField label="回调 Token" value={n.wecomCallbackToken ?? ''} hint="企微应用「接收消息 → API 接收」中设置的 Token"
          onChange={(v) => set(['notification', 'wecomCallbackToken'], v)} />
        <SecretField label="EncodingAESKey" value={n.wecomCallbackAesKey ?? ''} hint="企微应用「接收消息 → API 接收」中设置的 43 位 EncodingAESKey"
          onChange={(v) => set(['notification', 'wecomCallbackAesKey'], v)} />
        <SettingRow label="回调 URL">
          <div className="setting-inline"><code>{callbackUrl}</code>
            <button type="button" onClick={() => {
              navigator.clipboard?.writeText(callbackUrl).then(() => announce('回调 URL 已复制')).catch(() => announce('复制失败，请手动选中复制', 'error'));
            }}>复制</button></div>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title="提醒与报告订阅">
        <SettingRow label="提前提醒天数" htmlFor="remind-days">
          <input id="remind-days" type="number" min="0" max="30" value={n.remindBeforeDays}
            onChange={(e) => set(['notification', 'remindBeforeDays'], Number(e.target.value))} />
        </SettingRow>
        <SettingRow label="今日到期提醒时点" htmlFor="due-today-time" hint="今天到期的任务在该时点后才提醒（含企微推送），逾期与提前到期提醒不受影响">
          <input id="due-today-time" type="time" value={n.dueTodayRemindTime ?? '09:00'}
            onChange={(e) => set(['notification', 'dueTodayRemindTime'], e.target.value)} />
        </SettingRow>
        <SettingRow label="报告订阅" hint="自动归档到「报告中心」并推送企微摘要，含环比、风险与遗留问题闭环率">
          <div className="setting-checks">
            <label><input type="checkbox" checked={n.reportDailyEnabled !== false}
              onChange={(e) => set(['notification', 'reportDailyEnabled'], e.target.checked)} /> 日报（每天 09:00）</label>
            <label><input type="checkbox" checked={!!n.reportWeeklyEnabled}
              onChange={(e) => set(['notification', 'reportWeeklyEnabled'], e.target.checked)} /> 周报（周一 09:00）</label>
            <label><input type="checkbox" checked={!!n.reportMonthlyEnabled}
              onChange={(e) => set(['notification', 'reportMonthlyEnabled'], e.target.checked)} /> 月报（每月 1 日 09:00）</label>
          </div>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title="企微运维操作" hint="操作直接调用服务端接口，不依赖上方草稿保存；执行同步前请先保存配置。">
        <div className="settings-actions">
          <button type="button" onClick={() => void runWecom('企微扫码登录', async () => {
            const r = await api.get<{ url: string; real: boolean }>('/auth/wecom/url');
            if (!r.url) return '未配置完整企微凭据，请先填写 CorpID / AgentID / Secret';
            window.open(r.url, '_blank');
            return '已打开企微扫码登录页';
          })}>企微扫码登录</button>
          <button type="button" onClick={() => void runWecom('同步通讯录', async () => {
            const r = await api.post<{ synced: number; note: string }>('/wecom/sync-contacts', {});
            return `已同步 ${r.synced} 位成员 · ${r.note}`;
          })}>同步通讯录</button>
          <select value={testMsgType} aria-label="测试推送消息类型" onChange={(e) => setTestMsgType(e.target.value as typeof testMsgType)}>
            <option value="text">text</option><option value="markdown">markdown</option><option value="textcard">textcard</option>
            <option value="news">news</option><option value="template_card">template_card</option>
          </select>
          <button type="button" onClick={() => void runWecom('测试推送', async () => {
            const r = await api.post<{ toUser: string; msgType: string }>('/wecom/test-push', { msgType: testMsgType });
            return `测试消息（${r.msgType}）已推送给 ${r.toUser}`;
          })}>测试应用推送</button>
          <button type="button" onClick={() => void runWecom('读取日志', async () => {
            const rows = await api.get<{ status: string; target: string; error?: string; createdAt: string }[]>('/wecom/sync-logs?limit=8');
            return rows.length
              ? `最近 ${rows.length} 条：${rows.map((r) => `${r.target}/${r.status}${r.error ? `(${r.error.slice(0, 30)})` : ''}`).join('；')}`
              : '暂无同步日志';
          })}>同步日志</button>
          <button type="button" onClick={() => void runWecom('生成日报', async () => {
            await api.post('/reports/generate', { periodType: 'day', push: false });
            return '日报已重新生成并归档到「报告中心」';
          })}>立即生成日报</button>
          {wecomInfo && <small className="settings-result">{wecomInfo}</small>}
        </div>
      </SettingGroup>

      <SettingGroup title="企微工作台自定义展示（关键数据型）"
        hint="需先在企微管理后台「应用管理 → 该应用 → 工作台自定义展示」启用并点击「设置模板」；之后每 10 分钟自动同步每个已绑定成员的关键数据。回调地址会接收开关事件自动启停同步。">
        <SettingRow label="启用同步">
          <label className="setting-check"><input type="checkbox" checked={!!n.wecomWorkbenchEnabled}
            onChange={(e) => set(['notification', 'wecomWorkbenchEnabled'], e.target.checked)} />启用</label>
        </SettingRow>
        <SettingRow label="关键数据项（最多 4 项）">
          <div className="setting-checks">
            {(['mine', 'overdue', 'dueSoon', 'doneToday', 'unread'] as const).map((metric) => {
              const items = n.wecomWorkbenchItems ?? [];
              const idx = items.findIndex((x) => x.metric === metric);
              const defaultKey = ({ mine: '我的待办', overdue: '已逾期', dueSoon: '3 天内到期', doneToday: '今日完成', unread: '未读提醒' } as const)[metric];
              return <span key={metric} className="setting-inline">
                <label className="setting-check"><input type="checkbox" checked={idx >= 0} onChange={(e) => {
                  const next = e.target.checked
                    ? [...items.slice(0, 3), { key: defaultKey, metric }]
                    : items.filter((x) => x.metric !== metric);
                  set(['notification', 'wecomWorkbenchItems'], next);
                }} />{defaultKey}</label>
                <input type="text" aria-label={`${defaultKey} 展示名称`} style={{ width: 110 }} value={idx >= 0 ? items[idx].key : defaultKey} disabled={idx < 0}
                  onChange={(e) => set(['notification', 'wecomWorkbenchItems'], items.map((x, i) => i === idx ? { ...x, key: e.target.value } : x))} />
              </span>;
            })}
          </div>
        </SettingRow>
        <SettingRow label="同步操作" hint="「设置模板并同步」会覆盖旧用户数据使新键名与计数立即生效；只有已绑定企微的成员会收到个人数据，单用户限 10 次/分钟。">
          <div className="settings-actions">
            <button type="button" onClick={() => void workbenchOp('/template')}>设置模板并同步</button>
            <button type="button" onClick={() => void workbenchOp('/sync')}>立即同步数据</button>
            <button type="button" className="danger" onClick={() => void workbenchOp('/normal')}>恢复普通展示</button>
            {workbenchInfo && <small className="settings-result">{workbenchInfo}</small>}
          </div>
        </SettingRow>
      </SettingGroup>
    </>
  );
}

function HomeSection({ draft, set }: SectionProps) {
  const h = draft.home;
  const toggle = (field: 'modules' | 'metrics', value: string, checked: boolean, fallback: string[]) => {
    const cur = h?.[field] ?? fallback;
    set(['home', field], checked ? [...cur, value] : cur.filter((x) => x !== value));
  };
  return (
    <SettingGroup title="工作台默认布局（全员初始）" hint="仅影响尚未自定义工作台的成员；成员可在工作台「自定义显示」中覆盖为自己的布局。">
      <SettingRow label="显示模块">
        <div className="setting-checks">
          {([['metrics', '概览指标'], ['attention', '需要关注'], ['notices', '提醒与消息'], ['projectLoad', '项目负载'], ['recent', '最近动态']] as const).map(([k, label]) => (
            <label key={k} className="setting-check"><input type="checkbox" checked={!!h?.modules.includes(k)}
              onChange={(e) => toggle('modules', k, e.target.checked, ['metrics', 'attention', 'notices', 'projectLoad', 'recent'])} />{label}</label>
          ))}
        </div>
      </SettingRow>
      <SettingRow label="概览指标卡">
        <div className="setting-checks">
          {([['mine', '我的待办'], ['overdue', '已逾期'], ['dueSoon', '即将到期'], ['doneToday', '今日完成'], ['unread', '未读提醒'], ['completionRate', '完成率']] as const).map(([k, label]) => (
            <label key={k} className="setting-check"><input type="checkbox" checked={!!h?.metrics.includes(k)}
              onChange={(e) => toggle('metrics', k, e.target.checked, ['mine', 'overdue', 'dueSoon', 'doneToday'])} />{label}</label>
          ))}
        </div>
      </SettingRow>
      <div className="setting-grid">
        <SettingRow label="需要关注条数" htmlFor="home-attention">
          <input id="home-attention" type="number" min={3} max={20} value={h?.attentionLimit ?? 8}
            onChange={(e) => set(['home', 'attentionLimit'], Number(e.target.value))} />
        </SettingRow>
        <SettingRow label="提醒条数" htmlFor="home-notice">
          <input id="home-notice" type="number" min={3} max={10} value={h?.noticeLimit ?? 5}
            onChange={(e) => set(['home', 'noticeLimit'], Number(e.target.value))} />
        </SettingRow>
        <SettingRow label="动态条数" htmlFor="home-recent">
          <input id="home-recent" type="number" min={3} max={10} value={h?.recentLimit ?? 6}
            onChange={(e) => set(['home', 'recentLimit'], Number(e.target.value))} />
        </SettingRow>
        <SettingRow label="临期天数" htmlFor="home-due-soon">
          <input id="home-due-soon" type="number" min={1} max={7} value={h?.dueSoonDays ?? 3}
            onChange={(e) => set(['home', 'dueSoonDays'], Number(e.target.value))} />
        </SettingRow>
      </div>
      <SettingRow label="快捷操作按钮">
        <label className="setting-check"><input type="checkbox" checked={h?.showActions ?? true}
          onChange={(e) => set(['home', 'showActions'], e.target.checked)} />显示</label>
      </SettingRow>
    </SettingGroup>
  );
}

function AiSection({ draft, set, announce, dirty }: SectionProps) {
  const [aiKeyReady, setAiKeyReady] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState('');
  const refreshAiConfig = () => api.get<{ apiKeyConfigured: boolean }>('/ai/config')
    .then((r) => setAiKeyReady(r.apiKeyConfigured))
    .catch(() => setAiKeyReady(false));
  useEffect(() => { void refreshAiConfig(); }, []);
  const testConnection = async () => {
    if (dirty) { announce('请先保存当前分区的更改，再测试连接', 'error'); return; }
    setTestBusy(true); setTestResult('正在调用模型…');
    try {
      const r = await api.post<{ ok: boolean; model: string; latencyMs: number; reply: string }>('/ai/test', {});
      const text = `连接成功 · 模型 ${r.model || '—'} · 耗时 ${r.latencyMs}ms${r.reply ? ` · 回复：${r.reply}` : ''}`;
      setTestResult(text);
      announce('AI 连接测试成功');
    } catch (e) {
      const msg = e instanceof Error ? e.message : '测试失败';
      setTestResult(msg);
      announce(`AI 连接测试失败：${msg}`, 'error');
    } finally { setTestBusy(false); void refreshAiConfig(); }
  };
  const ai = draft.ai;
  const envInvalid = !!ai?.apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ai.apiKeyEnv);
  return (
    <>
    <SettingGroup title="AI 能力（预留接口）" hint="默认关闭；所有 AI 输出仅作草稿建议，不会自动写入业务数据。">
      <SettingRow label="启用 AI">
        <label className="setting-check"><input type="checkbox" checked={ai?.enabled ?? false}
          onChange={(e) => set(['ai', 'enabled'], e.target.checked)} />启用</label>
      </SettingRow>
      <SettingRow label="协议" htmlFor="ai-provider">
        <select id="ai-provider" value={ai?.provider ?? 'openai-compatible'} onChange={(e) => set(['ai', 'provider'], e.target.value)}>
          <option value="openai-compatible">OpenAI 兼容协议</option><option value="none">不启用</option>
        </select>
      </SettingRow>
      <SettingRow label="接口地址" htmlFor="ai-endpoint" hint="须为 HTTPS；本机或内网 HTTP（localhost / *.local / 127.0.0.1 / 私网 IP）也允许，其他内网域名可在 AI_ALLOWED_HTTP_HOSTS 中放行。">
        <input id="ai-endpoint" type="text" value={ai?.endpoint ?? ''} onChange={(e) => set(['ai', 'endpoint'], e.target.value)}
          placeholder="https://api.openai.com/v1/chat/completions" />
      </SettingRow>
      <SettingRow label="模型" htmlFor="ai-model">
        <input id="ai-model" type="text" value={ai?.model ?? ''} onChange={(e) => set(['ai', 'model'], e.target.value)} placeholder="gpt-4o-mini" />
      </SettingRow>
      <SettingRow label="密钥环境变量名" htmlFor="ai-key-env"
        hint={envInvalid
          ? '变量名需以字母或下划线开头，仅含字母、数字、下划线（如 AI_API_KEY）；不要填写密钥明文，密钥须设置在服务端环境变量中。'
          : `密钥只从服务端环境变量读取，不入库、不回显；当前状态：${aiKeyReady ? '已配置' : '未配置'}`}>
        <input id="ai-key-env" type="text" pattern="[A-Za-z_][A-Za-z0-9_]*" placeholder="AI_API_KEY" aria-invalid={envInvalid}
          className={envInvalid ? 'input-invalid' : undefined}
          value={ai?.apiKeyEnv ?? 'AI_API_KEY'} onChange={(e) => set(['ai', 'apiKeyEnv'], e.target.value)} />
        <span className={`setting-state${aiKeyReady ? ' ready' : ''}`}>{aiKeyReady ? '已配置' : '未配置'}</span>
      </SettingRow>
      <div className="setting-grid">
        <SettingRow label="超时（毫秒）" htmlFor="ai-timeout">
          <input id="ai-timeout" type="number" min="1000" max="120000" value={ai?.timeoutMs ?? 20000}
            onChange={(e) => set(['ai', 'timeoutMs'], Number(e.target.value))} />
        </SettingRow>
        <SettingRow label="最大 token" htmlFor="ai-max-tokens">
          <input id="ai-max-tokens" type="number" min="100" max="8000" value={ai?.maxTokens ?? 1200}
            onChange={(e) => set(['ai', 'maxTokens'], Number(e.target.value))} />
        </SettingRow>
        <SettingRow label="温度" htmlFor="ai-temperature">
          <input id="ai-temperature" type="number" min="0" max="2" step="0.1" value={ai?.temperature ?? 0.2}
            onChange={(e) => set(['ai', 'temperature'], Number(e.target.value))} />
        </SettingRow>
      </div>
    </SettingGroup>
    <SettingGroup title="连通性测试" hint="使用已保存的配置发送一条极简请求，验证接口、模型与密钥是否可用；未保存的更改需先保存。">
      <SettingRow label="测试连接">
        <div className="settings-actions">
          <button type="button" disabled={testBusy} onClick={() => void testConnection()}>
            {testBusy ? '测试中…' : '测试连接'}
          </button>
          {testResult && <small className="settings-result">{testResult}</small>}
        </div>
      </SettingRow>
    </SettingGroup>
    </>
  );
}

function OpsSection({ announce, onSave, dirty }: SectionProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [info, setInfo] = useState('');
  const exportConfig = async () => {
    try {
      const r = await api.get<{ config: AppConfig; exportedAt: string; note: string }>('/config/export');
      const blob = new Blob([JSON.stringify(r.config, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `todo-config-${chinaDate()}.json`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setInfo('已导出配置（凭据已脱敏）');
      announce('配置已导出（凭据已脱敏）');
    } catch (e) { const msg = e instanceof Error ? e.message : '导出失败'; setInfo(msg); announce(msg, 'error'); }
  };
  const importConfig = async (file: File) => {
    if (dirty && !window.confirm('当前有未保存的配置更改，导入将覆盖它们，确认继续？')) return;
    if (!window.confirm('导入配置将覆盖当前系统设置，确认继续？')) return;
    try {
      const parsed = JSON.parse(await file.text()) as AppConfig;
      const result = await api.post<AppConfig>('/config/import', { config: parsed });
      onSave(result);
      setInfo('配置已导入并生效（凭据保留当前值）');
      announce('配置已导入并生效（凭据保留当前值）');
    } catch (e) { const msg = e instanceof Error ? `导入失败：${e.message}` : '导入失败'; setInfo(msg); announce(msg, 'error'); }
  };
  return (
    <>
      <SettingGroup title="配置备份与迁移" hint="导出的配置中 Secret 已脱敏；导入时保留当前 Secret，避免密钥泄露。">
        <div className="settings-actions">
          <button type="button" onClick={() => void exportConfig()}>导出配置 JSON</button>
          <button type="button" onClick={() => fileRef.current?.click()}>导入配置</button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void importConfig(f); e.target.value = ''; }} />
          {info && <small className="settings-result">{info}</small>}
        </div>
      </SettingGroup>
      <div className="settings-section-head settings-admin-head">
        <h2>系统能力</h2>
        <p>回收站、数据迁移、周期任务与可观测性均从系统接口即时读写，独立于上方配置草稿。</p>
      </div>
      <AdminSystemPanels />
    </>
  );
}

export function ConfigPage({ config, onSave }: { config: AppConfig; onSave: (c: AppConfig) => void | Promise<void> }) {
  const [draft, setDraft] = useState<AppConfig>(() => structuredClone(config));
  const [section, setSection] = useState<SectionKey>(initialSection);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const timerRef = useRef(0);
  const dirty = JSON.stringify(draft) !== JSON.stringify(config);
  const current = SECTIONS.find((s) => s.key === section)!;

  const announce = (text: string, kind: Notice['kind'] = 'success') => {
    setNotice({ kind, text });
    window.clearTimeout(timerRef.current);
    if (kind !== 'error') timerRef.current = window.setTimeout(() => setNotice(null), 4000);
  };
  useEffect(() => () => window.clearTimeout(timerRef.current), []);
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const set = (path: string[], value: unknown) => {
    const next = structuredClone(draft) as unknown as Record<string, unknown>;
    let cur = next;
    for (const k of path.slice(0, -1)) cur = cur[k] as Record<string, unknown>;
    cur[path[path.length - 1]] = value;
    setDraft(next as unknown as AppConfig);
  };
  const chooseSection = (key: SectionKey) => {
    setSection(key);
    const u = new URL(location.href);
    u.searchParams.set('settings', key);
    history.replaceState(history.state, '', `${u.pathname}${u.search}`);
  };
  const saveSection = async () => {
    if (!current.patchKey || saving) return;
    setSaving(true);
    try {
      const saved = await api.patch<AppConfig>('/config', { [current.patchKey]: draft[current.patchKey] });
      setDraft(saved);
      await onSave(saved);
      announce('已保存并生效');
    } catch (e) { announce(e instanceof Error ? `保存失败：${e.message}` : '保存失败', 'error'); }
    finally { setSaving(false); }
  };
  const discard = () => { setDraft(structuredClone(config)); announce('已放弃未保存的更改', 'info'); };

  // 配置导入等即时生效操作也会同步草稿，避免旧草稿误报未保存
  const syncConfig = (saved: AppConfig) => {
    setDraft(structuredClone(saved));
    return onSave(saved);
  };
  const props: SectionProps = { draft, set, announce, onSave: syncConfig, dirty };
  return (
    <div className="page settings-page">
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分区">
          <div className="settings-nav-title">系统设置</div>
          {SECTIONS.map((s) => (
            <button key={s.key} type="button" className={`settings-nav-item${section === s.key ? ' active' : ''}`}
              aria-current={section === s.key ? 'page' : undefined} onClick={() => chooseSection(s.key)}>
              <strong>{s.title}</strong><small>{s.desc}</small>
            </button>
          ))}
        </nav>
        <div className="settings-main">
          <div className="settings-header">
            <div>
              <h1>{current.title}</h1>
              <p>{current.desc}</p>
            </div>
            {current.patchKey && <div className="settings-header-actions">
              {dirty && <span className="settings-dirty" role="status">有未保存更改</span>}
              {dirty && <button type="button" onClick={discard}>放弃更改</button>}
              <button type="button" className="primary" disabled={saving || !dirty} onClick={() => void saveSection()}>
                {saving ? '保存中…' : '保存当前分区'}
              </button>
            </div>}
          </div>
          {notice && <div className={`settings-notice ${notice.kind}`} role="status">{notice.text}</div>}
          {section === 'brand' && <BrandSection {...props} />}
          {section === 'task' && <TaskSection {...props} />}
          {section === 'wecom' && <WecomSection {...props} />}
          {section === 'home' && <HomeSection {...props} />}
          {section === 'ai' && <AiSection {...props} />}
          {section === 'ops' && <OpsSection {...props} />}
        </div>
      </div>
    </div>
  );
}
