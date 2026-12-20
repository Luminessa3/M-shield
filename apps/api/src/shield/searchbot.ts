import { lookup, reverse } from 'node:dns/promises';
import { normalizeIp } from '@mshield/shield-core';

/**
 * 搜索引擎蜘蛛的验证。只看 UA 谁都能冒充，所以按各家公布的办法做「正向确认的反向 DNS」：
 *   IP → 反向解析得到主机名 → 主机名要落在这家搜索引擎的域名下 → 主机名再正向解析，要包含这个 IP。
 * 三步都过才算。任何一步失败（包括 DNS 超时）都按「不是」处理，也就是当普通流量。
 *
 * 域名清单：Google、Bing、DuckDuckGo、Yandex、Apple 按各家官方文档；国内几家按公开资料整理，
 * 没有逐家核对过官方声明，所以只认最稳妥的一级域名。认错的后果只是「当成普通流量」，不会误放。
 */
interface BotRule {
  test: RegExp;
  domains: string[];
}

const RULES: BotRule[] = [
  { test: /Googlebot|Google-PageRenderer|Google-InspectionTool|Google-Extended/i, domains: ['googlebot.com', 'google.com'] },
  { test: /bingbot|bingpreview|adidxbot|MicrosoftPreview/i, domains: ['search.msn.com'] },
  { test: /Baiduspider/i, domains: ['baidu.com'] },
  { test: /Sogou web spider|Sogou News Spider|Sogou inst spider/i, domains: ['sogou.com'] },
  { test: /360Spider|HaoSouSpider/i, domains: ['so.com', '360.cn'] },
  { test: /YisouSpider/i, domains: ['yisou.com'] },
  { test: /Bytespider/i, domains: ['bytedance.com', 'bytecdn.cn', 'zijieapi.com'] },
  { test: /DuckDuckBot/i, domains: ['duckduckgo.com'] },
  { test: /YandexBot|YandexImages|YandexMobileBot/i, domains: ['yandex.ru', 'yandex.net', 'yandex.com'] },
  { test: /Applebot/i, domains: ['apple.com'] },
];

const DNS_TIMEOUT_MS = 3_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('dns-timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export class SearchBotVerifier {
  private readonly cache = new Map<string, { ok: boolean; at: number }>();

  constructor(private readonly ttlMs = 3_600_000) {}

  /** 这个 IP 是不是真的属于 UA 里自称的那家搜索引擎。 */
  async verify(ip: string, ua: string): Promise<boolean> {
    const rule = RULES.find((r) => r.test.test(ua));
    if (!rule) return false;
    const key = `${rule.domains[0]}|${ip}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.ok;
    let ok = false;
    try {
      const hosts = await withTimeout(reverse(ip), DNS_TIMEOUT_MS);
      const host = hosts.find((h) => rule.domains.some((d) => h === d || h.endsWith(`.${d}`)));
      if (host) {
        const addresses = await withTimeout(lookup(host, { all: true }), DNS_TIMEOUT_MS);
        ok = addresses.some((a) => normalizeIp(a.address) === normalizeIp(ip));
      }
    } catch {
      ok = false;
    }
    if (this.cache.size > 5000) this.cache.clear();
    this.cache.set(key, { ok, at: Date.now() });
    return ok;
  }
}
