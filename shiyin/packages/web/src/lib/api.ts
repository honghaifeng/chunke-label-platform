const CODE_KEY = 'shiyin.accessCode';

/** M0 实验页的访问口令 */
export function getAccessCode(): string {
  return localStorage.getItem(CODE_KEY) ?? '';
}

export function setAccessCode(code: string) {
  localStorage.setItem(CODE_KEY, code.trim());
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string, public body?: unknown) {
    super(message);
  }
}

/** 未登录（401）时的全局处理：跳登录页。由路由在启动时注册 */
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  // 写操作必须带这个头（服务端防跨站请求伪造）
  headers.set('x-shiyin', '1');
  const code = getAccessCode();
  if (code && path.startsWith('/api/m0')) headers.set('x-access-code', code);
  const res = await fetch(path, { credentials: 'same-origin', ...init, headers });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    let errCode: string | undefined;
    let body: unknown;
    try {
      body = await res.json();
      const b = body as { error?: string; code?: string };
      if (b?.error) msg = b.error;
      errCode = b?.code;
    } catch {
      /* 非 JSON 响应 */
    }
    if (res.status === 401 && !path.startsWith('/api/auth/') && !path.startsWith('/api/m0')) onUnauthorized?.();
    throw new ApiError(res.status, msg, errCode, body);
  }
  return (await res.json()) as T;
}

export const get = <T>(path: string) => api<T>(path);
export const post = <T>(path: string, body?: unknown) =>
  api<T>(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
export const patch = <T>(path: string, body: unknown) =>
  api<T>(path, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
export const del = <T>(path: string) => api<T>(path, { method: 'DELETE' });
export const postForm = <T>(path: string, form: FormData) => api<T>(path, { method: 'POST', body: form });

/** M0 录音回放：<audio> 标签带不了请求头，口令放在查询参数里 */
export function audioUrl(id: string): string {
  const code = getAccessCode();
  return `/api/m0/reports/${encodeURIComponent(id)}/audio${code ? `?code=${encodeURIComponent(code)}` : ''}`;
}

export const recordingAudioUrl = (id: string) => `/api/recordings/${encodeURIComponent(id)}/audio`;
