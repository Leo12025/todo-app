/** 轻量视图偏好：localStorage 读写，异常静默降级，不影响主流程 */
export function readPref<T>(key: string, fallback: T, allowed?: readonly T[]): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const value = JSON.parse(raw) as T;
    return allowed ? (allowed.includes(value) ? value : fallback) : value;
  } catch {
    return fallback;
  }
}

export function writePref<T>(key: string, value: T): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
}
