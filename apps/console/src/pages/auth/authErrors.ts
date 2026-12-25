import { ApiError, errorDetailText, errorMessage } from '../../api/client';
import type { TFn } from '../../i18n';

/**
 * 账号相关接口的错误码 → 给人看的一句话。
 * 表里的 key 是错误码，值是中文原文（也就是 zh-CN 的翻译 key）：英文等其它语言在 locale 文件里按这条中文查。
 * 错误码不在表里的，退回服务端返回的 message（带校验明细），所以后端新增错误码时页面不会因此说不出话。
 * 表里的写法和服务端（apps/api 的 modules/auth、account、admin）用的是同一批错误码。
 */
const AUTH_ERROR_KEY: Record<string, string> = {
  EMAIL_TAKEN: '这个邮箱已经注册过了。直接登录，或者用「忘记密码」找回。',
  EMAIL_INVALID: '邮箱格式不对，请检查一下。',
  VALIDATION_FAILED: '填写的内容不符合要求，请检查一下。',
  INVITE_CODE_INVALID: '邀请码不对，请检查后重试。',
  INVITE_REQUIRED: '这个服务需要邀请码才能注册。',
  REGISTRATION_CLOSED: '现在没有开放注册。',
  CODE_INVALID: '验证码不对或者已经过期，请重新获取。',
  EMAIL_SEND_FAILED: '验证码没能发出去，请稍后再试。',
  EMAIL_NOT_CONFIGURED: '邮件服务没有配置，暂时不能通过邮件找回密码。',
  TOO_MANY_REQUESTS: '操作太频繁了，请过一会儿再试。',
  // 框架默认的限速响应是英文的（Rate limit exceeded），所以这一条必须在这里翻译。
  RATE_LIMITED: '操作太频繁了，请过一会儿再试。',
  LOGIN_FAILED: '邮箱或密码不对。',
  ACCOUNT_DISABLED: '账号已被停用，请联系平台管理员。',
  CAPTCHA_REQUIRED: '请先完成人机验证。',
  CAPTCHA_INVALID: '人机验证没有通过，请重新验证。',
  WRONG_PASSWORD: '当前密码不对。',
  CONFIRM_MISMATCH: '输入的邮箱和当前登录的账号不一致。',
  FORBIDDEN: '没有权限执行这个操作。',
  UNAUTHORIZED: '登录已失效，请重新登录。',
  NOT_FOUND: '要操作的东西不存在，可能刚刚被别人删掉了。',
};

const hasChinese = (text: string): boolean => /[\u4e00-\u9fff]/.test(text);

/**
 * 把账号接口的报错变成一句能直接展示的话。
 * t 不传时直接返回中文原文：还没做多语言的页面（控制台里的少数老页面）照样能编译，也不会因为缺 t 崩掉。
 */
export function authErrorText(err: unknown, t?: TFn): string {
  const fallback = [errorMessage(err), err instanceof ApiError ? errorDetailText(err) : ''].filter(Boolean).join('：');
  if (!(err instanceof ApiError)) return fallback;
  // 被限速时服务端会算出还要等几秒（「验证码刚发过，请 37 秒后再试」），比表里的固定文案准：它用中文说了就听它的。
  if (err.status === 429 && hasChinese(err.message)) return fallback;
  const key = AUTH_ERROR_KEY[err.code];
  if (key === undefined) return fallback;
  return t ? t(key) : key;
}
