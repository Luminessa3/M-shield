import { isIP } from 'node:net';

/** 规范化 IP：去空格，IPv4 映射的 IPv6（::ffff:1.2.3.4）还原成 IPv4，IPv6 压成最短小写写法。不合法返回 null。 */
export function normalizeIp(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  if (mapped?.[1] && isIP(mapped[1]) === 4) return mapped[1];
  const version = isIP(value);
  if (version === 4) return value;
  if (version !== 6) return null;
  // Node 的 isIP 偶尔会把带 '%' 的怪写法当成 IPv6（如 '::639%:6c0aC2'），展开不了就是不合法。
  const expanded = expandIpv6(value);
  return expanded ? compressIpv6(expanded) : null;
}

/**
 * IP 所属的聚合网段：IPv4 取 /24，IPv6 取 /64。速率限制和信誉都按这个粒度聚合，兼顾动态 IP。
 * 先规范化：IPv4 映射的写法（::ffff:1.2.3.4）就是 IPv4，按 /24 算，和签发令牌时（访客 IP 已经规范化过）一致。
 */
export function ipPrefix(ip: string): string | null {
  const value = normalizeIp(ip);
  if (!value) return null;
  if (isIP(value) === 4) {
    const p = value.split('.');
    return `${p[0]}.${p[1]}.${p[2]}.0/24`;
  }
  const groups = expandIpv6(value);
  if (!groups) return null;
  return `${compressIpv6([...groups.slice(0, 4), '0', '0', '0', '0'])}/64`;
}

/** 把 IPv6 展开成 8 个四位小写十六进制分组。不是合法 IPv6 时返回 null。 */
export function expandIpv6(ip: string): string[] | null {
  if (isIP(ip) !== 6) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? splitGroups(halves[0]) : [];
  const tail = halves.length === 2 && halves[1] ? splitGroups(halves[1]) : [];
  const groups = [...head, ...tail];
  if (groups.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  const missing = 8 - groups.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const full = halves.length === 2 ? [...head, ...Array.from({ length: missing }, () => '0'), ...tail] : groups;
  return full.map((g) => parseInt(g, 16).toString(16));
}

/**
 * 把一段地址拆成分组。最后一段可以是 IPv4 的点分写法（64:ff9b::1.2.3.4 这种 NAT64 地址），
 * 按规定它等于两个十六进制分组。
 */
function splitGroups(text: string): string[] {
  const parts = text.split(':');
  const last = parts[parts.length - 1] ?? '';
  if (last.includes('.')) {
    if (isIP(last) !== 4) return parts;
    const [a = 0, b = 0, c = 0, d = 0] = last.split('.').map(Number);
    return [...parts.slice(0, -1), ((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
  }
  return parts;
}

/** 把 8 个分组压成最短写法（最长的连续零段换成 ::，每组去掉前导零）。 */
export function compressIpv6(groups: readonly string[]): string {
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] === '0') {
      let j = i;
      while (j < 8 && groups[j] === '0') j += 1;
      const length = j - i;
      if (length >= 2 && length > bestLength) {
        bestStart = i;
        bestLength = length;
      }
      i = j;
    } else {
      i += 1;
    }
  }
  if (bestStart === -1) return groups.join(':');
  return `${groups.slice(0, bestStart).join(':')}::${groups.slice(bestStart + bestLength).join(':')}`;
}

/** 是否内网、本机、链路本地或运营商级 NAT 地址。不认识的地址按不安全处理，返回 true。 */
export function isPrivateIp(input: string): boolean {
  const ip = normalizeIp(input);
  if (!ip) return true;
  if (isIP(ip) === 4) {
    const [a = -1, b = -1] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const groups = expandIpv6(ip);
  if (!groups) return true;
  const first = parseInt(groups[0] ?? '0', 16);
  if (groups.every((g) => g === '0')) return true;
  if (groups[7] === '1' && groups.slice(0, 7).every((g) => g === '0')) return true;
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  return false;
}

/** 校验并规范化 CIDR：要求是「IP/前缀长度」。返回 null 表示不合法。 */
export function normalizeCidr(value: string): string | null {
  const text = value.trim();
  const slash = text.lastIndexOf('/');
  if (slash <= 0) return null;
  const base = normalizeIp(text.slice(0, slash));
  const len = Number(text.slice(slash + 1));
  if (!base || !Number.isInteger(len)) return null;
  const max = isIP(base) === 4 ? 32 : 128;
  if (len < 0 || len > max) return null;
  return `${base}/${len}`;
}

/** 规范化 ASN：必须是 AS 加数字，统一大写。 */
export function normalizeAsn(value: string): string | null {
  const text = value.trim().toUpperCase();
  return /^AS\d+$/.test(text) ? text : null;
}

/** IP 是否落在某个 CIDR 里。支持任意前缀长度。 */
export function ipInCidr(ip: string, cidr: string): boolean {
  const [base, lenPart] = cidr.split('/');
  const len = Number(lenPart);
  if (!base || !Number.isInteger(len)) return false;
  if (isIP(ip) !== isIP(base)) return false;
  const a = Buffer.from(isIP(ip) === 4 ? ip.split('.').map(Number) : expandIpv6ToBytes(ip));
  const b = Buffer.from(isIP(base) === 4 ? base.split('.').map(Number) : expandIpv6ToBytes(base));
  if (a.length !== b.length) return false;
  let remaining = len;
  for (let i = 0; i < a.length && remaining > 0; i += 1) {
    const take = Math.min(8, remaining);
    const mask = take === 8 ? 0xff : (0xff << (8 - take)) & 0xff;
    if ((a[i]! & mask) !== (b[i]! & mask)) return false;
    remaining -= take;
  }
  return true;
}

function expandIpv6ToBytes(ip: string): number[] {
  const groups = expandIpv6(ip) ?? [];
  const out: number[] = [];
  for (const g of groups) {
    const v = parseInt(g, 16);
    out.push((v >> 8) & 0xff, v & 0xff);
  }
  return out;
}
