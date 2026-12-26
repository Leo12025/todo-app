import type { ReactNode } from 'react';

/** 统一页面外壳：与工作台一致的宽容器、26px 标题层与右侧主操作区 */
export function PageShell({ title, subtitle, actions, children, className = '', fullBleed = false }: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  /** 消息中心等需要铺满可用高度的页面使用 */
  fullBleed?: boolean;
}) {
  return (
    <div className={`page shell-page${fullBleed ? ' shell-page-full' : ''}${className ? ` ${className}` : ''}`}>
      <div className="shell-head">
        <div className="shell-head-text">
          <h1>{title}</h1>
          {subtitle && <div className="shell-subtitle">{subtitle}</div>}
        </div>
        {actions && <div className="shell-actions">{actions}</div>}
      </div>
      <div className="shell-body">{children}</div>
    </div>
  );
}

/** 与工作台指标卡同款的摘要卡片，可点击时渲染为按钮 */
export function PageMetric({ label, value, hint, tone = '', onClick }: {
  label: string;
  value: ReactNode;
  hint?: string;
  tone?: 'blue' | 'red' | 'yellow' | 'green' | '';
  onClick?: () => void;
}) {
  const cls = `home-metric${tone ? ` ${tone}` : ''}`;
  const inner = <>
    <span className="metric-label">{label}</span>
    <strong>{value}</strong>
    {hint && <small>{hint}</small>}
  </>;
  return onClick
    ? <button type="button" className={cls} onClick={onClick}>{inner}</button>
    : <div className={cls}>{inner}</div>;
}
