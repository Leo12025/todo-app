import type { ReactNode } from 'react';

/** 页面/卡片加载骨架，lines 控制行数，cards 为真时渲染卡片网格 */
export function LoadingSkeleton({ lines = 3, cards = false, label = '加载中' }: {
  lines?: number; cards?: boolean; label?: string;
}) {
  const widths = ['w80', 'w60', 'w100', 'w40', 'w80', 'w60'];
  if (cards) return (
    <div className="skeleton skeleton-cards" role="status" aria-label={label}>
      {Array.from({ length: lines }, (_, i) => (
        <div className="skeleton-card" key={i} aria-hidden="true">
          <div className={`skeleton-line ${widths[i % widths.length]}`} />
          <div className="skeleton-line w40" style={{ marginTop: 14, height: 24 }} />
        </div>
      ))}
    </div>
  );
  return (
    <div className="skeleton" role="status" aria-label={label}>
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className={`skeleton-line ${widths[i % widths.length]}`} aria-hidden="true" />
      ))}
    </div>
  );
}

export function InlineLoading({ label = '加载中…' }: { label?: string }) {
  return <span className="inline-loading" role="status">{label}</span>;
}

/** 统一错误态：展示原因 + 重试按钮（可附带额外操作） */
export function RetryPanel({ message, onRetry, busy = false, children }: {
  message: string; onRetry: () => void; busy?: boolean; children?: ReactNode;
}) {
  return (
    <div className="retry-panel" role="alert">
      <span className="retry-text">{message}</span>
      <button type="button" className="primary" disabled={busy} onClick={onRetry}>{busy ? '重试中…' : '重试'}</button>
      {children}
    </div>
  );
}
