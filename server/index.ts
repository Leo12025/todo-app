// 必须最先求值：把 .env 注入 process.env，供 db.ts / auth.ts 等读取
import { SERVER_PORT, WEB_PORT, HOST, HMR_PORT, PUBLIC_BASE_URL, SEPARATE_DEV, ALLOWED_HOSTS, TRUST_PROXY } from './env.js';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { api } from './routes/index.js';
import { social } from './routes/social.js';
import { extensions } from './routes/extensions.js';
import { analytics } from './routes/analytics.js';
import { home } from './routes/home.js';
import { messageCenter } from './messageCenter.js';
import { authRoutes } from './routes/auth.js';
import { brandRoutes } from './routes/brand.js';
import { wecomRoutes } from './routes/wecom.js';
import { tagRoutes } from './routes/tags.js';
import { recordRoutes } from './routes/records.js';
import { aiRoutes } from './routes/ai.js';
import { collectionRoutes } from './routes/collections.js';
import { personalRoutes } from './routes/personal.js';
import { reportRoutes } from './routes/reports.js';
import { noteRoutes } from './routes/notes.js';
import { systemRoutes } from './routes/system.js';
import { recurrenceRoutes } from './recurrence.js';
import { calendarEvents } from './routes/calendarEvents.js';
import { requireAuth } from './auth.js';
import { DATA_DIR, UPLOAD_DIR, db, releaseInstanceLock } from './db.js';
import { projectRow, canViewProject, NO_PERMISSION, rebuildProjectMembers, visibleTaskWhere } from './visibility.js';
import { seedTagSystem, migrateLegacyTags, needsLegacyMigration } from './tags.js';
import { securityHeaders, originGuard, writeRateLimit, requestContext, flushAccessLogs } from './hardening.js';
import { eventsRouter, liveStats } from './events.js';
import { closeDistributed } from './distributed.js';
import { contentDispositionOf } from './attachments.js';
import { isInlineImageUrl } from '@shared/attachments';
import './jobs.js';

// 系统标签幂等初始化；首次升级或中断补偿时把旧 tasks.tags 字符串迁移到 task_tags
if (seedTagSystem() || needsLegacyMigration()) migrateLegacyTags();
rebuildProjectMembers();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY) app.set('trust proxy', TRUST_PROXY);

// 全局上下文与防护：安全响应头、请求 ID/耗时日志、跨站 Origin 兜底
app.use(securityHeaders, requestContext, originGuard);

if (process.cwd() !== ROOT) {
  console.warn(`[server] 工作目录 ${process.cwd()} 与项目根 ${ROOT} 不一致，请从项目根启动以加载 .env`);
}

// 健康检查：供反向代理与运维探针使用，不暴露业务数据
app.get('/api/health', (_req, res) => {
  try {
    db.prepare('SELECT 1').get();
    const version = (db.prepare('SELECT MAX(version) AS v FROM migrations').get() as { v: number | null }).v ?? 0;
    res.json({ ok: true, db: 'ok', migrations: version, realtime: liveStats().subscribers });
  } catch {
    res.status(503).json({ ok: false, db: 'error' });
  }
});

app.use(express.json({ limit: '2mb' }));
// 品牌图标 / manifest 按 app_config 实时渲染，须放在 /api 鉴权与静态资源之前
app.use('/brand', brandRoutes);
// 认证接口公开（登录/二维码/回调/绑定），业务接口统一鉴权
app.use('/api/auth', authRoutes);
// 企微 API 接收回调由企微服务器无 Cookie 访问，必须放在 /api 鉴权之前
app.use('/api/wecom', wecomRoutes);
app.use('/api', requireAuth);
// 标注接口接收 PNG base64（上限 8MB，编码后约 11MB），仅对已登录请求单独放宽 body 上限
app.use('/api/attachments/:id/annotate', express.json({ limit: '12mb' }));
app.use('/api', writeRateLimit);
app.use('/api', eventsRouter);
app.use('/api', api);
app.use('/api', social);
app.use('/api', extensions);
app.use('/api', analytics);
app.use('/api', home);
app.use('/api', messageCenter);
app.use('/api', tagRoutes);
app.use('/api', recordRoutes);
app.use('/api', aiRoutes);
app.use('/api', collectionRoutes);
app.use('/api', personalRoutes);
app.use('/api', reportRoutes);
app.use('/api', noteRoutes);
app.use('/api', systemRoutes);
app.use('/api', recurrenceRoutes);
app.use('/api', calendarEvents);

// 附件属于内部数据：必须登录，且所属项目对当前用户可见
app.use('/uploads', requireAuth, (req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const file = path.basename(req.path);
  const url = `/uploads/${file}`;
  if (file === 'sample-design.svg') return next(); // 内置示例图由下方专用路由提供
  const vt = visibleTaskWhere(req.authUser!, 't');
  const ref = db.prepare(`SELECT t.project_id, a.file_name FROM attachments a JOIN tasks t ON t.id=a.task_id
      WHERE a.url=? AND t.deleted_at IS NULL${vt.sql}
    UNION SELECT t.project_id, a.file_name FROM attachment_versions v
      JOIN attachments a ON a.id=v.attachment_id JOIN tasks t ON t.id=a.task_id
      WHERE v.url=? AND t.deleted_at IS NULL${vt.sql} LIMIT 1`)
    .get(url, ...vt.params, url, ...vt.params) as { project_id: string; file_name: string } | undefined;
  if (!ref) return res.status(404).json({ code: 404, data: null, message: '附件不存在' });
  const p = projectRow(ref.project_id);
  if (!p || !canViewProject(req.authUser!, p)) {
    return res.status(403).json({ code: 403, data: null, message: NO_PERMISSION });
  }
  // 仅允许浏览器内联展示已识别的图片，其余附件一律下载，避免同源 HTML/SVG 执行
  const inline = isInlineImageUrl(url);
  res.setHeader('Content-Disposition', contentDispositionOf(ref.file_name || file, inline));
  next();
}, express.static(UPLOAD_DIR));

// 示例图片（内联 SVG 模拟视觉稿，便于演示）。必须放在 Vite/静态 fallback 之前，
// 否则开发模式会被 Vite 的 SPA 兜底抢先返回 index.html，导致附件缩略图加载失败。
app.get('/uploads/sample-design.svg', requireAuth, (_req, res) => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800">
  <rect width="1200" height="800" fill="#f8fafc"/>
  <rect width="1200" height="72" fill="#172554"/>
  <text x="48" y="44" font-family="sans-serif" font-size="26" fill="#ffffff">星河科技</text>
  <rect x="48" y="120" width="520" height="280" rx="12" fill="#dbeafe"/>
  <text x="80" y="180" font-family="sans-serif" font-size="34" fill="#1e3a8a">首页视觉稿</text>
  <rect x="80" y="210" width="300" height="16" rx="8" fill="#93c5fd"/>
  <rect x="80" y="246" width="380" height="16" rx="8" fill="#bfdbfe"/>
  <rect x="80" y="282" width="240" height="16" rx="8" fill="#bfdbfe"/>
  <rect x="600" y="120" width="552" height="280" rx="12" fill="#e0e7ff"/>
  <circle cx="876" cy="260" r="96" fill="#a5b4fc"/>
  <rect x="648" y="340" width="456" height="16" rx="8" fill="#c7d2fe"/>
  <rect x="48" y="440" width="344" height="200" rx="12" fill="#ffffff" stroke="#e2e8f0" stroke-width="2"/>
  <rect x="428" y="440" width="344" height="200" rx="12" fill="#ffffff" stroke="#e2e8f0" stroke-width="2"/>
  <rect x="808" y="440" width="344" height="200" rx="12" fill="#ffffff" stroke="#e2e8f0" stroke-width="2"/>
  <rect x="80" y="480" width="180" height="18" rx="9" fill="#2563eb"/>
  <rect x="80" y="524" width="240" height="14" rx="7" fill="#cbd5e1"/>
  <rect x="460" y="480" width="180" height="18" rx="9" fill="#2563eb"/>
  <rect x="460" y="524" width="240" height="14" rx="7" fill="#cbd5e1"/>
  <rect x="840" y="480" width="180" height="18" rx="9" fill="#2563eb"/>
  <rect x="840" y="524" width="240" height="14" rx="7" fill="#cbd5e1"/>
  <text x="600" y="720" text-anchor="middle" font-family="sans-serif" font-size="26" fill="#64748b">示例 · 首页视觉稿</text>
</svg>`;
  res.type('image/svg+xml').send(svg);
});

const isProd = process.env.NODE_ENV === 'production';
if (isProd) {
  const webDir = path.join(ROOT, 'dist/web');
  if (!fs.existsSync(path.join(webDir, 'index.html'))) {
    console.error('[server] 未找到 dist/web/index.html，请先执行 npm run build');
    process.exit(1);
  }
  // 开发专用路径在生产模式一律 404，避免 SPA 回退返回 200 造成误解
  for (const prefix of ['/@fs', '/@vite', '/@id']) {
    app.use(prefix, (_req, res) => res.status(404).end());
  }
  // 域名所有权 / 第三方验证文件放在 data/verify/：随构建保留、不入代码仓库
  const verifyDir = path.join(DATA_DIR, 'verify');
  fs.mkdirSync(verifyDir, { recursive: true });
  app.use(express.static(verifyDir, { index: false, dotfiles: 'deny' }));
  app.use(express.static(webDir));
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ code: 404, data: null, message: '接口不存在' });
    // 静态资源类路径不存在时返回 404，避免 SPA 回退返回 index.html 干扰域名校验与探针
    if (req.path.startsWith('/.well-known/') || /\.(txt|json|xml|csv|pdf|png|jpe?g|gif|webp|svg|ico|woff2?|webmanifest)$/i.test(req.path)) {
      return res.status(404).end();
    }
    res.sendFile(path.join(webDir, 'index.html'));
  });
} else if (SEPARATE_DEV) {
  // 分离模式：后端只提供 API，前端由 npm run dev:web（WEB_PORT）独立启动并代理到这里
  console.log(`[server] API-only mode, web dev server expected at http://localhost:${WEB_PORT}`);
} else {
  const { createServer } = await import('vite');
  // 开发服务只允许本机回环访问：防止经反代暴露 /@fs/ 本地路径、源码与 HMR 端口
  const isLoopbackHost = (raw?: string) => {
    if (!raw) return true;
    const host = raw.trim().toLowerCase();
    const hostname = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
    return ['localhost', '127.0.0.1', '::1', '0:0:0:0:0:0:0:1'].includes(hostname);
  };
  app.use((req, res, next) => {
    if (isLoopbackHost(req.headers.host)) return next();
    res.status(403).type('text/plain; charset=utf-8')
      .send('开发服务仅允许本机访问（防止暴露本地路径与源码）。公网部署请使用 npm run build && npm start 启动生产模式。');
  });
  if (ALLOWED_HOSTS !== true && ALLOWED_HOSTS.length) {
    console.warn('[server] 开发模式仅允许本机访问，ALLOWED_HOSTS 不会放行公网开发请求；公网部署请用生产模式');
  }
  const vite = await createServer({
    root: path.join(ROOT, 'web'),
    server: {
      middlewareMode: true,
      hmr: { port: HMR_PORT, host: '127.0.0.1' },
      allowedHosts: ALLOWED_HOSTS,
      fs: { strict: true, allow: [ROOT] },
    },
    appType: 'spa',
  });
  app.use(vite.middlewares);
}

// 全局错误处理：统一返回 JSON，避免 Express 默认 HTML 错误页（含堆栈）导致前端解析失败
app.use((err: Error & { type?: string; status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const parseFailed = err.type === 'entity.parse.failed' || err.type === 'entity.too.large';
  const status = parseFailed ? 400 : (err.status && err.status < 500 ? err.status : 500);
  console.error(`[error] ${_req.requestId ?? '-'} ${_req.method} ${_req.path}`, err.stack || err.message);
  if (!res.headersSent) {
    res.status(status).json({ code: status, data: null, message: parseFailed ? '请求内容无效或过大' : (isProd ? '服务器内部错误' : err.message) });
  }
});

process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason));
process.on('uncaughtException', (err) => console.error('[uncaughtException]', err.stack || err.message));

const shownHost = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST;
const server = app.listen(SERVER_PORT, HOST, () => {
  console.log(`[server] http://${shownHost}:${SERVER_PORT} (${isProd ? 'production' : 'development'})`);
  console.log(`[server] host=${HOST} webPort=${WEB_PORT} publicBase=${PUBLIC_BASE_URL}`);
});

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] received ${signal}, shutting down...`);
  server.close(() => {
    try { flushAccessLogs(); } catch (e) { console.error('[access-log] final flush failed:', e); }
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) { console.error('[db] checkpoint failed:', e); }
    try { db.close(); } catch (e) { console.error('[db] close failed:', e); }
    closeDistributed();
    releaseInstanceLock();
    process.exit(0);
  });
  setTimeout(() => { releaseInstanceLock(); process.exit(0); }, 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
