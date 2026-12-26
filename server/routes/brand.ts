import { Router } from 'express';
import { getConfig } from '../config.js';

/** 品牌资源：随设置页的品牌名/主色实时渲染，避免静态图标与配置脱节；公开访问以便未登录的登录页也能显示 */
export const brandRoutes = Router();

const DEFAULT_NAME = '序点';
const DEFAULT_COLOR = '#2563EB';

function brand() {
  const b = getConfig().brand;
  return {
    name: b.name?.trim() || DEFAULT_NAME,
    color: /^#[0-9A-Fa-f]{6}$/.test(b.primaryColor ?? '') ? b.primaryColor : DEFAULT_COLOR,
  };
}

// 与 web/src/components/BrandLogo.tsx 同图形，底色取当前主色
brandRoutes.get('/favicon.svg', (_req, res) => {
  const { color } = brand();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect width="32" height="32" rx="7" fill="${color}"/>
  <g transform="translate(4 4) scale(0.75)" fill="#FFFFFF">
    <rect x="5" y="7" width="22" height="3.6" rx="1.8" opacity="0.38"/>
    <rect x="5" y="14.2" width="15" height="3.6" rx="1.8" opacity="0.65"/>
    <rect x="5" y="21.4" width="9" height="3.6" rx="1.8" opacity="0.92"/>
    <circle cx="24" cy="23.2" r="3.4"/>
  </g>
</svg>`;
  // 主色可随时在设置页修改：禁用强缓存，配合 Express ETag 走 304 协商缓存
  res.set('Cache-Control', 'no-cache').type('image/svg+xml').send(svg);
});

brandRoutes.get('/site.webmanifest', (_req, res) => {
  const { name, color } = brand();
  res.set('Cache-Control', 'no-cache').type('application/manifest+json').json({
    name: `${name} · 内部任务协作`,
    short_name: name,
    description: '内部任务协作与待办管理',
    lang: 'zh-CN',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#FFFFFF',
    theme_color: color,
    // 安装到桌面的 PNG 图标为默认主色预生成资源，见 README 品牌视觉说明
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    ],
  });
});
