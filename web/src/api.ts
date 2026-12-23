import type { ApiResponse } from '@shared/types';

export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code: number) {
    super(message);
    this.name = 'ApiError';
  }
}

let authExpiredNotified = false;
function notifyAuthExpired() {
  if (authExpiredNotified) return;
  authExpiredNotified = true;
  window.dispatchEvent(new Event('auth:expired'));
  setTimeout(() => { authExpiredNotified = false; }, 1000);
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, options);
  let json: ApiResponse<T>;
  try {
    json = (await res.json()) as ApiResponse<T>;
  } catch {
    if (res.status === 401 && !path.startsWith('/auth/')) notifyAuthExpired();
    throw new ApiError(res.ok ? '响应格式错误' : `请求失败 (${res.status})`, res.status, res.status);
  }
  if (res.status === 401 && !path.startsWith('/auth/')) {
    notifyAuthExpired();
    throw new ApiError('请先登录', 401, 401);
  }
  if (json.code !== 0) throw new ApiError(json.message || '请求失败', res.status, json.code);
  return json.data;
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body: unknown) => request<T>(path, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) }),
  patch: <T>(path: string, body: unknown) => request<T>(path, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify(body) }),
  put: <T>(path: string, body: unknown) => request<T>(path, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) }),
  delete: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
  upload: <T>(path: string, form: FormData) => request<T>(path, { method: 'POST', body: form }),
};
