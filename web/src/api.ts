import type { ApiResponse } from '@shared/types';

export type ApiErrorReason = 'http' | 'network' | 'timeout' | 'abort' | 'parse';

export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code: number, public readonly reason: ApiErrorReason = 'http') {
    super(message);
    this.name = 'ApiError';
  }
}

/** 主动取消（AbortController / 组件卸载）不算业务错误，调用方可安全忽略 */
export function isAbortError(e: unknown): boolean {
  if (e instanceof ApiError) return e.reason === 'abort';
  return e instanceof DOMException ? e.name === 'AbortError'
    : e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');
}

const DEFAULT_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const NETWORK_MESSAGE = '网络连接失败，请检查网络后重试';
const TIMEOUT_MESSAGE = '请求超时，请重试';
const RETURN_TO_KEY = 'todo:returnTo';

interface ExtraOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

type SignalOrOptions = AbortSignal | ExtraOptions | undefined;

function normalizeOptions(signalOrOptions: SignalOrOptions, timeoutMs?: number, defaultTimeout = DEFAULT_TIMEOUT_MS): ExtraOptions & { timeoutMs: number } {
  // AbortSignal 的特征是 aborted/ reason 字段；普通配置对象用 timeoutMs/signal 键
  const isSignal = !!signalOrOptions && typeof (signalOrOptions as AbortSignal).aborted === 'boolean';
  const opts: ExtraOptions = isSignal
    ? { signal: signalOrOptions as AbortSignal }
    : (signalOrOptions as ExtraOptions | undefined) ?? {};
  return { signal: opts.signal, timeoutMs: opts.timeoutMs ?? timeoutMs ?? defaultTimeout };
}

/** 把外部 signal 与超时控制器合成一个 signal，并区分「外部取消」与「超时」 */
function combinedSignal(external: AbortSignal | undefined, timeoutMs: number) {
  const ctrl = new AbortController();
  let timedOut = false;
  let externalAborted = false;
  const abortByExternal = () => {
    externalAborted = true;
    if (!ctrl.signal.aborted) ctrl.abort(external?.reason);
  };
  if (external?.aborted) abortByExternal();
  else external?.addEventListener('abort', abortByExternal, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    if (!ctrl.signal.aborted) ctrl.abort();
  }, timeoutMs);
  return {
    signal: ctrl.signal,
    cleanup: () => { clearTimeout(timer); external?.removeEventListener('abort', abortByExternal); },
    state: () => (timedOut ? 'timeout' : externalAborted ? 'abort' : 'none') as 'timeout' | 'abort' | 'none',
  };
}

let authExpiredNotified = false;
function notifyAuthExpired() {
  // 记录登录前的完整地址（含查询参数），供登录成功后回跳
  try { sessionStorage.setItem(RETURN_TO_KEY, `${location.pathname}${location.search}`); } catch { /* 隐私模式禁用存储 */ }
  if (authExpiredNotified) return;
  authExpiredNotified = true;
  window.dispatchEvent(new Event('auth:expired'));
  setTimeout(() => { authExpiredNotified = false; }, 1000);
}

function normalizeFetchError(e: unknown, state: 'timeout' | 'abort' | 'none'): Error {
  if (state === 'abort' || (state === 'none' && isAbortError(e))) {
    const err = new ApiError('请求已取消', 0, 0, 'abort');
    return err;
  }
  if (state === 'timeout') return new ApiError(TIMEOUT_MESSAGE, 0, 0, 'timeout');
  if (e instanceof ApiError) return e;
  if (e instanceof Error && (e instanceof TypeError || /failed to fetch|network|load failed/i.test(e.message))) {
    return new ApiError(NETWORK_MESSAGE, 0, 0, 'network');
  }
  return new ApiError(e instanceof Error ? e.message : NETWORK_MESSAGE, 0, 0, 'network');
}

async function request<T>(path: string, options: RequestInit, opts: ExtraOptions & { timeoutMs: number }): Promise<T> {
  const ctrl = combinedSignal(opts.signal, opts.timeoutMs);
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { ...options, signal: ctrl.signal });
  } catch (e) {
    throw normalizeFetchError(e, ctrl.state());
  } finally {
    ctrl.cleanup();
  }
  let json: ApiResponse<T>;
  try {
    json = (await res.json()) as ApiResponse<T>;
  } catch {
    if (res.status === 401 && !path.startsWith('/auth/')) notifyAuthExpired();
    throw new ApiError(res.ok ? '响应格式错误' : `请求失败 (${res.status})`, res.status, res.status, res.ok ? 'parse' : 'http');
  }
  if (res.status === 401 && !path.startsWith('/auth/')) {
    notifyAuthExpired();
    throw new ApiError('请先登录', 401, 401);
  }
  if (json.code !== 0) throw new ApiError(json.message || '请求失败', res.status, json.code);
  return json.data;
}

/** GET 失败可重试一次：仅网络/超时类错误，绝不重试 4xx 或写请求 */
async function requestGet<T>(path: string, opts: ExtraOptions & { timeoutMs: number }): Promise<T> {
  try {
    return await request<T>(path, {}, opts);
  } catch (e) {
    const retryable = e instanceof ApiError && (e.reason === 'network' || e.reason === 'timeout') && !opts.signal?.aborted;
    if (retryable) return request<T>(path, {}, opts);
    throw e;
  }
}

// 相同 path 的并发 GET 共享 Promise，完成后（含失败）立刻清理
const inflightGets = new Map<string, Promise<unknown>>();

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export const api = {
  get: <T>(path: string, signalOrOptions?: SignalOrOptions, timeoutMs?: number): Promise<T> => {
    const opts = normalizeOptions(signalOrOptions, timeoutMs);
    // 带外部 signal 的请求独立执行，避免一个调用方取消影响共享者
    if (opts.signal) return requestGet<T>(path, opts);
    const shared = inflightGets.get(path);
    if (shared) return shared as Promise<T>;
    const p = requestGet<T>(path, opts).finally(() => { inflightGets.delete(path); });
    inflightGets.set(path, p);
    return p;
  },
  post: <T>(path: string, body: unknown, signalOrOptions?: SignalOrOptions, timeoutMs?: number) =>
    request<T>(path, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) }, normalizeOptions(signalOrOptions, timeoutMs)),
  patch: <T>(path: string, body: unknown, signalOrOptions?: SignalOrOptions, timeoutMs?: number) =>
    request<T>(path, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify(body) }, normalizeOptions(signalOrOptions, timeoutMs)),
  put: <T>(path: string, body: unknown, signalOrOptions?: SignalOrOptions, timeoutMs?: number) =>
    request<T>(path, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) }, normalizeOptions(signalOrOptions, timeoutMs)),
  delete: <T>(path: string, signalOrOptions?: SignalOrOptions, timeoutMs?: number) =>
    request<T>(path, { method: 'DELETE' }, normalizeOptions(signalOrOptions, timeoutMs)),
  upload: <T>(path: string, form: FormData, signalOrOptions?: SignalOrOptions, timeoutMs?: number) =>
    request<T>(path, { method: 'POST', body: form }, normalizeOptions(signalOrOptions, timeoutMs, UPLOAD_TIMEOUT_MS)),
};
