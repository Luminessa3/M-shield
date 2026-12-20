import type { FastifyError, FastifyInstance } from 'fastify';

/** 业务错误。status 是 HTTP 状态码，code 是给程序看的错误码，message 是给人看的一句话。 */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const notFound = (what: string, details?: unknown): AppError => new AppError(404, 'NOT_FOUND', `${what}不存在`, details);
export const badRequest = (code: string, message: string, details?: unknown): AppError => new AppError(400, code, message, details);
/** 请求结构合法，但内容不满足业务规则。 */
export const invalid = (message: string, details?: unknown): AppError => new AppError(422, 'VALIDATION_FAILED', message, details);
export const unauthorized = (message = '请先登录'): AppError => new AppError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = '没有权限执行这个操作'): AppError => new AppError(403, 'FORBIDDEN', message);
export const conflict = (code: string, message: string, details?: unknown): AppError => new AppError(409, code, message, details);

type HttpError = FastifyError & {
  statusCode?: number;
  status?: number;
  validation?: unknown;
};

function errorCode(err: HttpError, status: number): string {
  if (status === 429) return 'RATE_LIMITED';
  if (err.validation !== undefined) return 'VALIDATION_FAILED';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 413) return 'PAYLOAD_TOO_LARGE';
  if (status === 415) return 'UNSUPPORTED_MEDIA_TYPE';
  return `HTTP_${status}`;
}

export function setErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err: HttpError, req, reply) => {
    if (err instanceof AppError) {
      reply.code(err.status).send({
        error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) },
      });
      return;
    }
    const rawStatus = err.statusCode ?? err.status;
    const status = typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
    const isValidation = err.validation !== undefined;
    if (status >= 500) req.log.error({ err }, 'request failed');
    const message = isValidation ? '请求参数不合法' : status >= 500 ? '服务器内部错误' : err.message;
    reply.code(status).send({
      error: {
        code: errorCode(err, status),
        message,
        ...(isValidation ? { details: err.validation } : {}),
      },
    });
  });
}

/** 没有对应路由的请求：按接口返回 JSON 的 404。发布时控制台和接口同站点，那个版本的在 console.ts 里。 */
export function setJsonNotFoundHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: `没有这个接口：${req.method} ${req.url}` } });
  });
}
