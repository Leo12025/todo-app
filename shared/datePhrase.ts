/**
 * 标题日期短语解析（纯函数，前后端共用）：
 * 识别「今天 / 明天 / 后天 / 大后天 / 本周X / 下周X / 周X / 下周 / N天后 / 几天后 / M月D日 / M/D」，
 * 由用户点击识别 chip 后写入截止日期并清除标题中对应文字，不做静默改写。
 */

export interface DatePhrase {
  text: string;
  date: string;
  start: number;
  end: number;
  label: string;
  ambiguous?: boolean;
}

const pad = (n: number) => String(n).padStart(2, '0');
const dateParts = (d: string): [number, number, number] => [Number(d.slice(0, 4)), Number(d.slice(5, 7)), Number(d.slice(8, 10))];
const toDateStr = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const weekdayIndex = (date: string) => {
  const [y, m, d] = dateParts(date);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // 0=周一…6=周日
};

/** 按 UTC 日期加减自然日，返回 YYYY-MM-DD（避免本地时区偏移） */
export function addCalendarDays(date: string, days: number): string {
  const [y, m, d] = dateParts(date);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return toDateStr(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/** 月份加减（保留日号，遇短月取月末），返回 YYYY-MM-DD */
export function shiftCalendarMonth(date: string, delta: number): string {
  const [y, m, d] = dateParts(date);
  const first = new Date(Date.UTC(y, m - 1 + delta, 1));
  const maxDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return toDateStr(first.getUTCFullYear(), first.getUTCMonth() + 1, Math.min(d, maxDay));
}

export { dateParts, weekdayIndex, toDateStr };

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const WEEKDAY: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
const short = (date: string) => `${date.slice(5, 7)}/${date.slice(8, 10)}`;
const addDays = addCalendarDays;
const weekdayOf = (date: string) => weekdayIndex(date) + 1;

function validDate(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

interface RawMatch { text: string; start: number; end: number; items: DatePhrase[] }

function matchAll(title: string, re: RegExp, build: (m: RegExpExecArray) => DatePhrase[]): RawMatch[] {
  const out: RawMatch[] = [];
  for (const m of title.matchAll(re)) {
    const start = m.index ?? 0;
    out.push({ text: m[0], start, end: start + m[0].length, items: build(m) });
  }
  return out;
}

/** 返回标题中所有可点击应用的日期短语；模糊词（下周 / 几天后）给出候选日期 */
export function parseDatePhrases(title: string, today: string): DatePhrase[] {
  if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(today)) return [];
  const todayIdx = weekdayOf(today);
  const year = Number(today.slice(0, 4));
  const raw: RawMatch[] = [
    ...matchAll(title, /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?|(\d{1,2})\s*\/\s*(\d{1,2})/g, (m) => {
      const month = Number(m[1] ?? m[3]);
      const day = Number(m[2] ?? m[4]);
      let date = validDate(year, month, day);
      if (!date || date < today) date = validDate(year + 1, month, day);
      return date ? [{ text: m[0], date, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, label: `${m[0]} → ${short(date)}` }] : [];
    }),
    ...matchAll(title, /大后天|后天|明天|今天/g, (m) => {
      const offset = m[0] === '今天' ? 0 : m[0] === '明天' ? 1 : m[0] === '后天' ? 2 : 3;
      const date = addDays(today, offset);
      return [{ text: m[0], date, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, label: `${m[0]} → ${short(date)}` }];
    }),
    ...matchAll(title, /(下|本|这)?\s*(周|星期|礼拜)\s*([一二三四五六日天])/g, (m) => {
      const target = WEEKDAY[m[3]];
      const prefix = m[1] ?? '';
      const diff = prefix === '下' ? 7 - todayIdx + target
        : prefix ? ((target - todayIdx + 7) % 7)
          : (target - todayIdx + 7) % 7;
      const date = addDays(today, diff);
      return [{ text: m[0], date, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, label: `${m[0]} → ${short(date)}` }];
    }),
    ...matchAll(title, /下周|下星期|下礼拜/g, (m) => {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      const mon = addDays(today, 8 - todayIdx);
      const fri = addDays(today, 12 - todayIdx);
      return [
        { text: m[0], date: mon, start, end, label: `${m[0]}（周一）→ ${short(mon)}`, ambiguous: true },
        { text: m[0], date: fri, start, end, label: `${m[0]}（周五）→ ${short(fri)}`, ambiguous: true },
      ];
    }),
    ...matchAll(title, /(\d+|几|两|三|五|七|十)\s*天(?:后|以后)/g, (m) => {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      const token = m[1];
      if (token === '几') {
        return [2, 3, 5].map((n) => ({
          text: m[0], date: addDays(today, n), start, end,
          label: `${m[0]}（按 ${n} 天）→ ${short(addDays(today, n))}`, ambiguous: true,
        }));
      }
      const n = Math.min(60, Math.max(1, CN_NUM[token] ?? Number(token)));
      const date = addDays(today, n);
      return [{ text: m[0], date, start, end, label: `${m[0]} → ${short(date)}` }];
    }),
  ];
  // 长匹配优先，避免「下周六」被「下周」切走
  raw.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: DatePhrase[] = [];
  let lastEnd = -1;
  for (const item of raw) {
    if (item.start < lastEnd) continue;
    lastEnd = item.end;
    out.push(...item.items);
  }
  return out;
}

/** 应用某个日期短语：写入截止日期并清除标题中对应文字；标题会被清空时返回 null */
export function applyDatePhrase(title: string, phrase: DatePhrase): { title: string; dueDate: string } | null {
  if (phrase.start < 0 || phrase.end > title.length || title.slice(phrase.start, phrase.end) !== phrase.text) return null;
  const cleaned = (title.slice(0, phrase.start) + title.slice(phrase.end))
    .replace(/\s{2,}/g, ' ')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/^[，,、。；;\s]+|[，,、。；;\s]+$/g, '')
    .trim();
  if (!cleaned) return null;
  return { title: cleaned, dueDate: phrase.date };
}
