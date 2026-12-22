import type { ApiError as ApiErrorBody } from '@mshield/protocol';

/**
 * 接口地址。本地开发留空，走 Vite 代理（同源，不带跨域和 Cookie 问题）。
 * 部署后控制台和接口在不同域名时，构建时传 VITE_API_BASE_URL=https://接口域名。
 */
const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '';

/** 请求参数里允许出现的值。数组会被展开成同名多值。 */
export type QueryValue = string | number | boolean | null | undefined | readonly (string | number)[];

export const UNAUTHORIZED_EVENT = 'mshield:unauthorized';

export function buildQuery(params: Record<string, QueryValue>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      for (const item of value) search.append(key, String(item));
    } else {
      search.append(key, String(value));
    }
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

/** 接口报错时抛出的错误。code 给程序判断，message 可以直接给用户看。 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, body: unknown) {
    const error = extractError(body);
    super(error?.message ?? (status === 0 ? '连不上控制面 API，请确认服务是否已启动' : `请求失败（HTTP ${status}）`));
    this.name = 'ApiError';
    this.status = status;
    this.code = error?.code ?? `HTTP_${status}`;
    this.details = error?.details;
  }
}

function extractError(body: unknown): ApiErrorBody['error'] | null {
  if (typeof body !== 'object' || body === null) return null;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return null;
  const e = error as Partial<ApiErrorBody['error']>;
  if (typeof e.message !== 'string') return null;
  return { code: typeof e.code === 'string' ? e.code : 'UNKNOWN', message: e.message, details: e.details };
}

/** 把任意异常变成一句能直接展示的话。 */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return '出了点问题，请稍后再试';
}

/**
 * 这个错误是不是「过一会儿再试就好」的：网络没连上、服务端临时出错（5xx，托管平台冷启动时会偶发 502/503）、被限速。
 * 4xx 是请求本身的问题（没登录、参数不对、资源不存在），重试没用。
 */
export function isTransientError(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 0 || err.status === 429 || err.status >= 500;
  // fetch 在断网、被拦截、跨域失败时抛的是 TypeError。
  return err instanceof TypeError;
}

/** 接口校验失败时的字段明细，拼成一句话。没有明细时返回空串。 */
export function errorDetailText(err: ApiError): string {
  const details = err.details;
  if (!Array.isArray(details)) return '';
  return details
    .map((item) => {
      if (typeof item === 'string') return item;
      if (typeof item === 'object' && item !== null && 'message' in item) {
        const where = 'instancePath' in item && typeof item.instancePath === 'string' ? item.instancePath : '';
        const message = typeof item.message === 'string' ? item.message : '';
        return `${where} ${message}`.trim();
      }
      return String(item);
    })
    .filter(Boolean)
    .join('；');
}

interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
  signal?: AbortSignal;
}

async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const query = buildQuery(options.query ?? {});
  const hasBody = options.body !== undefined;
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/api/v1${path}${query}`, {
      method,
      credentials: 'include',
      headers: hasBody ? { 'content-type': 'application/json' } : undefined,
      body: hasBody ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, null);
  }
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  // 登录接口自己的 401 不算会话失效，其余接口的 401 都说明没登录或会话过期了。
  // 例外：改密码时当前密码不对也是 401（错误码 WRONG_PASSWORD），那和会话无关，不能把人踢回登录页。
  if (res.status === 401 && !path.startsWith('/auth/') && extractError(parsed)?.code !== 'WRONG_PASSWORD') {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  }
  if (!res.ok) throw new ApiError(res.status, parsed);
  return parsed as T;
}

export const api = {
  get: <T>(path: string, query?: Record<string, QueryValue>, signal?: AbortSignal) => request<T>('GET', path, { query, signal }),
  post: <T>(path: string, body?: unknown, query?: Record<string, QueryValue>) => request<T>('POST', path, { body, query }),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, { body }),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, { body }),
  // DELETE 也可以带请求体：注销账号这类危险操作要服务端再核对一遍邮箱。
  delete: <T>(path: string, body?: unknown) => request<T>('DELETE', path, { body }),
};
