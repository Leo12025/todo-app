import { Component } from 'react';
import type { ReactNode, ErrorInfo } from 'react';

// 防止单个组件渲染异常导致整页白屏；提供重试、返回工作台与可折叠错误详情
export default class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null; stack: string }
> {
  state = { error: null as Error | null, stack: '' };

  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[render]', error, info.componentStack);
    this.setState({ stack: info.componentStack ?? '' });
  }

  private retry = () => { this.setState({ error: null, stack: '' }); };
  private goHome = () => { window.location.href = '/'; };

  render() {
    if (this.state.error) {
      const detail = [this.state.error.stack, this.state.stack].filter(Boolean).join('\n\n组件栈：\n');
      return (
        <div className="app" style={{ display: 'grid', placeItems: 'center', minHeight: '100dvh' }}>
          <div className="retry-panel" style={{ maxWidth: 560, width: 'min(560px, 92vw)', display: 'block', padding: 24 }}>
            <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>页面出现异常</h2>
            <p style={{ color: 'var(--muted)', fontSize: 13, margin: '0 0 16px', overflowWrap: 'anywhere' }}>
              {this.state.error.message || '未知渲染错误'}
            </p>
            <div className="panel-actions">
              <button type="button" className="primary" onClick={this.retry}>重试</button>
              <button type="button" onClick={this.goHome}>返回工作台</button>
              <button type="button" onClick={() => window.location.reload()}>重新加载</button>
            </div>
            <details className="error-details" style={{ marginTop: 16 }}>
              <summary>查看错误详情</summary>
              <pre>{detail || '暂无堆栈信息'}</pre>
            </details>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
