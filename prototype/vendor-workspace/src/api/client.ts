/* 统一请求封装：带 Cookie 会话、统一错误提示、401 自动回登录页。 */

const BASE = (import.meta.env.VITE_API_BASE as string) || ''

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  let resp: Response
  try {
    resp = await fetch(BASE + path, {
      ...options,
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...((options.headers as Record<string, string>) || {})
      }
    })
  } catch {
    throw new ApiError('无法连接后端服务，请确认服务已启动', 0)
  }
  const text = await resp.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!resp.ok) {
    if (resp.status === 401 && !path.endsWith('/api/login')) {
      window.dispatchEvent(new CustomEvent('api-unauthorized'))
    }
    const detail = (data as { detail?: string } | null)?.detail
    throw new ApiError(detail || `请求失败（${resp.status}）`, resp.status)
  }
  return data as T
}

async function upload<T>(path: string, form: FormData): Promise<T> {
  let resp: Response
  try {
    resp = await fetch(BASE + path, { method: 'POST', credentials: 'include', body: form })
  } catch {
    throw new ApiError('无法连接后端服务，请确认服务已启动', 0)
  }
  const text = await resp.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!resp.ok) {
    const detail = (data as { detail?: string } | null)?.detail
    throw new ApiError(detail || `上传失败（${resp.status}）`, resp.status)
  }
  return data as T
}

export const http = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }),
  put: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PUT', body: body === undefined ? undefined : JSON.stringify(body) }),
  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PATCH', body: body === undefined ? undefined : JSON.stringify(body) }),
  del: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
  upload
}
