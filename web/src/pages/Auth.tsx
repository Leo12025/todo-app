import { useEffect, useState, type CSSProperties } from 'react';
import { api } from '../api';
import { BrandLogo, applyBrandChrome } from '../components/BrandLogo';
import type { ApiResponse } from '@shared/types';

export interface MeUser {
  id: string; name: string; role: 'admin' | 'member'; username: string; wecomUserId: string | null;
}
const brandFallback = { name: '序点', primaryColor: '#2563EB' };

async function raw<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/auth${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await res.json() as ApiResponse<T>;
  if (json.code !== 0) throw new Error(json.message || '请求失败');
  return json.data;
}

export function AuthShell({ children, subtitle, brand }: { children: React.ReactNode; subtitle: string; brand: typeof brandFallback }) {
  // 登录 / 绑定页同样跟随品牌配置；图标由 /brand/favicon.svg 在服务端实时渲染
  useEffect(() => applyBrandChrome(brand), [brand.name, brand.primaryColor]);
  return (
    <div className="auth-page" style={{ '--primary': brand.primaryColor } as CSSProperties}>
      <div className="auth-left">
        <div className="auth-brand"><div className="auth-mark"><BrandLogo size={24} /></div><span>{brand.name}</span></div>
        <div className="auth-pitch">
          <h1>把待办，<br />交给该做的人。</h1>
          <p>{subtitle}</p>
        </div>
        <div className="auth-foot">XUDIAN · 内部任务协作系统 · MiSans</div>
      </div>
      <div className="auth-right">{children}</div>
    </div>
  );
}

export function LoginPage({ onLogin }: { onLogin: (u: MeUser) => void }) {
  const [brand, setBrand] = useState(brandFallback);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [wecomReal, setWecomReal] = useState(false);
  const [demoMode, setDemoMode] = useState(true);
  const [demoOpen, setDemoOpen] = useState(false);
  const [demoList, setDemoList] = useState<{ wecomUserId: string; wecomName: string }[]>([]);
  const params = new URLSearchParams(location.search);

  useEffect(() => {
    api.get<typeof brandFallback>('/auth/brand').then(setBrand).catch(() => {});
    api.get<{ real: boolean; enabled: boolean; demoMode: boolean }>('/auth/wecom/config')
      .then((c) => { setWecomReal(c.real); setDemoMode(c.demoMode); }).catch(() => {});
    const err = params.get('error');
    if (err) setError(err);
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setError(''); setBusy(true);
    try { onLogin(await raw<MeUser>('/login', { username, password })); }
    catch (e) { setError(e instanceof Error ? e.message : '登录失败'); }
    finally { setBusy(false); }
  };

  const startWecom = async () => {
    setError(''); setBusy(true);
    try {
      const info = await api.get<{ url: string; real: boolean }>('/auth/wecom/url');
      if (info.real && info.url) { location.href = info.url; return; }
      if (!demoMode) { setError('企业微信凭据未配置且演示模式已关闭，请联系管理员'); return; }
      setDemoList([
        { wecomUserId: 'demo-zhouning', wecomName: 'admin（企微演示）' },
        { wecomUserId: 'demo-linxiao', wecomName: '成员（企微演示）' },
        { wecomUserId: 'demo-unbound', wecomName: '未绑定成员（演示）' },
      ]);
      setDemoOpen(true);
    } catch (e) { setError(e instanceof Error ? e.message : '企业微信登录失败'); }
    finally { setBusy(false); }
  };

  const demoScan = async (wecomUserId: string, wecomName: string) => {
    setBusy(true); setError('');
    try {
      const r = await raw<{ bound: boolean; ticket?: string; redirect?: string }>('/wecom/demo-login', { wecomUserId, wecomName });
      if (r.bound) { onLogin(await api.get<MeUser>('/auth/me')); }
      else if (r.ticket) { location.href = r.redirect ?? '/bind'; }
    } catch (e) { setError(e instanceof Error ? e.message : '演示登录失败'); }
    finally { setBusy(false); }
  };

  return (
    <AuthShell subtitle="登录后查看分配给你的任务、留言与进度。" brand={brand}>
      <div className="auth-card">
        <h2>欢迎回来</h2>
        <p className="auth-hint">使用内部账号或企业微信登录</p>
        <form onSubmit={submit} className="auth-form">
          <label>用户名<input autoFocus value={username} onChange={(e) => setUsername(e.target.value)} placeholder="如 admin" /></label>
          <label>密码<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="请输入密码" /></label>
          {error && <div className="auth-error">{error}</div>}
          <button className="auth-submit" disabled={busy}>{busy ? '请稍候…' : '登录'}</button>
        </form>
        <div className="auth-divider"><span>或</span></div>
        <button className="auth-wecom" onClick={startWecom} disabled={busy}><span className="wecom-icon">微</span> 企业微信登录</button>
      </div>

      {demoOpen && (
        <div className="modal-mask" onClick={() => setDemoOpen(false)}>
          <div className="modal demo-modal" onClick={(e) => e.stopPropagation()}>
            <h3>企业微信扫码（演示）</h3>
            <p className="muted">未配置企微凭据，选择一个模拟身份完成扫码登录：</p>
            <div className="demo-list">
              {demoList.map((d) => (
                <button key={d.wecomUserId} onClick={() => demoScan(d.wecomUserId, d.wecomName)} disabled={busy}>
                  <span className="wecom-icon">微</span>
                  <span><b>{d.wecomName}</b><small>{d.wecomUserId}</small></span>
                  <span className="arrow">→</span>
                </button>
              ))}
            </div>
            <p className="auth-note">绑定过的身份直达首页；未绑定的身份会跳转到绑定页。</p>
          </div>
        </div>
      )}
    </AuthShell>
  );
}

export function BindPage({ onBound }: { onBound: (u: MeUser) => void }) {
  const [brand, setBrand] = useState(brandFallback);
  const params = new URLSearchParams(location.search);
  const ticket = params.get('ticket') ?? '';
  const [identity, setIdentity] = useState<{ wecomUserId: string; wecomName: string } | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<'bind' | 'register'>('bind');
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.get<typeof brandFallback>('/auth/brand').then(setBrand).catch(() => {});
    if (!ticket) { setError('缺少绑定票据'); return; }
    api.get<{ wecomUserId: string; wecomName: string }>(`/auth/wecom/ticket/${encodeURIComponent(ticket)}`)
      .then((r) => { setIdentity(r); setUsername(r.wecomUserId); setName(r.wecomName); })
      .catch((e) => setError(e instanceof Error ? e.message : '绑定链接无效'));
  }, [ticket]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setError('');
    if (tab === 'register' && password !== confirm) { setError('两次输入的密码不一致'); return; }
    setBusy(true);
    try {
      const user = tab === 'register'
        ? await raw<MeUser>('/bind/register', { ticket, username, name, password })
        : await raw<MeUser>('/bind', { ticket, username, password });
      onBound(user);
    } catch (e) { setError(e instanceof Error ? e.message : (tab === 'register' ? '注册失败' : '绑定失败')); }
    finally { setBusy(false); }
  };

  const isDemo = identity?.wecomUserId?.startsWith('demo-');
  return (
    <AuthShell subtitle="首次使用企业微信登录，可绑定已有账号或注册新账号。" brand={brand}>
      <div className="auth-card">
        <h2>{tab === 'register' ? '注册新账号' : '绑定企业微信'}</h2>
        <p className="auth-hint">{tab === 'register' ? '新账号默认无项目权限，注册后请联系管理员分配' : '绑定后，下次扫码将直接进入首页'}</p>
        <div className="bind-identity">
          <span className="wecom-icon">微</span>
          <div><b>{identity?.wecomName ?? '正在读取企微身份…'}</b><small>{identity?.wecomUserId ?? ticket}</small></div>
        </div>
        <div className="segmented auth-tabs">
          <button type="button" className={tab === 'bind' ? 'on' : ''} onClick={() => { setTab('bind'); setError(''); }}>绑定已有账号</button>
          <button type="button" className={tab === 'register' ? 'on' : ''} onClick={() => { setTab('register'); setError(''); }}>注册新账号</button>
        </div>
        <form onSubmit={submit} className="auth-form">
          {tab === 'register' && <label>姓名<input value={name} onChange={(e) => setName(e.target.value)} placeholder="企微通讯录姓名" /></label>}
          <label>用户名<input autoFocus value={username} onChange={(e) => setUsername(e.target.value)}
            placeholder={tab === 'register' ? '默认企微 UserID，可修改' : '如 admin'} /></label>
          <label>密码<input type="password" value={password} onChange={(e) => setPassword(e.target.value)}
            placeholder={tab === 'register' ? '至少 8 位' : '验证账号所有权'} /></label>
          {tab === 'register' && <label>确认密码<input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder="再次输入密码" /></label>}
          {tab === 'register' && isDemo && <div className="auth-error">演示身份不支持注册新账号，请绑定已有账号</div>}
          {error && <div className="auth-error">{error}</div>}
          <button className="auth-submit" disabled={busy || !identity || (tab === 'register' && isDemo)}>
            {busy ? '处理中…' : (tab === 'register' ? '注册并登录' : '确认绑定并登录')}
          </button>
        </form>
        <button className="auth-back" onClick={() => { location.href = '/login'; }}>← 返回登录</button>
      </div>
    </AuthShell>
  );
}
