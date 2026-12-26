import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import ErrorBoundary from './components/ErrorBoundary';
import './styles.css';

// 模块级守卫：避免 HMR / StrictMode 重挂载时重复 createRoot 触发两份启动请求
const container = document.getElementById('root')!;
let rootCreated = false;
export function mountApp() {
  if (rootCreated) return;
  rootCreated = true;
  // App 内部的启动 effect 有模块级幂等守卫 + 请求令牌，StrictMode 双调用不会重复发请求
  createRoot(container).render(
    <StrictMode><ErrorBoundary><App /></ErrorBoundary></StrictMode>,
  );
}
mountApp();
