import type { StatusConfig, StatusKind, TaskStatus } from './types';

/** 内置状态的语义分类；可在 AppConfig.task.statuses 中用 kind 覆盖 */
export const DEFAULT_STATUS_KIND: Record<string, StatusKind> = {
  TODO: 'active',
  IN_PROGRESS: 'active',
  DONE: 'done',
  ON_HOLD: 'inactive',
  ABANDONED: 'inactive',
};

export const DEFAULT_STATUS_CONFIGS: StatusConfig[] = [
  { key: 'TODO', label: '待开始', color: '#94A3B8', icon: 'circle', kind: 'active' },
  { key: 'IN_PROGRESS', label: '进行中', color: '#EAB308', icon: 'half', kind: 'active' },
  { key: 'DONE', label: '已完成', color: '#22C55E', icon: 'check', kind: 'done' },
  { key: 'ON_HOLD', label: '暂缓', color: '#F59E0B', icon: 'pause', kind: 'inactive' },
  { key: 'ABANDONED', label: '已放弃', color: '#94A3B8', icon: 'cross', kind: 'inactive' },
];

export const STATUS_KINDS: StatusKind[] = ['active', 'done', 'inactive'];

export function defaultStatusConfigs(): StatusConfig[] {
  return DEFAULT_STATUS_CONFIGS.map((s) => ({ ...s }));
}

/** 补齐历史配置缺失的内置状态与 kind，不改变自定义状态原有配置 */
export function normalizeStatusConfigs(raw: unknown): StatusConfig[] {
  if (!Array.isArray(raw) || !raw.length) return defaultStatusConfigs();
  const out: StatusConfig[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const s = item as Record<string, unknown>;
    if (typeof s.key !== 'string' || !s.key) continue;
    const kind = STATUS_KINDS.includes(s.kind as StatusKind)
      ? s.kind as StatusKind
      : DEFAULT_STATUS_KIND[s.key] ?? 'active';
    out.push({
      key: s.key as TaskStatus,
      label: typeof s.label === 'string' ? s.label : s.key,
      color: typeof s.color === 'string' ? s.color : '#94A3B8',
      icon: typeof s.icon === 'string' ? s.icon : 'circle',
      kind,
    });
  }
  for (const def of DEFAULT_STATUS_CONFIGS) {
    if (!out.some((s) => s.key === def.key)) out.push({ ...def });
  }
  return out;
}

export function statusKind(status: string, statuses?: StatusConfig[]): StatusKind {
  const found = statuses?.length
    ? statuses.find((s) => s.key === status)
    : DEFAULT_STATUS_CONFIGS.find((s) => s.key === status);
  if (found?.kind && STATUS_KINDS.includes(found.kind)) return found.kind;
  return DEFAULT_STATUS_KIND[status] ?? 'active';
}

export function isActiveStatus(status: string, statuses?: StatusConfig[]): boolean {
  return statusKind(status, statuses) === 'active';
}

export function isDoneStatus(status: string, statuses?: StatusConfig[]): boolean {
  return statusKind(status, statuses) === 'done';
}

export function isInactiveStatus(status: string, statuses?: StatusConfig[]): boolean {
  return statusKind(status, statuses) === 'inactive';
}

export function activeStatusKeys(statuses?: StatusConfig[]): string[] {
  return (statuses?.length ? statuses : DEFAULT_STATUS_CONFIGS)
    .filter((s) => statusKind(s.key, statuses) === 'active').map((s) => s.key);
}

export function doneStatusKeys(statuses?: StatusConfig[]): string[] {
  return (statuses?.length ? statuses : DEFAULT_STATUS_CONFIGS)
    .filter((s) => statusKind(s.key, statuses) === 'done').map((s) => s.key);
}

export function knownStatusKeys(statuses?: StatusConfig[]): string[] {
  return (statuses?.length ? statuses : DEFAULT_STATUS_CONFIGS).map((s) => s.key);
}
