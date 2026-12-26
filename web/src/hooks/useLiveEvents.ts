import { useEffect, useRef } from 'react';

export type LiveKind = 'task' | 'inbox' | 'message' | 'config' | 'project';
const LIVE_KINDS: LiveKind[] = ['task', 'inbox', 'message', 'config', 'project'];
const THROTTLE_MS = 800;

/**
 * 订阅 /api/events（SSE）。事件按 800ms 节流合并后一次性回调，
 * 页面从后台恢复可见时也补一次刷新；卸载时关闭连接与定时器。
 * 回调里只做数据读取，不要发起写请求，否则广播会造成刷新循环。
 */
export function useLiveEvents(enabled: boolean, refresh: (kinds: LiveKind[]) => void) {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') return;
    let source: EventSource;
    try { source = new EventSource('/api/events'); } catch { return; }
    const pending = new Set<LiveKind>();
    let timer: number | undefined;
    const flush = () => {
      timer = undefined;
      if (!pending.size) return;
      const kinds = [...pending];
      pending.clear();
      refreshRef.current(kinds);
    };
    const schedule = (kind: LiveKind) => {
      pending.add(kind);
      if (timer === undefined) timer = window.setTimeout(flush, THROTTLE_MS);
    };
    const listeners = LIVE_KINDS.map((kind) => {
      const fn = () => schedule(kind);
      source.addEventListener(kind, fn);
      return { kind, fn };
    });
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      for (const kind of LIVE_KINDS) schedule(kind);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      pending.clear();
      for (const { kind, fn } of listeners) source.removeEventListener(kind, fn);
      document.removeEventListener('visibilitychange', onVisible);
      source.close();
    };
  }, [enabled]);
}
