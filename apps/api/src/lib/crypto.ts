import { createCipheriv, createDecipheriv, createHmac, createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from 'node:crypto';

/** 把回调式的 scrypt 包成 Promise。 */
function scryptAsync(password: string, salt: Buffer, keylen: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keylen, options, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

const scrypt = scryptAsync;

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/** 适合做令牌的随机串：base64url，没有填充。 */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** 常数时间比较两个字符串，长度不同直接返回 false。 */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

// ---------- 口令 ----------

/** 口令哈希：scrypt，随机盐。存法：scrypt$N$r$p$salt$hash。 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = Buffer.from(parts[4] ?? '', 'base64');
  const expected = Buffer.from(parts[5] ?? '', 'base64');
  if (![n, r, p].every((v) => Number.isInteger(v) && v > 0) || expected.length === 0) return false;
  const key = await scrypt(password, salt, expected.length, { N: n, r, p, maxmem: SCRYPT_MAXMEM });
  return key.length === expected.length && timingSafeEqual(expected, key);
}

// ---------- 密钥的加密存储 ----------

/** AES-256-GCM。存法：1.<base64(iv | tag | ciphertext)>。 */
export function encryptSecret(masterKey: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const packed = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
  return `1.${packed.toString('base64')}`;
}

export function decryptSecret(masterKey: Buffer, boxed: string): string {
  const [version, payload] = boxed.split('.', 2);
  if (version !== '1' || !payload) throw new Error('未知的密钥封装版本');
  const packed = Buffer.from(payload, 'base64');
  const iv = packed.subarray(0, 12);
  const tag = packed.subarray(12, 28);
  const ciphertext = packed.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', masterKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

// ---------- 回源签名 ----------

function originSigningInput(method: string, pathWithQuery: string, unixSeconds: number): string {
  return `${method.toUpperCase()}\n${pathWithQuery}\n${unixSeconds}`;
}

/** 网关回源时放在签名头里的值。格式见协议包的 ORIGIN_SIGNATURE_PATTERN。 */
export function signOriginRequest(secret: string, method: string, pathWithQuery: string, keyId: string, now = Math.floor(Date.now() / 1000)): string {
  const hex = createHmac('sha256', secret).update(originSigningInput(method, pathWithQuery, now)).digest('hex');
  return `v1=${keyId}:${now}:${hex}`;
}

export interface OriginSignatureCheck {
  ok: boolean;
  /** keyId：签名里的密钥编号，用来找到对应的密钥。失败时为 null。 */
  keyId: string | null;
  reason?: string;
}

/**
 * 校验回源签名。源站中间件和这里的连通性检测共用同一套规则。
 * pathWithQuery 必须与网关签名时用的完全一致：路径加查询串，不含域名。
 */
export function verifyOriginSignature(input: {
  header: string;
  secret: string;
  method: string;
  pathWithQuery: string;
  now?: number;
  toleranceSeconds?: number;
}): OriginSignatureCheck {
  const { header, secret, method, pathWithQuery } = input;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const tolerance = input.toleranceSeconds ?? 300;
  const m = /^v1=([A-Za-z0-9_-]{1,64}):(\d{1,12}):([0-9a-f]{64})$/.exec(header.trim());
  if (!m) return { ok: false, keyId: null, reason: '签名格式不对' };
  const keyId = m[1] ?? null;
  const ts = Number(m[2]);
  const hex = m[3] ?? '';
  if (!Number.isFinite(ts) || Math.abs(now - ts) > tolerance) return { ok: false, keyId, reason: '签名已过期' };
  const expected = createHmac('sha256', secret).update(originSigningInput(method, pathWithQuery, ts)).digest('hex');
  if (!safeEqual(expected, hex)) return { ok: false, keyId, reason: '签名不匹配' };
  return { ok: true, keyId };
}
