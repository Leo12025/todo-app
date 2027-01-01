/** 任务时间档案：计划时段、实际起止与派生耗时（前后端共用） */
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

export type TaskTimeKey = 'plannedStartAt' | 'plannedEndAt' | 'actualStartAt';
const LABEL: Record<TaskTimeKey, string> = {
  plannedStartAt: '计划开始时间',
  plannedEndAt: '预计完成时间',
  actualStartAt: '实际开始时间',
};

/** 校验严格 UTC ISO 8601（拒绝非法日期如 2 月 30 日） */
export function isValidIsoTimestamp(v: unknown): v is string {
  if (typeof v !== 'string' || !ISO_RE.test(v)) return false;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(v.slice(0, 19));
}

function asIso(v: unknown): string | null {
  return isValidIsoTimestamp(v) ? v : null;
}

/** 校验任务时间字段：格式与先后关系；返回错误文案或 null */
export function validateTaskTimeFields(patch: Record<string, unknown>): string | null {
  for (const key of Object.keys(LABEL) as TaskTimeKey[]) {
    const v = patch[key];
    if (v !== undefined && v !== null && v !== '' && !isValidIsoTimestamp(v)) {
      return `${LABEL[key]}格式应为 ISO 8601 UTC 时间戳`;
    }
  }
  const plannedStart = asIso(patch.plannedStartAt);
  const plannedEnd = asIso(patch.plannedEndAt);
  if (plannedStart && plannedEnd && Date.parse(plannedEnd) <= Date.parse(plannedStart)) {
    return '预计完成时间必须晚于计划开始时间';
  }
  const actualStart = asIso(patch.actualStartAt);
  const completedAt = asIso(patch.completedAt);
  if (actualStart && completedAt && Date.parse(completedAt) < Date.parse(actualStart)) {
    return '实际完成时间不能早于实际开始时间';
  }
  return null;
}

/** 派生计划用时（分钟，起止不齐返回 null） */
export function plannedDurationMinutes(start?: string | null, end?: string | null): number | null {
  if (!start || !end) return null;
  const diff = Math.round((Date.parse(end) - Date.parse(start)) / 60000);
  return diff > 0 ? diff : null;
}

/** 派生实际耗时（分钟，起止不齐返回 null） */
export function actualDurationMinutes(start?: string | null, end?: string | null): number | null {
  if (!start || !end) return null;
  const diff = Math.round((Date.parse(end) - Date.parse(start)) / 60000);
  return diff >= 0 ? diff : null;
}

/** 分钟数中文展示，如「45 分钟」「2 小时 15 分钟」 */
export function formatDurationMinutes(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes) || minutes < 0) return '';
  if (minutes < 60) return `${minutes} 分钟`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
}
