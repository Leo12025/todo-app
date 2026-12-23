import { useEffect, useState } from 'react';
import { api } from '../api';
import type { MeUser } from '../pages/Auth';

export function ProfileDialog({ me, onUpdated, onClose }: {
  me: MeUser;
  onUpdated: (u?: MeUser) => void | Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(me.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');

  useEffect(() => { setName(me.name); }, [me.name]);

  const saveName = async () => {
    if (busy || !name.trim()) return;
    setBusy(true); setError(''); setInfo('');
    try {
      const updated = await api.patch<MeUser>('/auth/profile', { name: name.trim() });
      await onUpdated(updated);
      setInfo('姓名已更新');
    } catch (e) { setError(e instanceof Error ? e.message : '保存失败'); }
    finally { setBusy(false); }
  };

  const bindWecom = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const r = await api.post<{ url: string; real: boolean }>('/auth/wecom/bind/start', {});
      if (!r.url || !r.real) throw new Error('企业微信凭据未配置，请联系管理员');
      location.href = r.url;
    } catch (e) { setError(e instanceof Error ? e.message : '发起绑定失败'); setBusy(false); }
  };

  const unbindWecom = async () => {
    if (busy || !window.confirm('确定取消企业微信绑定？之后需使用账号密码登录。')) return;
    setBusy(true); setError(''); setInfo('');
    try {
      await api.post('/auth/wecom/unbind', {});
      await onUpdated();
      setInfo('已取消企业微信绑定');
    } catch (e) { setError(e instanceof Error ? e.message : '解绑失败'); }
    finally { setBusy(false); }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="个人设置" style={{ width: 'min(440px, 96vw)' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3>个人设置</h3><button onClick={onClose}>✕</button></div>
        <div className="modal-body">
          <label className="field"><span>显示姓名</span>
            <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void saveName(); }} /></label>
          <div className="rec-notice">登录账号 <b>{me.username || '—'}</b> · 角色 {me.role === 'admin' ? '管理员' : '普通成员'}</div>
          <div className="tool-group" style={{ marginTop: 16 }}>
            <strong>企业微信绑定</strong>
            <div className="rec-notice" style={{ marginBottom: 10 }}>
              {me.wecomUserId ? `已绑定：${me.wecomUserId}` : '尚未绑定；绑定后可使用企业微信扫码登录并接收应用消息推送。'}
            </div>
            {me.wecomUserId
              ? <button className="danger" disabled={busy} onClick={unbindWecom}>取消绑定</button>
              : <button className="primary" disabled={busy} onClick={bindWecom}>{busy ? '跳转中…' : '绑定企业微信'}</button>}
          </div>
          {error && <div className="inline-error">{error}</div>}
          {info && <div className="saved-tip">{info}</div>}
        </div>
        <div className="modal-foot">
          <button onClick={onClose}>关闭</button>
          <button className="primary" disabled={busy || !name.trim() || name.trim() === me.name} onClick={saveName}>{busy ? '保存中…' : '保存姓名'}</button>
        </div>
      </div>
    </div>
  );
}
