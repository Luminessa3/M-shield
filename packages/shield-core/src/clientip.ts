import { ipPrefix, isPrivateIp, normalizeIp } from './ip';

export type HeaderValue = string | string[] | undefined;
export type HeadersLike = Record<string, HeaderValue>;

export interface ClientIp {
  ip: string;
  prefix: string | null;
}

export interface ClientIpOptions {
  /**
   * 反向代理在访客真实 IP 右边固定追加的跳数。
   * trae-deploy 的边缘固定追加两跳（CDN 节点、内部网关），2026-12-20 实测。
   * 本地直连或别的托管环境按实际情况配置；设为 0 表示 X-Forwarded-For 最右边的值就是访客。
   */
  trustedHops?: number;
}

function first(headers: HeadersLike, name: string): string | undefined {
  const value = headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

/**
 * 从请求头里找出访客的真实 IP。
 *
 * 实测（2026-12-20，trae-deploy 的边缘）：X-Forwarded-For 的形态是
 *   [客户端自己塞进来的值…, 访客真实 IP, CDN 节点, 内部网关]
 * 平台会把自己看到的两个上游地址追加在右边，但不会清掉客户端自带的值，
 * 所以最左边的值可以随意伪造，不能直接取第一个。x-real-ip 给的是 CDN 节点，也不是访客。
 *
 * 做法：先跳过右边固定的那几跳（平台追加的），再从右往左跳过内网地址和 x-real-ip 指到的节点，
 * 碰到的第一个就是访客。客户端伪造的值都在访客真实 IP 的左边，走不到。
 *
 * 认不出访客时返回 null。调用方必须把「认不出」当作一种独立的情况处理，不能随便拿一个值顶上：
 * 否则所有访客会被算成同一个 IP，限速会误伤所有人。
 */
export function clientIpFromHeaders(headers: HeadersLike, socketAddress?: string | null, options: ClientIpOptions = {}): ClientIp | null {
  const raw = first(headers, 'x-forwarded-for') ?? '';
  const entries = raw
    .split(',')
    .map((item) => normalizeIp(item))
    .filter((item): item is string => item !== null);

  const trusted = new Set<string>();
  for (const name of ['x-real-ip', 'x-envoy-external-address']) {
    const value = normalizeIp(first(headers, name) ?? '');
    if (value) trusted.add(value);
  }

  const trustedHops = Math.max(0, options.trustedHops ?? 2);
  let i = entries.length - 1 - trustedHops;
  for (; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || trusted.has(entry) || isPrivateIp(entry)) continue;
    return { ip: entry, prefix: ipPrefix(entry) };
  }

  const own = normalizeIp(socketAddress ?? '');
  if (own && !isPrivateIp(own)) return { ip: own, prefix: ipPrefix(own) };
  return null;
}
