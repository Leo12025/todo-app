/** 把品牌名/主色同步到浏览器外壳：标签标题与移动端地址栏主题色（图标由 /brand/favicon.svg 实时渲染） */
export function applyBrandChrome(brand: { name?: string; primaryColor?: string }) {
  const name = brand.name?.trim() || '序点';
  const color = /^#[0-9A-Fa-f]{6}$/.test(brand.primaryColor ?? '') ? brand.primaryColor! : '#2563EB';
  document.title = `${name} · 内部任务协作`;
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
  }
  meta.content = color;
}

// 「序点」品牌标记：三条递短的序列线 + 末端落点，含义为「把待办排成序，让每件事落到点」
// 颜色继承 currentColor，由容器（主色块 / 登录页深色面）决定，可随主题与主色配置变化
export function BrandLogo({ size = 28, className = '' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className={className} aria-hidden="true" focusable="false">
      <rect x="5" y="7" width="22" height="3.6" rx="1.8" fill="currentColor" opacity="0.38" />
      <rect x="5" y="14.2" width="15" height="3.6" rx="1.8" fill="currentColor" opacity="0.65" />
      <rect x="5" y="21.4" width="9" height="3.6" rx="1.8" fill="currentColor" opacity="0.92" />
      <circle cx="24" cy="23.2" r="3.4" fill="currentColor" />
    </svg>
  );
}
