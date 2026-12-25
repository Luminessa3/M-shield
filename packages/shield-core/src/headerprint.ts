import { shortHash } from './crypto';
import { signal, type Signal } from './types';
import { claimsDesktopChromium } from './ua';

/**
 * 网络层的请求头指纹：只看 Node 的 rawHeaders（**到达顺序 + 有没有**），不看值。
 *
 * 平台不透传 TLS / JA3（边缘只给 IP、国家码这类信息），所以「这个连接是不是真的浏览器」这一层我们拿不到。
 * 但 HTTP 请求头还有一个很少被伪造的维度：**顺序**。浏览器的每个请求都是按内核固定的顺序发出的，
 * 而各种脚本客户端（curl、python-requests、Go、Java/OkHttp、Node 的 undici）各有各的默认顺序。
 * 用「顺序 + 是否存在」算一个哈希，就能把「声称自己是 Chrome、实际用 HTTP 库发的」这一类便宜地分出来。
 *
 * 边界（必须说清楚）：
 *   1. 这是**启发式**信号，不是判定依据。会自己拼请求头顺序的对手能绕开；它挡的是「拿现成库直接刷」这一大类。
 *   2. 顺序表是「这几个客户端版本的默认行为」，个别版本会多/少一个头。所以匹配只看**开头几个头**，
 *      并且命中之后只在事件里写「和 X 的默认行为一致」，不说「就是 X」。
 *   3. 权重 30–45，只加分不拦人：单靠它到不了拒绝阈值（默认 90），要和其他信号叠加才有处置。
 */

/** 参与指纹的头（浏览器和各类脚本客户端都会发、且顺序稳定的那批）。 */
export const HEADER_WATCH = [
  'host',
  'connection',
  'user-agent',
  'accept',
  'accept-encoding',
  'accept-language',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'sec-fetch-user',
] as const;

/** 已知工具栈的典型开头顺序（按它们默认发出请求头的先后整理）。 */
const TOOL_ORDERS: ReadonlyArray<{ name: string; prefix: readonly string[]; without?: readonly string[] }> = [
  // curl 8.x：Host、User-Agent、Accept（不带 --compressed 时没有 Accept-Encoding）。
  { name: 'curl', prefix: ['host', 'user-agent', 'accept'], without: ['accept-encoding'] },
  // python-requests：requests 会话的自带头顺序是 User-Agent、Accept-Encoding、Accept、Connection。
  { name: 'python-requests', prefix: ['user-agent', 'accept-encoding', 'accept'] },
  // Go 的 net/http：Host、User-Agent、Accept-Encoding: gzip，其余头自己排。
  { name: 'Go net/http', prefix: ['host', 'user-agent', 'accept-encoding'] },
  // OkHttp（Java/Android 上最常见的 HTTP 客户端）：Host、Connection、Accept-Encoding: gzip、User-Agent。
  { name: 'OkHttp', prefix: ['host', 'connection', 'accept-encoding'] },
];

export interface HeaderFingerprint {
  /** 参与指纹的头，按到达顺序（重复的头只留第一次）。 */
  order: string[];
  /** 「顺序 + 是否存在」的哈希。同一个客户端同一类请求应当稳定。 */
  hash: string;
  /** 命中已知工具栈时的名字（疑似）。 */
  tool: string | null;
  /** UA 声称是桌面版 Chromium，却缺 Sec-CH-UA 或 Sec-Fetch-*（这类浏览器一定会带）。 */
  missingHints: boolean;
  /** 缺了哪些（写给事件看）。 */
  missing: string[];
}

/** 空的指纹：拿不到 rawHeaders 时用它，判定时按「没信息」处理。 */
export const EMPTY_HEADER_FINGERPRINT: HeaderFingerprint = { order: [], hash: shortHash('', 'hdr'), tool: null, missingHints: false, missing: [] };

/**
 * 从 rawHeaders（[名字, 值, 名字, 值, …]）算指纹。
 * Fastify 的 req.raw.rawHeaders 就是 this 形状：Node 按**收到头的原始顺序**放在这里，不排序、不去重。
 */
export function headerFingerprint(rawHeaders: readonly string[] | null | undefined, ua: string): HeaderFingerprint {
  if (!rawHeaders || rawHeaders.length === 0) {
    return { ...EMPTY_HEADER_FINGERPRINT, missingHints: claimsDesktopChromium(ua) };
  }
  const order: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = (rawHeaders[i] ?? '').toLowerCase();
    if (!name) continue;
    // sec-fetch-* 会往后加（user 只在特定请求上有），按前缀收进来。
    const watched = (HEADER_WATCH as readonly string[]).includes(name) || name.startsWith('sec-fetch-');
    if (!watched || seen.has(name)) continue;
    seen.add(name);
    order.push(name);
  }
  const present = HEADER_WATCH.map((name) => (seen.has(name) ? '1' : '0')).join('');
  const hash = shortHash(`${present}|${order.join(',')}`, 'hdr');
  const tool = TOOL_ORDERS.find((t) => t.prefix.every((name, i) => order[i] === name) && (t.without ?? []).every((name) => !seen.has(name)))?.name ?? null;
  const missing: string[] = [];
  if (!seen.has('sec-ch-ua')) missing.push('Sec-CH-UA');
  if (!seen.has('sec-fetch-mode')) missing.push('Sec-Fetch-Mode');
  // 只有「声称是桌面版 Chromium」时才把缺失当可疑：手机浏览器、微信、Firefox、Safari 本来就不带这些头。
  return { order, hash, tool, missingHints: claimsDesktopChromium(ua) && missing.length > 0, missing };
}

/**
 * 请求头指纹对应的信号。
 * 和别的信号一样：不命中时也留在列表里（weight 保留），控制台能看到「查过了、没问题」。
 */
export function headerOrderSignals(fp: HeaderFingerprint): Signal[] {
  const weight = fp.tool ? 45 : 30;
  if (fp.tool) return [signal('env.hdr', weight, true, `请求头的顺序和 ${fp.tool} 的默认行为一致（浏览器不会这样发）`)];
  if (fp.missingHints) return [signal('env.hdr', weight, true, `UA 声称是桌面版 Chrome，但没有 ${fp.missing.join(' / ')} 头`)];
  return [signal('env.hdr', weight, false)];
}
