import type { Config } from '../config';
import { randomInt } from 'node:crypto';

/**
 * 邮件。注册验证码和找回密码的验证码从这里发出去，走 EmailThing 的发信接口。
 *
 * 接口的地址、请求头和字段是 2026-12-22 对照官方来源核对过的（见 config.ts 里 DEFAULT_EMAIL_API_URL 的说明）：
 *   POST {apiUrl}          默认 https://api.emailthing.app/api/v0/send
 *   Authorization: Bearer <token>
 *   Content-Type: application/json
 *   { "to": ["收件人"], "from": "发信地址", "subject": "主题", "text": "纯文本", "html": "HTML" }
 * 成功时回 200，正文是 { "success": true, "emailId": "…", "email_id": "…" }（服务端路由的源码；README 只写了 success）。
 * 出错时：401 令牌无效；400 { error: "invalid alias" } 之类；429 发得太多（带 Retry-After，单位秒）；500 发信失败。
 */

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** 发信服务的抽象。线上用 EmailThing；开发和测试里用 MemoryMailer，邮件留在内存里，方便断言。 */
export interface Mailer {
  /** 令牌和发信地址是否都配了。没配时注册不需要邮箱验证码，找回密码不可用。 */
  readonly configured: boolean;
  send(message: EmailMessage): Promise<void>;
}

export type EmailConfig = Config['email'];

/** 令牌和发信地址都非空才算配置好（只含空格的算空）：缺任何一个，对方都不会替我们发信。 */
export function isEmailConfigured(config: Pick<EmailConfig, 'apiToken' | 'from'>): boolean {
  return config.apiToken.trim().length > 0 && config.from.trim().length > 0;
}

/** 发信超时。访客在等这个请求返回，不能让邮件服务的抖动把请求挂死。 */
export const EMAIL_SEND_TIMEOUT_MS = 10_000;

export type FetchLike = (input: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

/** 发信失败。status 和 body 是对方回的状态码和正文的开头一段，只用来写日志和排查，不会回给访客。 */
export class EmailSendError extends Error {
  readonly status: number | null;
  readonly body: string | null;

  constructor(message: string, status: number | null = null, body: string | null = null) {
    super(message);
    this.name = 'EmailSendError';
    this.status = status;
    this.body = body;
  }
}

export interface EmailThingDeps {
  fetch?: FetchLike;
  timeoutMs?: number;
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

export function createEmailThingMailer(config: EmailConfig, deps: EmailThingDeps = {}): Mailer {
  const doFetch = deps.fetch ?? defaultFetch;
  const timeoutMs = deps.timeoutMs ?? EMAIL_SEND_TIMEOUT_MS;
  const configured = isEmailConfigured(config);
  return {
    configured,
    async send(message) {
      if (!configured) throw new EmailSendError('邮件服务没有配置');
      let raw: Awaited<ReturnType<FetchLike>>;
      try {
        raw = await doFetch(config.apiUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ to: [message.to], from: config.from, subject: message.subject, text: message.text, html: message.html }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        // 超时、断线、域名解析不了都落在这里。
        throw new EmailSendError(`连接邮件服务失败：${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
      }
      const text = await raw.text().catch(() => '');
      if (!raw.ok) throw new EmailSendError(`邮件服务返回 ${raw.status}`, raw.status, text.slice(0, 500));
      // 2xx 就当成功。正文能解析成 JSON 且明说 success 不是 true 的，按失败处理。
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (typeof parsed === 'object' && parsed !== null && 'success' in parsed && (parsed as { success?: unknown }).success !== true) {
        throw new EmailSendError('邮件服务没有确认发送成功', raw.status, text.slice(0, 500));
      }
    },
  };
}

/** 把邮件留在内存里的假实现。测试从这里取出验证码；没配邮件服务的开发环境也用它，免得代码走到真实网络上。 */
export class MemoryMailer implements Mailer {
  /** 最多留这么多封，后面的挤掉前面的：线上没配邮件时它只是个兜底，不能无限长。 */
  static readonly CAPACITY = 100;

  readonly sent: EmailMessage[] = [];
  /** send() 抛出的错误。测试里设成 Error 的实例来模拟发信失败。 */
  failWith: Error | null = null;

  constructor(readonly configured = false) {}

  send(message: EmailMessage): Promise<void> {
    if (this.failWith) return Promise.reject(this.failWith);
    this.sent.push(message);
    if (this.sent.length > MemoryMailer.CAPACITY) this.sent.splice(0, this.sent.length - MemoryMailer.CAPACITY);
    return Promise.resolve();
  }

  /** 发给某个地址的最后一封邮件。 */
  lastTo(to: string): EmailMessage | undefined {
    for (let i = this.sent.length - 1; i >= 0; i--) {
      if (this.sent[i]?.to === to) return this.sent[i];
    }
    return undefined;
  }

  reset(): void {
    this.sent.length = 0;
    this.failWith = null;
  }
}

/**
 * 按配置挑一个发信实现。测试环境一律用内存实现（绝不在测试里碰真实的邮件服务）；
 * 其它环境配置了就用 EmailThing，没配置时落到内存实现——调用方看到 configured 是 false，本来也不会调 send。
 */
export function createMailer(config: Pick<Config, 'email' | 'env'>, opts: { memory?: boolean } = {}): Mailer {
  if (opts.memory ?? config.env === 'test') return new MemoryMailer(isEmailConfigured(config.email));
  return isEmailConfigured(config.email) ? createEmailThingMailer(config.email) : new MemoryMailer(false);
}

// ---------- 验证码邮件 ----------

export type EmailCodeKind = 'register' | 'reset-password';

/** 邮箱验证码的有效期（分钟）。 */
export const EMAIL_CODE_TTL_MINUTES = 10;

export interface EmailCodeInput {
  to: string;
  kind: EmailCodeKind;
  code: string;
}

/** 生成六位数字验证码，前面补零。用 CSPRNG，不用 Math.random。 */
export function generateEmailCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

/**
 * 验证码邮件：纯文本 + 一段简单的 HTML，中文。
 * 写清楚三件事：码是多少、多久内有效、不是本人操作就忽略（别人填错了邮箱时会收到它，不能让人以为是账号出事了）。
 */
export function codeEmail(input: EmailCodeInput): EmailMessage {
  const register = input.kind === 'register';
  const action = register ? '注册 M-Shield 账号' : '重置 M-Shield 账号密码';
  const subject = register ? 'M-Shield 注册验证码' : 'M-Shield 重置密码验证码';
  const minutes = String(EMAIL_CODE_TTL_MINUTES);
  const text = [
    `您好，`,
    '',
    `有人正在用这个邮箱${action}。验证码是：`,
    '',
    `    ${input.code}`,
    '',
    `验证码 ${minutes} 分钟内有效，只能使用一次。请勿把验证码告诉任何人。`,
    `如果不是您本人的操作，请忽略这封邮件，您的账号不会有任何变化。`,
    '',
    '—— M-Shield（这封邮件由系统发出，请勿回复）',
  ].join('\n');
  const html = `<!doctype html>
<html lang="zh-CN">
<body style="margin:0;padding:24px 16px;background:#f4f6fa;font:15px/1.7 -apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei','Segoe UI',Roboto,sans-serif;color:#1a1d23">
  <div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:28px 24px">
    <p style="margin:0 0 12px;color:#4b5563">您好，</p>
    <p style="margin:0 0 16px;color:#4b5563">有人正在用这个邮箱<strong>${escapeHtml(action)}</strong>。您的验证码是：</p>
    <p style="margin:0 0 16px;font-size:32px;font-weight:700;letter-spacing:0.3em;color:#1a1d23">${escapeHtml(input.code)}</p>
    <p style="margin:0 0 6px;color:#6b7280;font-size:14px">验证码 ${minutes} 分钟内有效，只能使用一次。请勿把验证码告诉任何人。</p>
    <p style="margin:0;color:#6b7280;font-size:14px">如果不是您本人的操作，请忽略这封邮件，您的账号不会有任何变化。</p>
    <hr style="border:0;border-top:1px solid #e5e7eb;margin:20px 0 12px">
    <p style="margin:0;color:#9ca3af;font-size:12px">M-Shield · 这封邮件由系统发出，请勿回复</p>
  </div>
</body>
</html>`;
  return { to: input.to, subject, text, html };
}
