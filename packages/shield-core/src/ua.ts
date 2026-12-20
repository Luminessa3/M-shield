/** User-Agent 的粗分类。只求够用，不求穷举。 */

export type BrowserFamily = 'chromium' | 'firefox' | 'safari' | 'wechat' | 'qq' | 'uc' | 'edge-legacy' | 'ie' | 'other';

const TOOL_PATTERNS: [RegExp, string][] = [
  [/HeadlessChrome/i, 'HeadlessChrome'],
  [/\b(?:curl|Wget|libwww-perl|HTTPie|PostmanRuntime|Insomnia|python-requests|Python-urllib|aiohttp|httpx|okhttp|Go-http-client|Java\/|Apache-HttpClient|Jakarta-Commons|Scrapy|node-fetch|undici|axios|Got\/|RestSharp|SquareOkHttp)\b/, 'http-library'],
  [/Puppeteer|Playwright|Selenium|PhantomJS|Nightmare|CasperJS|zombie|jsdom|headless/i, 'automation-tool'],
  [/\b(?:bot|crawler|spider|slurp|fetcher|archiver)\b/i, 'bot'],
];

const SEARCH_BOT_PATTERNS: [RegExp, string][] = [
  [/Googlebot/i, 'Googlebot'],
  [/bingbot/i, 'bingbot'],
  [/Baiduspider/i, 'Baiduspider'],
  [/Sogou web spider|Sogou News Spider/i, 'Sogou'],
  [/360Spider|HaoSouSpider/i, '360Spider'],
  [/YisouSpider/i, 'YisouSpider'],
  [/Bytespider/i, 'Bytespider'],
  [/DuckDuckBot/i, 'DuckDuckBot'],
  [/YandexBot/i, 'YandexBot'],
  [/Applebot/i, 'Applebot'],
  [/bingpreview|Google-PageRenderer|Google-InspectionTool/i, 'search-preview'],
];

/** 是不是自称搜索引擎的蜘蛛。只是自称，还要过反向 DNS 验证。 */
export function searchBotName(ua: string): string | null {
  if (!ua) return null;
  for (const [re, name] of SEARCH_BOT_PATTERNS) if (re.test(ua)) return name;
  return null;
}

/** 明确不是浏览器的 UA：HTTP 库、自动化工具、其它爬虫。返回类别名。 */
export function knownToolName(ua: string): string | null {
  if (!ua) return 'empty-ua';
  if (searchBotName(ua)) return null;
  for (const [re, name] of TOOL_PATTERNS) if (re.test(ua)) return name;
  return null;
}

export function browserFamily(ua: string): BrowserFamily {
  if (!ua) return 'other';
  if (/MicroMessenger/i.test(ua)) return 'wechat';
  if (/MQQBrowser|\bQQ\/\d/i.test(ua)) return 'qq';
  if (/UCBrowser|UBrowser/i.test(ua)) return 'uc';
  if (/Edg\//i.test(ua)) return 'chromium';
  if (/Edge\//i.test(ua)) return 'edge-legacy';
  if (/MSIE |Trident\//i.test(ua)) return 'ie';
  if (/Firefox\//i.test(ua)) return 'firefox';
  if (/Chrome\//i.test(ua)) return 'chromium';
  if (/Safari\//i.test(ua) && /Version\//i.test(ua)) return 'safari';
  return 'other';
}

/** UA 里声称的操作系统。认不出来返回 unknown。 */
export function uaOs(ua: string): 'windows' | 'mac' | 'linux' | 'android' | 'iphone' | 'ipad' | 'ios' | 'unknown' {
  if (!ua) return 'unknown';
  if (/iPhone/i.test(ua)) return 'iphone';
  if (/iPad/i.test(ua)) return 'ipad';
  if (/Android/i.test(ua)) return 'android';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'mac';
  if (/Linux|X11|CrOS/i.test(ua)) return 'linux';
  return 'unknown';
}

/** JS 里 navigator.platform 的值对应的操作系统。 */
export function platformOs(platform: string | null | undefined): ReturnType<typeof uaOs> {
  if (!platform) return 'unknown';
  const p = platform.toLowerCase();
  if (/win/.test(p)) return 'windows';
  if (/mac/.test(p)) return 'mac';
  if (/iphone|ipad|ipod/.test(p)) return 'ios';
  if (/linux|cros/.test(p)) return 'linux';
  if (/android/.test(p)) return 'android';
  return 'unknown';
}

export function claimsMobile(ua: string): boolean {
  return /iPhone|iPad|iPod|Android|Mobile|HarmonyOS|Windows Phone/i.test(ua);
}

/** UA 声称的是不是桌面版 Chromium 系浏览器。这类浏览器一定会带 Client Hints 和 Sec-Fetch 头。 */
export function claimsDesktopChromium(ua: string): boolean {
  return browserFamily(ua) === 'chromium' && !claimsMobile(ua);
}

/** 给人看的 UA 简称。 */
export function uaLabel(ua: string): string {
  if (!ua) return '无 UA';
  const os = { windows: 'Windows', mac: 'macOS', linux: 'Linux', android: 'Android', iphone: 'iPhone', ipad: 'iPad', ios: 'iOS', unknown: '' }[uaOs(ua)] ?? '';
  const family = { chromium: 'Chrome 系', firefox: 'Firefox', safari: 'Safari', wechat: '微信', qq: 'QQ', uc: 'UC', 'edge-legacy': '旧版 Edge', ie: 'IE', other: '未知浏览器' }[browserFamily(ua)] ?? '未知浏览器';
  const tool = knownToolName(ua);
  return tool ? `程序：${tool}` : [os, family].filter(Boolean).join(' ') || '未知浏览器';
}
