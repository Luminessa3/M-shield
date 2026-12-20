import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * 工作量证明。服务端签发一个带签名的挑战，客户端找一个计数器，
 * 让 SHA-256(挑战 + "." + 计数器) 的前导零位数达到指定难度。
 *
 * 挑战里绑定了访客的 IP 网段和 UA 哈希，所以一个解不能换 IP、换 UA 或过一会儿再拿来用。
 * 验证只需要一次哈希和一次签名校验，不用查库。
 */

export interface PowChallenge {
  v: 1;
  /** 站点的公开标识。 */
  s: string;
  /** 用途，只用于区分事件：silent、light、slider、clicktext。 */
  k: string;
  /** 签发时间，Unix 秒。 */
  t: number;
  /** 过期时间，Unix 秒。 */
  e: number;
  /** 难度：前导零位数。 */
  d: number;
  /** 挑战编号，随机。防重放时记它。 */
  n: string;
  /** 绑定值：HMAC(密钥, IP 网段 + UA 哈希)。 */
  b: string;
}

/** 计算绑定值。访客换了网段或 UA，绑定值就变了，旧解作废。 */
export function powBinding(key: string, ipPrefix: string | null, uaHash: string): string {
  return createHmac('sha256', key).update(`${ipPrefix ?? ''}|${uaHash}`).digest('hex').slice(0, 32);
}

export function createPowChallenge(input: { key: string; siteKey: string; kind: string; binding: string; bits: number; ttlSec: number; now?: number; nonce?: string }): string {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const payload: PowChallenge = {
    v: 1,
    s: input.siteKey,
    k: input.kind,
    t: now,
    e: now + input.ttlSec,
    d: input.bits,
    n: input.nonce ?? createHmac('sha256', input.key).update(`${input.siteKey}${input.kind}${now}${Math.random()}`).digest('hex').slice(0, 16),
    b: input.binding,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', input.key).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function parsePowChallenge(token: string, key: string): PowChallenge | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', key).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as PowChallenge;
    if (payload.v !== 1 || typeof payload.n !== 'string' || typeof payload.d !== 'number') return null;
    return payload;
  } catch {
    return null;
  }
}

export function powHash(token: string, counter: string): Buffer {
  return createHash('sha256').update(`${token}.${counter}`).digest();
}

/** 二进制前导零位数。 */
export function leadingZeroBits(buf: Buffer): number {
  let bits = 0;
  for (const byte of buf) {
    if (byte === 0) bits += 8;
    else {
      for (let mask = 0x80; mask > 0; mask >>= 1) {
        if ((byte & mask) !== 0) return bits;
        bits += 1;
      }
      break;
    }
  }
  return bits;
}

export type PowFailure = 'invalid' | 'expired' | 'binding' | 'difficulty' | 'format';

export type PowVerifyResult = { ok: true; challenge: PowChallenge; bits: number } | { ok: false; reason: PowFailure };

export function verifyPowSolution(input: { token: string; counter: string; key: string; binding: string; now?: number }): PowVerifyResult {
  if (typeof input.counter !== 'string' || input.counter.length === 0 || input.counter.length > 40 || !/^\d+$/.test(input.counter)) {
    return { ok: false, reason: 'format' };
  }
  const challenge = parsePowChallenge(input.token, input.key);
  if (!challenge) return { ok: false, reason: 'invalid' };
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (challenge.e <= now || challenge.t > now + 30) return { ok: false, reason: 'expired' };
  if (challenge.b !== input.binding) return { ok: false, reason: 'binding' };
  const bits = leadingZeroBits(powHash(input.token, input.counter));
  if (bits < challenge.d) return { ok: false, reason: 'difficulty' };
  return { ok: true, challenge, bits };
}

/** 暴力求解。只给测试和本地演示用；浏览器里用的是带进度和分片的版本。 */
export function solvePow(token: string, bits: number, maxAttempts = 200_000_000): string | null {
  for (let i = 0; i < maxAttempts; i += 1) {
    const counter = String(i);
    if (leadingZeroBits(powHash(token, counter)) >= bits) return counter;
  }
  return null;
}
