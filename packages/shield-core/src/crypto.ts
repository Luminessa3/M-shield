import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const b64u = (input: Buffer): string => input.toString('base64url');

/** 短哈希：用来把 UA、挑战编号这类东西变成定长、不泄露原值的键。 */
export function shortHash(input: string, salt = ''): string {
  return createHmac('sha256', `mshield-hash${salt}`).update(input).digest('hex').slice(0, 16);
}

export function hmacHex(key: string, data: string): string {
  return createHmac('sha256', key).update(data).digest('hex');
}

export function randomId(bytes = 12): string {
  return randomBytes(bytes).toString('base64url');
}

/** 常数时间比较两个字符串。长度不同直接返回 false。 */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export interface JwtOptions {
  /** 校验或签发的时间，Unix 秒。不传取当前时间。 */
  now?: number;
}

/**
 * 签一个 HS256 的 JWT。密钥就是 secret 这串字符的 UTF-8 字节，
 * 这样客户的服务器用任何 JWT 库都能离线校验我们签发的令牌。
 */
export function signJwt(payload: object, secret: string, options: JwtOptions = {}): string {
  const iat = options.now ?? Math.floor(Date.now() / 1000);
  const header = b64u(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = b64u(Buffer.from(JSON.stringify({ iat, ...payload })));
  const signature = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${signature}`;
}

export interface VerifiedJwt {
  payload: Record<string, unknown>;
  /** 签名有效，但已经过期。 */
  expired: boolean;
  now: number;
}

/** 验签并检查过期。签名不对或格式不对返回 null。 */
export function verifyJwt(token: string, secret: string, options: JwtOptions = {}): VerifiedJwt | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  if (!h || !p || !s) return null;
  const expected = createHmac('sha256', secret).update(`${h}.${p}`).digest();
  const given = Buffer.from(s, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let payload: Record<string, unknown>;
  try {
    const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as { alg?: unknown };
    if (header.alg !== 'HS256') return null;
    payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const exp = typeof payload.exp === 'number' ? payload.exp : 0;
  return { payload, expired: exp <= now, now };
}

// ---------- AES-256-GCM 封装 ----------
// 把不能让客户端看见的内容（比如拼图的答案）装进一个不透明的字符串。客户端原样带回来，我们再解开。

export function seal(obj: unknown, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return `1.${iv.toString('base64url')}.${ciphertext.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}`;
}

export function unseal<T = Record<string, unknown>>(token: string, key: Buffer): T | null {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== '1') return null;
  const [, ivPart, ctPart, tagPart] = parts;
  if (!ivPart || !ctPart || !tagPart) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivPart, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
    const plain = Buffer.concat([decipher.update(Buffer.from(ctPart, 'base64url')), decipher.final()]).toString('utf8');
    return JSON.parse(plain) as T;
  } catch {
    return null;
  }
}
