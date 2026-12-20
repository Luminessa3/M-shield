import { claimsDesktopChromium, browserFamily, knownToolName, searchBotName } from './ua';
import { signal, type Signal } from './types';

/**
 * 不需要浏览器配合、只看这一个请求就能得到的信号。
 * 这些信号拦不住会伪装的对手，但能便宜地挡掉最常见的那一类：直接拿 HTTP 库来刷的脚本。
 */

export interface RequestFacts {
  path: string;
  query: string;
  ua: string;
  /** 边缘透传上来的 TLS 指纹（JA3 的 MD5）。没有就是 null。 */
  ja3: string | null;
  accept: string | undefined;
  acceptLanguage: string | undefined;
  secChUa: string | undefined;
  /** 浏览器自己加的 Sec-Fetch-Mode 头。Chromium 76 起所有请求都带。 */
  secFetchMode: string | undefined;
}

/** 本分钟内已经发生的次数。token 为 null 表示没有令牌。 */
export interface RateCounts {
  ip: number;
  prefix: number;
  token: number | null;
}

export interface ServerSignalOptions {
  honeypotPaths: string[];
  ja3Blocked: string[];
  /** 不传表示不查速率。 */
  rate?: RateCounts;
  limits?: { perIpPerMinute: number; perTokenPerMinute: number };
  hasClearance: boolean;
  /**
   * UA 自称搜索引擎蜘蛛时，反向 DNS 验证的结果。
   * 没验证或没通过，就按「冒充搜索引擎」计分：冒充搜索引擎是想让网站放行它，比普通爬虫更可疑。
   */
  searchBotVerified?: boolean;
}

/**
 * 默认的蜜罐路径。正常访客不会访问它们，访问了基本可以断定是扫描器或攻击者在找突破口。
 * 站点可以在策略里改这份名单。
 */
export const DEFAULT_HONEYPOT_PATHS: readonly string[] = [
  '/.env', '/.git', '/.svn', '/.hg/', '/.ds_store', '/.aws/', '/.ssh/', '/id_rsa', '/wp-config', '/xmlrpc.php',
  '/phpmyadmin', '/pma/', '/adminer', '/vendor/phpunit', '/eval.php', '/shell.php', '/wso.php', '/actuator/', '/etc/passwd', '/cgi-bin/',
];

/**
 * 默认按非浏览器处理的 TLS 指纹。2026-12-20 在 trae-deploy 上实测得到：
 * Node 的 fetch、Python 3.13 的 urllib、Windows 上用 SChannel 的 curl 和 PowerShell。
 * Chrome 等浏览器每次连接的指纹都会变，所以不能反过来做「浏览器白名单」，只能拉黑已知的工具。
 */
export const DEFAULT_TOOL_JA3: readonly string[] = ['a8260549cc611185a94a7d75540e904f', '18dea24cf8edc7ee1c61554fd887c173', '00995777e42d4df1b4947e36ed59e03d'];

const SCANNER_PATTERNS: [RegExp, string][] = [
  [/\.\.[/\\]|%2e%2e/i, '路径穿越'],
  [/union[\s+]+(all[\s+]+)?select|information_schema|sleep\(\s*\d|benchmark\(\s*\d|load_file\(|into[\s+]+outfile|or[\s+]+1=1|'\s*or\s*'/i, 'SQL 注入'],
  [/<script|%3cscript|javascript:alert|onerror\s*=|onload\s*=/i, '跨站脚本'],
  [/\/etc\/passwd|php:\/\/input|php:\/\/filter|file:\/\/\/|c:\\windows|win\.ini/i, '读取系统文件'],
  [/`\$\(|;\s*(cat|ls|id|wget|curl|nc)\s|&&\s*(cat|ls|id)\s/i, '命令注入'],
];

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

/** 请求像不像扫描器。返回命中的攻击类型，没有返回 null。 */
export function scannerKind(path: string, query: string): string | null {
  const target = `${safeDecode(path)}?${safeDecode(query)}`;
  for (const [re, name] of SCANNER_PATTERNS) if (re.test(target)) return name;
  return null;
}

export function matchesHoneypot(path: string, honeypotPaths: string[]): string | null {
  const lower = path.toLowerCase();
  const hit = honeypotPaths.find((p) => p.length > 1 && lower.startsWith(p.toLowerCase()));
  return hit ?? null;
}

export function evaluateServerSignals(facts: RequestFacts, opts: ServerSignalOptions): Signal[] {
  const out: Signal[] = [];

  const honeypot = matchesHoneypot(facts.path, opts.honeypotPaths);
  out.push(signal('honeypot', 100, Boolean(honeypot), honeypot ? `访问了蜜罐路径 ${honeypot}` : undefined));

  const scanner = scannerKind(facts.path, facts.query);
  out.push(signal('scanner', 95, Boolean(scanner), scanner ?? undefined));

  const tool = knownToolName(facts.ua);
  out.push(signal('ua.tool', 55, Boolean(tool), tool ? `UA 是 ${tool}` : undefined));

  const claimsSearchBot = searchBotName(facts.ua);
  const fakeSearchBot = claimsSearchBot !== null && opts.searchBotVerified !== true;
  out.push(signal('ua.fake_searchbot', 70, fakeSearchBot, fakeSearchBot ? `自称 ${claimsSearchBot}，但反向 DNS 验证没通过` : undefined));

  const ja3 = facts.ja3 ? opts.ja3Blocked.includes(facts.ja3.toLowerCase()) : false;
  out.push(signal('ja3.tool', 60, ja3, ja3 ? `TLS 指纹 ${facts.ja3} 属于已知的程序` : undefined));

  const family = browserFamily(facts.ua);
  const claimsBrowser = family !== 'other';
  const accept = (facts.accept ?? '').trim();
  // fetch() 默认就是 Accept: */*，浏览器调接口时都这样，不能算不合理；只有完全没有 Accept 才可疑。
  const noAccept = accept === '';
  const noLanguage = !facts.acceptLanguage;
  const noClientHints = claimsDesktopChromium(facts.ua) && !facts.secChUa;
  // Chromium 76 起所有请求都带 Sec-Fetch-* 头，桌面版 Chrome、Edge、微信、QQ 都有。声称是桌面 Chromium 却没有，多半是脚本填了个浏览器的 UA。
  const noSecFetch = claimsDesktopChromium(facts.ua) && !facts.secFetchMode;
  const implausible = claimsBrowser && (noAccept || noLanguage || noClientHints || noSecFetch);
  const weight = noAccept ? 35 : noLanguage ? 30 : noSecFetch ? 30 : noClientHints ? 25 : 0;
  out.push(
    signal(
      'headers.implausible',
      weight,
      implausible,
      implausible
        ? `UA 说是浏览器，但缺少${noAccept ? ' Accept' : ''}${noLanguage ? ' Accept-Language' : ''}${noSecFetch ? ' Sec-Fetch 头' : ''}${noClientHints ? ' Client Hints' : ''}`
        : undefined,
    ),
  );

  out.push(signal('no_token', 15, !opts.hasClearance, opts.hasClearance ? undefined : '没有通行令牌'));

  // 速率这几项始终留在列表里：没查的时候是「没命中」，控制台能看出查过。
  const rate = opts.rate;
  const ipLimit = opts.limits?.perIpPerMinute ?? Number.POSITIVE_INFINITY;
  const tokenLimit = opts.limits?.perTokenPerMinute ?? Number.POSITIVE_INFINITY;
  const overIp = rate !== undefined && rate.ip > ipLimit;
  const overPrefix = rate !== undefined && rate.prefix > ipLimit * 5;
  const overToken = rate !== undefined && rate.token !== null && rate.token > tokenLimit;
  out.push(signal('rate.ip', 45, overIp, overIp ? `这个 IP 本分钟 ${rate!.ip} 次，上限 ${ipLimit}` : undefined));
  out.push(signal('rate.prefix', 25, overPrefix, overPrefix ? `这个网段本分钟 ${rate!.prefix} 次` : undefined));
  out.push(signal('rate.token', 45, overToken, overToken ? `这个令牌本分钟 ${rate!.token} 次，上限 ${tokenLimit}` : undefined));
  return out;
}
