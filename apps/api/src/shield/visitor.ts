import { claimsMobile, clientIpFromHeaders, headerFingerprint, shortHash, type GeoIndex, type HeaderFingerprint } from '@mshield/shield-core';

/** 请求头的统一表示：Fastify 的 req.headers 就是这个形状。 */
export type HeaderMap = Record<string, string | string[] | undefined>;

/** 边缘透传上来的 TLS 指纹所在的头。trae-deploy 用这个名字（2026-12-20 实测）。 */
export const JA3_HEADER = 'x-bdssl-ja3';

/**
 * 一次请求里能直接看出来的访客信息。防护盾的三种入口（整站代理、嵌入式脚本、人机验证组件）
 * 都先把请求整理成这个结构，后面的判定只认它。
 */
export interface Visitor {
  ip: string | null;
  /** 聚合网段：IPv4 /24、IPv6 /64。令牌绑定和限速都用它，比单个 IP 稳。 */
  prefix: string | null;
  ua: string;
  uaHash: string;
  /** TLS 指纹（JA3 的 MD5），没有就是 null。 */
  ja3: string | null;
  accept: string;
  acceptLanguage: string | undefined;
  secChUa: string | undefined;
  secFetchMode: string | undefined;
  method: string;
  /** 路径，不含查询串，未解码。 */
  rawPath: string;
  /** 解码一次后的路径。解码失败时等于 rawPath。 */
  path: string;
  query: string;
  /** 浏览器是不是想打开一个网页（而不是取图片、脚本或调接口）。 */
  wantsHtml: boolean;
  /** 像是页面引用的子资源：图片、样式、脚本、字体等。 */
  subresource: boolean;
  /** UA 声称是手机或平板。 */
  mobile: boolean;
  /**
   * 访客所在国家（两位大写码）。优先用平台边缘透传的头；没有头时用离线 IP 库（素材目录 geo/，
   * DB-IP Lite）查；都没有就是 null。自定义规则的 country 条件靠它，取不到时代码当作「不匹配」。
   */
  country: string | null;
  /**
   * 访客 IP 所属的自治域号。来源同上（边缘头优先，离线库兜底）；取不到是 null（不用 0 当缺省，0 是保留值）。
   */
  asn: number | null;
  /** ASN 对应的机构名（离线库才有）。用来认出「云厂商 / 数据中心」，比静态网段清单准。 */
  asnOrg: string | null;
  /**
   * 网络层请求头指纹（到达顺序 + 有没有）。平台不透传 TLS/JA3，这一项是那一层的替代品：
   * 浏览器发请求头的顺序是内核固定的，脚本客户端各有各的默认顺序（见 shield-core 的 headerprint.ts）。
   */
  hdr: HeaderFingerprint;
}

function one(headers: HeaderMap, name: string): string | undefined {
  const value = headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

/** 从请求头里取 TLS 指纹：只认 32 位十六进制，大小写统一。 */
export function ja3FromHeaders(headers: HeaderMap): string | null {
  const raw = one(headers, JA3_HEADER)?.trim().toLowerCase() ?? '';
  const m = /^([0-9a-f]{32})/.exec(raw);
  return m ? m[1]! : null;
}

export function decodePath(rawPath: string): string {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
}

/** 请求的是不是一个网页。浏览器打开页面时 Accept 里一定有 text/html。 */
export function wantsHtml(accept: string | undefined): boolean {
  if (!accept) return false;
  return /text\/html|application\/xhtml\+xml/i.test(accept);
}

const SUBRESOURCE_DEST = new Set(['image', 'style', 'script', 'font', 'track', 'video', 'audio', 'embed', 'object', 'manifest', 'worker']);

/**
 * 边缘透传国家码用的头。平台之间叫法不一样，按顺序取第一个有值的：
 *   x-country        trae-deploy 之类的托管平台
 *   cf-ipcountry     Cloudflare
 *   x-vercel-ip-country / x-geo-country   别的托管平台和自建边缘
 * 值统一成两位大写；XX、T1（Cloudflare 的「未知」「Tor」）当作取不到。
 */
const COUNTRY_HEADERS = ['x-country', 'cf-ipcountry', 'x-vercel-ip-country', 'x-geo-country'] as const;

export function countryFromHeaders(headers: HeaderMap): string | null {
  for (const name of COUNTRY_HEADERS) {
    const raw = one(headers, name)?.trim().toUpperCase() ?? '';
    if (!/^[A-Z]{2}$/.test(raw)) continue;
    if (raw === 'XX' || raw === 'T1') continue;
    return raw;
  }
  return null;
}

/** 边缘透传的自治域号，可能是 4134 或 AS4134。认不出就是 null。 */
export function asnFromHeaders(headers: HeaderMap): number | null {
  const raw = one(headers, 'x-asn')?.trim() ?? '';
  const m = /^(?:AS)?(\d{1,10})$/i.exec(raw);
  if (!m?.[1]) return null;
  const value = Number(m[1]);
  // 0 和超过 32 位无符号范围的值都不是真实的 ASN。
  return Number.isInteger(value) && value > 0 && value <= 4_294_967_295 ? value : null;
}

/**
 * 像不像页面引用的子资源。看 Sec-Fetch-Dest（浏览器都会带）和 Accept。
 * 这类请求即使没有通行令牌也放行，否则令牌过期时页面上会出现破图、样式丢失。
 */
export function isSubresource(headers: HeaderMap, method: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const dest = one(headers, 'sec-fetch-dest')?.toLowerCase();
  if (dest && SUBRESOURCE_DEST.has(dest)) return true;
  if (!dest && one(headers, 'sec-fetch-mode')?.toLowerCase() === 'no-cors') return true;
  const accept = one(headers, 'accept') ?? '';
  if (!accept || accept.includes('text/html')) return false;
  return /^image\/|text\/css|application\/(font-woff2?|javascript|x-javascript)|font\//i.test(accept.split(',')[0] ?? '');
}

export interface VisitorInit {
  headers: HeaderMap;
  /**
   * Node 的原始请求头列表（req.raw.rawHeaders：[名字, 值, 名字, 值, …]）。**带顺序**，headers 对象不带。
   * 不传就没有网络层指纹（判定时按「没信息」处理）。
   */
  rawHeaders?: readonly string[];
  method: string;
  /** 原始 URL（含查询串），或者只有路径。 */
  url: string;
  socketAddress?: string | null;
  /** 反向代理在访客真实 IP 右边固定追加的跳数。 */
  trustedHops?: number;
  /** 接口类入口没有「页面」的概念，直接给整理好的路径和查询串。 */
  path?: string;
  query?: string;
}

export function visitorFromRequest(init: VisitorInit, geo?: GeoIndex | null): Visitor {
  const { headers, method } = init;
  const client = clientIpFromHeaders(headers, init.socketAddress ?? null, { trustedHops: init.trustedHops ?? 2 });
  const ua = (one(headers, 'user-agent') ?? '').slice(0, 512);
  const accept = one(headers, 'accept') ?? '';
  let rawPath = init.path ?? '/';
  let query = init.query ?? '';
  if (init.path === undefined) {
    const url = init.url || '/';
    const q = url.indexOf('?');
    rawPath = q >= 0 ? url.slice(0, q) : url;
    query = q >= 0 ? url.slice(q + 1) : '';
  }
  if (!rawPath.startsWith('/')) rawPath = `/${rawPath}`;
  const visitor: Visitor = {
    ip: client?.ip ?? null,
    prefix: client?.prefix ?? null,
    ua,
    uaHash: shortHash(ua, 'ua'),
    ja3: ja3FromHeaders(headers),
    accept,
    acceptLanguage: one(headers, 'accept-language'),
    secChUa: one(headers, 'sec-ch-ua'),
    secFetchMode: one(headers, 'sec-fetch-mode'),
    method: method.toUpperCase(),
    rawPath: rawPath.slice(0, 2048),
    path: decodePath(rawPath).slice(0, 2048),
    query: query.slice(0, 2048),
    wantsHtml: wantsHtml(accept),
    subresource: isSubresource(headers, method),
    mobile: claimsMobile(ua),
    country: countryFromHeaders(headers),
    asn: asnFromHeaders(headers),
    asnOrg: null,
    hdr: headerFingerprint(init.rawHeaders, ua),
  };
  // 边缘没透传国家/ASN 头时，用离线 IP 库补上。边缘头优先（它更接近真实出口）。
  if (geo && visitor.ip) {
    const hit = geo.lookup(visitor.ip);
    if (hit) {
      if (visitor.asn === null) visitor.asn = hit.asn;
      if (visitor.country === null) visitor.country = hit.country;
      visitor.asnOrg = hit.org;
    }
  }
  return visitor;
}
