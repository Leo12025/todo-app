// 必须最先求值：把 .env 注入 process.env，供 db.ts / auth.ts 等读取
import { SERVER_PORT, WEB_PORT, HOST, HMR_PORT, PUBLIC_BASE_URL, SEPARATE_DEV, ALLOWED_HOSTS } from './env.js';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { api } from './routes/index.js';
import { social } from './routes/social.js';
import { extensions } from './routes/extensions.js';
import { analytics } from './routes/analytics.js';
import { home } from './routes/home.js';
import { authRoutes } from './routes/auth.js';
import { requireAuth } from './auth.js';
import { UPLOAD_DIR } from './db.js';
import './jobs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const app = express();

app.use(express.json({ limit: '2mb' }));
// 认证接口公开（登录/二维码/回调/绑定），业务接口统一鉴权
app.use('/api/auth', authRoutes);
app.use('/api', requireAuth);
app.use('/api', api);
app.use('/api', social);
app.use('/api', extensions);
app.use('/api', analytics);
app.use('/api', home);

// 附件属于内部数据，必须登录后才能访问
app.use('/uploads', requireAuth, express.static(UPLOAD_DIR));

const isProd = process.env.NODE_ENV === 'production';
if (isProd) {
  const webDir = path.join(ROOT, 'dist/web');
  app.use(express.static(webDir));
  app.get('*', (_req, res) => res.sendFile(path.join(webDir, 'index.html')));
} else if (SEPARATE_DEV) {
  // 分离模式：后端只提供 API，前端由 npm run dev:web（WEB_PORT）独立启动并代理到这里
  console.log(`[server] API-only mode, web dev server expected at http://localhost:${WEB_PORT}`);
} else {
  const { createServer } = await import('vite');
  const vite = await createServer({
    root: path.join(ROOT, 'web'),
    // middlewareMode 同样会经过 Vite 的 Host 校验，白名单必须与 vite.config.ts 一致
    server: { middlewareMode: true, hmr: { port: HMR_PORT }, allowedHosts: ALLOWED_HOSTS },
    appType: 'spa',
  });
  app.use(vite.middlewares);
}

// 示例图片（用内联 SVG 代替真实照片，便于演示）
app.get('/uploads/sample-window.svg', requireAuth, (_req, res) => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800">
  <defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#cfe8f3"/><stop offset="1" stop-color="#f6e6cf"/>
  </linearGradient></defs>
  <rect width="1200" height="800" fill="url(#sky)"/>
  <rect x="80" y="60" width="1040" height="680" rx="8" fill="none" stroke="#8b6f4e" stroke-width="24"/>
  <line x1="600" y1="60" x2="600" y2="740" stroke="#8b6f4e" stroke-width="18"/>
  <line x1="80" y1="400" x2="1120" y2="400" stroke="#8b6f4e" stroke-width="18"/>
  <circle cx="860" cy="600" r="46" fill="#3a3a3a"/><circle cx="845" cy="555" r="20" fill="#3a3a3a"/>
  <circle cx="905" cy="555" r="20" fill="#3a3a3a"/><ellipse cx="880" cy="625" rx="26" ry="16" fill="#e8d8b8"/>
  <text x="600" y="760" text-anchor="middle" font-family="sans-serif" font-size="28" fill="#8b6f4e">窗边 · 演示图</text>
</svg>`;
  res.type('image/svg+xml').send(svg);
});

// 全局错误处理：统一返回 JSON，避免 Express 默认 HTML 错误页（含堆栈）导致前端解析失败
app.use((err: Error & { type?: string; status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const parseFailed = err.type === 'entity.parse.failed' || err.type === 'entity.too.large';
  const status = parseFailed ? 400 : (err.status && err.status < 500 ? err.status : 500);
  console.error('[error]', err.message);
  if (!res.headersSent) {
    res.status(status).json({ code: status, data: null, message: parseFailed ? '请求内容无效或过大' : (isProd ? '服务器内部错误' : err.message) });
  }
});

const shownHost = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST;
app.listen(SERVER_PORT, HOST, () => {
  console.log(`[server] http://${shownHost}:${SERVER_PORT} (${isProd ? 'production' : 'development'})`);
  console.log(`[server] host=${HOST} webPort=${WEB_PORT} publicBase=${PUBLIC_BASE_URL}`);
});
