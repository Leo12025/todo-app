import { useEffect, useId, useRef, useState } from 'react';
import { useFocusTrap } from './a11y';
import { api } from '../api';
import { NotificationPrefsPanel } from './SystemPanels';
import type { MeUser } from '../pages/Auth';
import type { TaskCreateDefaults, TaskDefaultAssignee, TaskDefaultDueDate } from '@shared/types';

export function ProfileDialog({ me, taskDefaults, onDefaultsSaved, onUpdated, onClose }: {
  me: MeUser;
  taskDefaults?: TaskCreateDefaults;
  onDefaultsSaved?: (next: TaskCreateDefaults) => void | Promise<void>;
  onUpdated: (u?: MeUser) => void | Promise<void>;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true, onClose);
  const [tab, setTab] = useState<'account' | 'notifications' | 'defaults'>('account');
  const [name, setName] = useState(me.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [countdown, setCountdown] = useState(0);
  const [pwBusy, setPwBusy] = useState(false);
  const [pwError, setPwError] = useState('');
  const [pwInfo, setPwInfo] = useState('');
  const [defaultsDraft, setDefaultsDraft] = useState<TaskCreateDefaults>(taskDefaults ?? { dueDate: 'today', assignee: 'me' });
  const [defaultsBusy, setDefaultsBusy] = useState(false);
  const [defaultsError, setDefaultsError] = useState('');
  const [defaultsInfo, setDefaultsInfo] = useState('');

  useEffect(() => { setName(me.name); }, [me.name]);
  useEffect(() => {
    if (taskDefaults) setDefaultsDraft(taskDefaults);
  }, [taskDefaults]);
  useEffect(() => {
    if (countdown <= 0) return;
    const t = setTimeout(() => setCountdown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [countdown]);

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
    if (busy || !window.confirm('确定取消企业微信绑定？之后需使用账号密码登录且无法用验证码改密。')) return;
    setBusy(true); setError(''); setInfo('');
    try {
      await api.post('/auth/wecom/unbind', {});
      await onUpdated();
      setInfo('已取消企业微信绑定');
    } catch (e) { setError(e instanceof Error ? e.message : '解绑失败'); }
    finally { setBusy(false); }
  };

  const sendCode = async () => {
    if (pwBusy || countdown > 0) return;
    setPwBusy(true); setPwError(''); setPwInfo('');
    try {
      const r = await api.post<{ cooldownSeconds: number }>('/auth/password/code', {});
      setCountdown(r.cooldownSeconds);
      setPwInfo('验证码已发送至企业微信，5 分钟内有效');
    } catch (e) { setPwError(e instanceof Error ? e.message : '发送失败'); }
    finally { setPwBusy(false); }
  };

  const changePassword = async () => {
    if (pwBusy) return;
    if (newPassword.length < 8) { setPwError('新密码至少 8 位'); return; }
    if (newPassword !== confirmPassword) { setPwError('两次输入的密码不一致'); return; }
    setPwBusy(true); setPwError(''); setPwInfo('');
    try {
      await api.post('/auth/password', { code: code.trim(), newPassword });
      setCode(''); setNewPassword(''); setConfirmPassword('');
      setPwInfo('密码已修改，其他设备的登录会话已退出');
    } catch (e) { setPwError(e instanceof Error ? e.message : '修改失败'); }
    finally { setPwBusy(false); }
  };

  const saveDefaults = async () => {
    if (defaultsBusy) return;
    setDefaultsBusy(true); setDefaultsError(''); setDefaultsInfo('');
    try {
      const next = await api.patch<TaskCreateDefaults>('/task-defaults', defaultsDraft);
      setDefaultsDraft(next);
      await onDefaultsSaved?.(next);
      setDefaultsInfo('新建任务默认值已保存');
    } catch (e) { setDefaultsError(e instanceof Error ? e.message : '保存失败'); }
    finally { setDefaultsBusy(false); }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId} style={{ width: 'min(560px, 96vw)' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3 id={titleId}>个人设置</h3><button onClick={onClose}>✕</button></div>
        <div className="profile-tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'account'} className={tab === 'account' ? 'on' : ''} onClick={() => setTab('account')}>账号与绑定</button>
          <button role="tab" aria-selected={tab === 'notifications'} className={tab === 'notifications' ? 'on' : ''} onClick={() => setTab('notifications')}>通知偏好</button>
          <button role="tab" aria-selected={tab === 'defaults'} className={tab === 'defaults' ? 'on' : ''} onClick={() => setTab('defaults')}>新建任务默认</button>
        </div>
        <div className="modal-body">
          {tab === 'notifications' ? <NotificationPrefsPanel /> : tab === 'defaults' ? <>
          <div className="rec-notice">仅影响你新建任务时的预填值；从日历某天点击「+」新建时会以该日期为准，表单内仍可随时修改。</div>
          <label className="field"><span>默认截止日期</span>
            <select value={defaultsDraft.dueDate} onChange={(e) => {
              setDefaultsDraft((d) => ({ ...d, dueDate: e.target.value as TaskDefaultDueDate }));
              setDefaultsInfo('');
            }}>
              <option value="today">今天</option>
              <option value="tomorrow">明天</option>
              <option value="none">不设置（未排期）</option>
            </select></label>
          <label className="field"><span>项目任务默认负责人</span>
            <select value={defaultsDraft.assignee} onChange={(e) => {
              setDefaultsDraft((d) => ({ ...d, assignee: e.target.value as TaskDefaultAssignee }));
              setDefaultsInfo('');
            }}>
              <option value="me">本人</option>
              <option value="projectOwner">项目负责人</option>
              <option value="none">未分配</option>
            </select></label>
          <div className="rec-notice">个人空间任务始终归属本人，不适用负责人设置；选择「项目负责人」时，切换所属项目会联动预填该项目的负责人。</div>
          {defaultsError && <div className="inline-error">{defaultsError}</div>}
          {defaultsInfo && <div className="saved-tip">{defaultsInfo}</div>}
          </> : <>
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
          <div className="tool-group" style={{ marginTop: 16 }}>
            <strong>修改登录密码</strong>
            {me.wecomUserId ? (
              <>
                <div className="rec-notice" style={{ marginBottom: 10 }}>验证码将通过企业微信应用消息发送到你绑定的企微账号。</div>
                <div className="task-set-add" style={{ marginBottom: 10 }}>
                  <input value={code} maxLength={6} inputMode="numeric" placeholder="6 位验证码"
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
                  <button disabled={pwBusy || countdown > 0} onClick={sendCode}>
                    {countdown > 0 ? `${countdown}s 后重发` : '发送验证码'}
                  </button>
                </div>
                <label className="field"><span>新密码（至少 8 位）</span>
                  <input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} /></label>
                <label className="field"><span>确认新密码</span>
                  <input type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} /></label>
                <button className="primary" disabled={pwBusy || !code || !newPassword || !confirmPassword} onClick={changePassword}>
                  {pwBusy ? '提交中…' : '确认修改密码'}
                </button>
              </>
            ) : <div className="rec-notice">请先绑定企业微信，通过企微验证码验证身份后才能修改密码。</div>}
            {pwError && <div className="inline-error">{pwError}</div>}
            {pwInfo && <div className="saved-tip">{pwInfo}</div>}
          </div>
          {error && <div className="inline-error">{error}</div>}
          {info && <div className="saved-tip">{info}</div>}
            </>}
        </div>
        <div className="modal-foot">
          <button onClick={onClose}>关闭</button>
          {tab === 'account' && <button className="primary" disabled={busy || !name.trim() || name.trim() === me.name} onClick={saveName}>{busy ? '保存中…' : '保存姓名'}</button>}
          {tab === 'defaults' && <button className="primary" disabled={defaultsBusy || !taskDefaults
            || (defaultsDraft.dueDate === taskDefaults.dueDate && defaultsDraft.assignee === taskDefaults.assignee)}
            onClick={() => void saveDefaults()}>{defaultsBusy ? '保存中…' : '保存默认值'}</button>}
        </div>
      </div>
    </div>
  );
}
