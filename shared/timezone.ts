/**
 * 全局统一时区：中国标准时间 UTC+8（Asia/Shanghai，1991 年后无夏令时）。
 * 前后端所有与自然日、墙上时钟、展示时间相关的计算都必须走这里，
 * 不依赖宿主操作系统或浏览器的本地时区；数据库仍以 UTC ISO 存绝对时刻。
 */
export const CHINA_TZ = 'Asia/Shanghai';
export const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

const dayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: CHINA_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
});
const partsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: CHINA_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function chinaParts(at: Date) {
  const parts = partsFmt.formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return {
    year: Number(get('year')), month: Number(get('month')), day: Number(get('day')),
    hour: Number(get('hour')), minute: Number(get('minute')), second: Number(get('second')),
  };
}

/** UTC+8 下的今天，YYYY-MM-DD */
export function chinaDate(at: Date = new Date()): string {
  return dayFmt.format(at);
}

/** UTC+8 下的当前时刻，HH:mm */
export function chinaClock(at: Date = new Date()): string {
  const { hour, minute } = chinaParts(at);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** UTC+8 下的当前时刻 HH:mm:ss */
export function chinaClockSeconds(at: Date = new Date()): string {
  const { hour, minute, second } = chinaParts(at);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
}

/** UTC+8 下的小时（0–23） */
export function chinaHour(at: Date = new Date()): number {
  return chinaParts(at).hour;
}

/** UTC+8 下的当日分钟数（0–1439） */
export function chinaMinuteOfDay(at: Date = new Date()): number {
  const { hour, minute } = chinaParts(at);
  return hour * 60 + minute;
}

/** UTC+8 某自然日 00:00:00.000 对应的 epoch 毫秒 */
export function chinaDayStartMs(date: string): number {
  return Date.parse(`${date}T00:00:00.000+08:00`);
}

/** UTC+8 某自然日 23:59:59.999 对应的 epoch 毫秒 */
export function chinaDayEndMs(date: string): number {
  return chinaDayStartMs(date) + DAY_MS - 1;
}

/** UTC+8 某自然日 00:00:00.000 对应的 UTC ISO 时间戳 */
export function chinaDayStartIso(date: string): string {
  return new Date(chinaDayStartMs(date)).toISOString();
}

/** UTC+8 下一个自然日 00:00:00.000 对应的 UTC ISO 时间戳（半开区间上界） */
export function chinaNextDayStartIso(date: string): string {
  return new Date(chinaDayStartMs(date) + DAY_MS).toISOString();
}

/** UTC ISO 时刻 → UTC+8 自然日 YYYY-MM-DD；非法输入原样返回 */
export function chinaDateOfIso(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : chinaDate(d);
}

/** UTC ISO 时刻 → UTC+8 的 'YYYY-MM-DD HH:mm'；非法输入原样返回 */
export function chinaDateTimeLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${chinaDate(d)} ${chinaClock(d)}`;
}

/** 按 UTC+8 格式化展示时刻（替代未指定 timeZone 的 toLocale* 调用） */
export function formatChinaTime(iso: string, options: Intl.DateTimeFormatOptions = {}): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { timeZone: CHINA_TZ, hour12: false, ...options });
}

/** 按 UTC+8 格式化展示纯日期 YYYY-MM-DD（用于中文长日期 + 星期） */
export function formatChinaDateLabel(date: string, options: Intl.DateTimeFormatOptions = {}): string {
  const d = new Date(`${date}T00:00:00+08:00`);
  if (Number.isNaN(d.getTime())) return date;
  return d.toLocaleDateString('zh-CN', {
    timeZone: CHINA_TZ, year: 'numeric', month: 'long', day: 'numeric', weekday: 'long', ...options,
  });
}
