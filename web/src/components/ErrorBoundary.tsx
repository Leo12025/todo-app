import { Component } from 'react';
import type { ReactNode, ErrorInfo } from 'react';

// 防止单个组件渲染异常导致整页白屏
export default class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error('[render]', error, info.componentStack); }

  render() {
    if (this.state.error) {
      return (
        <div className="app" style={{ display: 'grid', placeItems: 'center', minHeight: '100vh' }}>
          <div style={{ textAlign: 'center', padding: 32 }}>
            <h2 style={{ fontSize: 18, marginBottom: 8 }}>页面出现异常</h2>
            <p style={{ color: '#64748B', fontSize: 13, marginBottom: 16 }}>{this.state.error.message}</p>
            <button className="primary" style={{ border: 0, borderRadius: 8, padding: '8px 20px', color: '#fff', background: 'var(--primary)' }}
              onClick={() => location.reload()}>重新加载</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
