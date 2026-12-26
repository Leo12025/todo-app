import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
// 与服务端共用同一份环境配置，保证前端端口与 API 代理目标始终一致
import { WEB_PORT, HMR_PORT, HOST, API_PROXY_TARGET, ALLOWED_HOSTS } from './server/env.ts';

export default defineConfig({
  root: path.resolve(__dirname, 'web'),
  plugins: [react()],
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'shared'),
    },
  },
  build: {
    outDir: path.resolve(__dirname, 'dist/web'),
    emptyOutDir: true,
  },
  server: {
    host: HOST,
    // 自定义域名 / 反向代理访问时，把域名加入 ALLOWED_HOSTS（或 .env 中配置）
    allowedHosts: ALLOWED_HOSTS,
    port: WEB_PORT,
    // 端口被占用时直接报错，避免自动 +1 后与 API_PROXY_TARGET 不一致
    strictPort: true,
    hmr: { port: HMR_PORT },
    proxy: {
      // SSE 长连接：关闭代理超时，避免 60s 后被断开
      '/api': { target: API_PROXY_TARGET, changeOrigin: true, timeout: 0, proxyTimeout: 0 },
      '/uploads': { target: API_PROXY_TARGET, changeOrigin: true },
      // 品牌图标 / manifest 由服务端按配置渲染，开发模式需一并代理，避免被 Vite SPA 兜底返回 index.html
      '/brand': { target: API_PROXY_TARGET, changeOrigin: true },
    },
  },
});
