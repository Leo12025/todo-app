import { useId, useRef, useState } from 'react';
import { useFocusTrap } from './a11y';
import type { HomeLayout } from '@shared/types';

const MODULE_LABEL: Record<string, string> = {
  metrics: '概览指标卡', attention: '需要关注', schedule: '本周排期（7 天轻量日历）', notes: '最近笔记',
  notices: '提醒与消息', projectLoad: '项目负载', recent: '最近动态',
};
const METRIC_LABEL: Record<string, string> = {
  mine: '我的待办', overdue: '已逾期', dueSoon: '即将到期',
  doneToday: '今日完成', unread: '未读提醒', completionRate: '完成率',
};

export function HomeLayoutDialog({ layout, source, onSave, onReset, onClose }: {
  layout: HomeLayout;
  source: 'default' | 'custom';
  onSave: (next: HomeLayout) => Promise<void>;
  onReset: () => Promise<void>;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(dialogRef, true, onClose);
  const [draft, setDraft] = useState<HomeLayout>({ ...layout, modules: [...layout.modules], metrics: [...layout.metrics] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const toggle = (key: 'modules' | 'metrics', id: string, checked: boolean) => {
    setDraft((d) => {
      const all = (key === 'modules' ? Object.keys(MODULE_LABEL) : Object.keys(METRIC_LABEL)) as string[];
      const order = [...d[key], ...all.filter((x) => !d[key].includes(x as never))] as string[];
      return { ...d, [key]: checked ? order.filter((x) => x === id || d[key].includes(x as never)) : d[key].filter((x) => x !== id) } as HomeLayout;
    });
  };

  const move = (key: 'modules' | 'metrics', id: string, delta: number) => {
    setDraft((d) => {
      const list = [...d[key]];
      const idx = list.indexOf(id as never);
      const to = idx + delta;
      if (idx < 0 || to < 0 || to >= list.length) return d;
      [list[idx], list[to]] = [list[to], list[idx]];
      return { ...d, [key]: list } as HomeLayout;
    });
  };

  const setNum = (key: 'attentionLimit' | 'noticeLimit' | 'recentLimit' | 'dueSoonDays', raw: string) => {
    setDraft((d) => ({ ...d, [key]: Number(raw) }));
  };

  const save = async () => {
    if (!draft.modules.length || !draft.metrics.length) {
      setError('至少保留一个模块和一张指标卡');
      return;
    }
    setBusy(true); setError('');
    try { await onSave(draft); }
    catch (e) { setError(e instanceof Error ? e.message : '保存失败'); }
    finally { setBusy(false); }
  };

  const reset = async () => {
    if (!window.confirm('恢复为全员默认布局？你当前的自定义设置将被清除。')) return;
    setBusy(true); setError('');
    try { await onReset(); }
    catch (e) { setError(e instanceof Error ? e.message : '恢复失败'); }
    finally { setBusy(false); }
  };

  const renderOrder = (key: 'modules' | 'metrics', labels: Record<string, string>) => {
    const all = Object.keys(labels);
    const ordered = [...draft[key], ...all.filter((x) => !draft[key].includes(x as never))];
    return (
      <div className="layout-options">
        {ordered.map((id, i) => {
          const on = draft[key].includes(id as never);
          const enabledIdx = on ? draft[key].indexOf(id as never) : -1;
          return (
            <div key={id} className={`layout-option${on ? ' on' : ''}`}>
              <label><input type="checkbox" checked={on} onChange={(e) => toggle(key, id, e.target.checked)} />{labels[id]}</label>
              <div className="layout-option-actions">
                <button disabled={!on || enabledIdx <= 0 || busy} onClick={() => move(key, id, -1)} title="上移">↑</button>
                <button disabled={!on || enabledIdx >= draft[key].length - 1 || busy} onClick={() => move(key, id, 1)} title="下移">↓</button>
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId} style={{ width: 'min(520px, 96vw)' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h3 id={titleId}>自定义工作台显示</h3><button onClick={onClose}>✕</button></div>
        <div className="modal-body">
          <div className="rec-notice">当前布局：{source === 'custom' ? '个人自定义（覆盖全员默认）' : '全员默认'}。仅影响你自己的工作台，不改变任务权限。</div>
          <div className="tool-group"><strong>模块显隐与顺序</strong>{renderOrder('modules', MODULE_LABEL)}</div>
          <div className="tool-group"><strong>概览指标卡</strong>{renderOrder('metrics', METRIC_LABEL)}</div>
          <div className="tool-group"><strong>数量与窗口</strong>
            <div className="form-grid-2">
              <label className="field"><span>「需要关注」条数（3–20）</span><input type="number" min={3} max={20} value={draft.attentionLimit} onChange={(e) => setNum('attentionLimit', e.target.value)} /></label>
              <label className="field"><span>「提醒与消息」条数（3–10）</span><input type="number" min={3} max={10} value={draft.noticeLimit} onChange={(e) => setNum('noticeLimit', e.target.value)} /></label>
              <label className="field"><span>「最近动态」条数（3–10）</span><input type="number" min={3} max={10} value={draft.recentLimit} onChange={(e) => setNum('recentLimit', e.target.value)} /></label>
              <label className="field"><span>即将到期天数（1–7）</span><input type="number" min={1} max={7} value={draft.dueSoonDays} onChange={(e) => setNum('dueSoonDays', e.target.value)} /></label>
            </div>
          </div>
          <label className="field"><span>快捷操作按钮</span><span><input type="checkbox" checked={draft.showActions} onChange={(e) => setDraft({ ...draft, showActions: e.target.checked })} /> 显示顶部快捷操作</span></label>
          {error && <div className="inline-error">{error}</div>}
        </div>
        <div className="modal-foot">
          <button disabled={busy} onClick={reset}>恢复默认</button>
          <button onClick={onClose}>取消</button>
          <button className="primary" disabled={busy} onClick={save}>{busy ? '保存中…' : '保存布局'}</button>
        </div>
      </div>
    </div>
  );
}
