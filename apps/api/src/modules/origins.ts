import { lookup } from 'node:dns/promises';
import { ORIGIN_SIGNATURE_HEADER, type OriginDto, type OriginInput, type OriginProbeResult, type OriginCheckResult } from '@mshield/protocol';
import type { Queryable } from '../db/db';
import { invalid } from '../lib/errors';
import { signOriginRequest } from '../lib/crypto';
import { isPrivateIp } from '../lib/ip';

export interface OriginRow {
  site_id: string;
  kind: 'custom' | 'traesite';
  url: string;
  require_signature: boolean;
  key_id: string;
  key_created_at: Date;
  updated_at: Date;
}

export interface PreparedOrigin {
  kind: 'custom' | 'traesite';
  url: string;
  requireSignature: boolean;
}

const PROBE_TIMEOUT_MS = 8_000;
const PROBE_USER_AGENT = 'M-Shield-OriginCheck/1.0';

export async function getOrigin(db: Queryable, siteId: string): Promise<OriginRow | null> {
  const { rows } = await db.query<OriginRow>('SELECT * FROM origins WHERE site_id = $1', [siteId]);
  return rows[0] ?? null;
}

export function toOriginDto(row: OriginRow | null): OriginDto | null {
  if (!row) return null;
  return {
    kind: row.kind,
    url: row.url,
    requireSignature: row.require_signature,
    keyId: row.key_id,
    keyCreatedAt: row.key_created_at.toISOString(),
  };
}

export async function insertOrigin(tx: Queryable, siteId: string, origin: PreparedOrigin, keyId: string): Promise<OriginRow> {
  const { rows } = await tx.query<OriginRow>(
    `INSERT INTO origins (site_id, kind, url, require_signature, key_id, key_created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, now(), now()) RETURNING *`,
    [siteId, origin.kind, origin.url, origin.requireSignature, keyId],
  );
  const row = rows[0];
  if (!row) throw new Error('创建源站失败');
  return row;
}

export async function updateOriginRow(tx: Queryable, siteId: string, patch: { url?: string; requireSignature?: boolean; kind?: 'custom' | 'traesite' }): Promise<OriginRow> {
  const current = await getOrigin(tx, siteId);
  if (!current) throw invalid('这个站点还没有配置源站');
  const { rows } = await tx.query<OriginRow>(
    'UPDATE origins SET url = $2, require_signature = $3, kind = $4, updated_at = now() WHERE site_id = $1 RETURNING *',
    [siteId, patch.url ?? current.url, patch.requireSignature ?? current.require_signature, patch.kind ?? current.kind],
  );
  const row = rows[0];
  if (!row) throw new Error('更新源站失败');
  return row;
}

export async function updateOriginKeyId(tx: Queryable, siteId: string, keyId: string): Promise<void> {
  await tx.query('UPDATE origins SET key_id = $2, key_created_at = now(), updated_at = now() WHERE site_id = $1', [siteId, keyId]);
}

/** 解析并检查用户填写的源站地址。规则见函数内的错误信息。 */
export async function prepareOrigin(input: OriginInput, config: { allowPrivateOrigins: boolean }): Promise<PreparedOrigin> {
  let parsed: URL;
  try {
    parsed = new URL(input.url.trim());
  } catch {
    throw invalid('源站地址不是合法的 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw invalid('源站地址只支持 http 和 https');
  if (parsed.username || parsed.password) throw invalid('源站地址不能带用户名或密码');
  if (parsed.search || parsed.hash) throw invalid('源站地址只能填协议、域名和端口，不能带参数');
  if (parsed.pathname !== '/' && parsed.pathname !== '') throw invalid('源站地址不能带路径');
  const hostname = parsed.hostname.toLowerCase();
  const kind: 'custom' | 'traesite' = input.kind ?? (hostname.endsWith('.traesite.cn') ? 'traesite' : 'custom');
  if (kind === 'traesite') {
    if (parsed.protocol !== 'https:') throw invalid('traesite 上的源站必须用 https');
    if (!hostname.endsWith('.traesite.cn')) throw invalid('traesite 上的源站域名必须以 .traesite.cn 结尾');
  } else if (!config.allowPrivateOrigins) {
    let addresses: { address: string }[];
    try {
      addresses = await lookup(hostname, { all: true });
    } catch {
      throw invalid('源站域名无法解析', { hostname });
    }
    if (addresses.length === 0 || addresses.some((a) => isPrivateIp(a.address))) {
      throw invalid('源站地址不能指向内网或本机', { hostname });
    }
  }
  return { kind, url: `${parsed.protocol}//${parsed.host}`, requireSignature: input.requireSignature ?? true };
}

export async function probeOrigin(url: string, headers: Record<string, string>, timeoutMs = PROBE_TIMEOUT_MS): Promise<OriginProbeResult> {
  const started = performance.now();
  try {
    const res = await fetch(url, { method: 'GET', headers: { 'user-agent': PROBE_USER_AGENT, ...headers }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    const status = res.status;
    return { ok: status >= 200 && status < 400, status, ms: Math.round(performance.now() - started) };
  } catch (err) {
    return { ok: false, status: null, ms: Math.round(performance.now() - started), error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 连通性检测与「绕过测试」：
 * 1. 带网关签名访问源站，正常应通；
 * 2. 不带签名访问源站。源站装了校验中间件时，这次应该被拒绝。
 */
export async function checkOrigin(origin: OriginRow, originSecret: string, keyId: string): Promise<OriginCheckResult> {
  const path = '/';
  const signed = await probeOrigin(origin.url, { [ORIGIN_SIGNATURE_HEADER]: signOriginRequest(originSecret, 'GET', path, keyId) });
  let unsigned: OriginProbeResult | null = null;
  let bypassProtected: boolean | null = null;
  if (origin.require_signature) {
    unsigned = await probeOrigin(origin.url, {});
    const status = unsigned.status;
    bypassProtected = status === null ? null : status === 401 || status === 403 ? true : status >= 200 && status < 400 ? false : null;
  }
  const summary = buildSummary(origin.require_signature, signed, unsigned, bypassProtected);
  return { checkedAt: new Date().toISOString(), url: origin.url, requireSignature: origin.require_signature, signed, unsigned, bypassProtected, summary };
}

function buildSummary(requireSignature: boolean, signed: OriginProbeResult, unsigned: OriginProbeResult | null, bypassProtected: boolean | null): string {
  if (!signed.ok) {
    return signed.error
      ? `带签名访问源站失败：${signed.error}`
      : `带签名访问源站返回 ${signed.status ?? '未知状态'}，源站可能没有放行网关的请求。`;
  }
  const latency = signed.ms === null ? '' : `，耗时 ${signed.ms} 毫秒`;
  if (!requireSignature) return `带签名访问源站成功${latency}。这个站点没有要求源站校验签名，绕过网关的请求也会被放行。`;
  if (bypassProtected === true) return `带签名访问源站成功${latency}。不带签名被拒绝（${unsigned?.status}），防绕过已生效。`;
  if (bypassProtected === false) {
    return `带签名访问源站成功${latency}。但不带签名也被放行（${unsigned?.status}）：源站还没有装校验中间件，攻击者可以绕过网关直连源站。`;
  }
  if (unsigned?.error) return `带签名访问源站成功${latency}。不带签名的检测失败：${unsigned.error}，无法判断防绕过是否生效。`;
  return `带签名访问源站成功${latency}。不带签名返回 ${unsigned?.status ?? '未知状态'}，无法判断防绕过是否生效。`;
}
