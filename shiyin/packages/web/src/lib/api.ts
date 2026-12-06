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

/** 网络不通 / 请求超时（服务端没有回应）。和 ApiError 区分开，调用方据此决定是否重试 */
export class NetworkError extends Error {
  constructor(public timeout = false) {
    super('网络不通，请检查网络后重试');
  }
}

/** 未登录（401）时的全局处理：跳登录页。由路由在启动时注册 */
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

export interface ApiOptions {
  /** 401 时不跳登录页（后台上传、录音页后台刷新用，避免丢掉页面上还没提交的录音） */
  noAuthRedirect?: boolean;
  /** 超时毫秒数，默认 15 秒 */
  timeoutMs?: number;
}

/** 普通请求超时 */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** 上传超时按体积算：按最差约 20KB/s 估算，再加 20 秒余量，至少 30 秒 */
export function uploadTimeoutMs(bytes: number): number {
  return Math.max(30_000, 20_000 + Math.ceil(bytes / 20));
}

/** 估算表单体积（文件按实际大小，文本按字符数） */
function formBytes(form: FormData): number {
  let n = 0;
  form.forEach((v) => {
    n += typeof v === 'string' ? v.length : v.size;
  });
  return n;
}

export async function api<T>(path: string, init: RequestInit = {}, opts: ApiOptions = {}): Promise<T> {
  const headers = new Headers(init.headers);
  // 写操作必须带这个头（服务端防跨站请求伪造）
  headers.set('x-shiyin', '1');
  const code = getAccessCode();
  if (code && path.startsWith('/api/m0')) headers.set('x-access-code', code);
  // 超时：用 AbortController 中止；调用方自己传了 signal 的，也跟着一起中止
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  const timer = ctrl
    ? setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    : undefined;
  const outer = init.signal ?? null;
  const onOuterAbort = () => ctrl?.abort();
  if (outer) {
    if (outer.aborted) ctrl?.abort();
    else outer.addEventListener('abort', onOuterAbort);
  }
  try {
    let res: Response;
    try {
      res = await fetch(path, { credentials: 'same-origin', ...init, headers, signal: ctrl?.signal ?? outer });
    } catch (err) {
      // 调用方主动取消的，原样抛出
      if (outer?.aborted && !timedOut) throw err;
      // 超时（AbortError）、断网（TypeError: Failed to fetch / Load failed）统一成中文提示
      throw new NetworkError(timedOut);
    }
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
      if (res.status === 401 && !opts.noAuthRedirect && !path.startsWith('/api/auth/') && !path.startsWith('/api/m0')) onUnauthorized?.();
      throw new ApiError(res.status, msg, errCode, body);
    }
    try {
      return (await res.json()) as T;
    } catch (err) {
      // 读响应体时超时或断网，同样按网络问题处理
      if (timedOut || err instanceof TypeError || (err as Error)?.name === 'AbortError') throw new NetworkError(timedOut);
      throw err;
    }
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onOuterAbort);
  }
}

export const get = <T>(path: string, opts?: ApiOptions) => api<T>(path, {}, opts);
export const post = <T>(path: string, body?: unknown, opts?: ApiOptions) =>
  api<T>(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }, opts);
export const patch = <T>(path: string, body: unknown) =>
  api<T>(path, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
export const del = <T>(path: string) => api<T>(path, { method: 'DELETE' });
/** 表单上传：不传 timeoutMs 时按表单体积自动算超时（至少 30 秒） */
export const postForm = <T>(path: string, form: FormData, opts: ApiOptions = {}) =>
  api<T>(path, { method: 'POST', body: form }, { ...opts, timeoutMs: opts.timeoutMs ?? uploadTimeoutMs(formBytes(form)) });

/** M0 录音回放：<audio> 标签带不了请求头，口令放在查询参数里 */
export function audioUrl(id: string): string {
  const code = getAccessCode();
  return `/api/m0/reports/${encodeURIComponent(id)}/audio${code ? `?code=${encodeURIComponent(code)}` : ''}`;
}

export const recordingAudioUrl = (id: string) => `/api/recordings/${encodeURIComponent(id)}/audio`;
