import { collectEnv } from './env';

/** 调防护盾的公开接口。跨域时浏览器不会带 Cookie（默认 same-origin）；同源时验证响应可以写 Cookie。任何失败都抛带 code 的 Error，调用方决定怎么提示。 */
export class ApiError extends Error {
  /** 被拒绝或限速时：多少秒之后可以再来。服务端没给就是 undefined。 */
  readonly retryAfterSec?: number;

  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    retryAfterSec?: number,
  ) {
    super(message);
    this.retryAfterSec = retryAfterSec;
  }
}

export async function apiPost<T>(url: string, body: unknown, timeoutMs = 15_000): Promise<T> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      // 不写 credentials：默认 same-origin。同源时（整站代理、托管挑战页）验证响应里的 Set-Cookie 才能被浏览器收下；
      // 写成 omit 的话浏览器会直接丢掉那个 Cookie，验证通过了也进不去。跨域时（嵌在别的网站上）本来就不带 Cookie。
      cache: 'no-store',
      signal: controller?.signal,
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      // 非 2xx 的响应体有两种形态：
      //   接口类的错误：{ error: { code, message } }；
      //   交卷没过被拒：回的就是结果本身 { success: false, error: 'blocked', retryAfterSec }，error 是字符串。
      // 两种都要认出 code 和还要等多久，否则「连错到上限」会被当成网络异常。
      const body = parsed as { error?: { code?: string; message?: string } | string; retryAfterSec?: unknown } | null;
      const retryAfter = typeof body?.retryAfterSec === 'number' && body.retryAfterSec >= 0 ? Math.ceil(body.retryAfterSec) : undefined;
      const code = typeof body?.error === 'string' ? body.error : body?.error?.code;
      const message = typeof body?.error === 'object' && body.error ? body.error.message : undefined;
      throw new ApiError(message ?? `HTTP ${res.status}`, res.status, code ?? `HTTP_${res.status}`, retryAfter);
    }
    return parsed as T;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(err instanceof Error ? err.message : String(err), 0, 'network');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 生成脚本自己的地址：从 <script src> 推出接口前缀，页面搬到哪里都不用改配置。 */
export function apiBaseFromScript(fallback: string): string {
  try {
    const current = document.currentScript as HTMLScriptElement | null;
    const src = current?.src;
    if (!src) return fallback;
    const url = new URL(src);
    // 脚本在 <root>/shield/cdn/[v/<build>/]xxx.js，接口在 <root>/shield/api/v1/
    const marker = url.pathname.indexOf('/shield/cdn/');
    if (marker < 0) return fallback;
    return `${url.origin}${url.pathname.slice(0, marker)}/shield/api/v1`;
  } catch {
    return fallback;
  }
}

/**
 * 闪现题「再看一次」：一个单独的接口动作，不是交卷。
 * 它只让服务端记一次（每题最多两次、跟着题目一起过期），不改截止时刻，也不发凭证。
 * 两个入口（人机验证组件、嵌入式防护盾）都调这一个地址：它和令牌类型无关。
 */
export async function askReveal(opts: { api: string; sitekey: string; challengeId: string; seq: number; behavior?: unknown }): Promise<{ revealsLeft?: number; revealsMax?: number; deadline?: number; error?: string }> {
  const env = await collectEnv();
  return apiPost(`${opts.api}/captcha/reveal`, { sitekey: opts.sitekey, challengeId: opts.challengeId, seq: opts.seq, env, behavior: opts.behavior });
}
