import { uaOs, platformOs, claimsMobile, claimsDesktopChromium, browserFamily, knownToolName } from './ua';
import { signal, type Signal } from './types';

/**
 * 客户端挑战脚本采集上来的环境信息。字段都是浏览器里能直接读到的东西。
 * 每一项单独看都能伪造，价值在于项多、而且要和服务端看到的请求头对得上。
 */
export interface EnvReport {
  ua: string;
  platform: string;
  languages: string[];
  plugins: number;
  /** window.chrome 是否存在。桌面版 Chrome、Edge 有。 */
  chrome: boolean;
  /** navigator.webdriver。读不到时为 null。 */
  webdriver: boolean | null;
  /** 是否探测到 Chrome DevTools 协议在监听（自动化工具的典型痕迹）。 */
  cdp: boolean;
  screen: [number, number];
  inner: [number, number];
  dpr: number;
  touch: number;
  webglRenderer: string | null;
  uaData: { platform: string | null; mobile: boolean } | null;
  /** 浏览器是否支持 Worker（Blob）。只是能力探测，不代表这次的工作量证明真的在 Worker 里算（那是 flow.ts 的事）。 */
  worker: boolean;
  cookieEnabled: boolean;
}

const EMPTY: Partial<EnvReport> = {};

export function normalizeEnvReport(raw: unknown): EnvReport {
  const r = (typeof raw === 'object' && raw !== null ? raw : EMPTY) as Partial<EnvReport>;
  const tuple = (v: unknown): [number, number] => (Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number') ? [Number(v[0]), Number(v[1])] : [0, 0]);
  return {
    ua: typeof r.ua === 'string' ? r.ua.slice(0, 300) : '',
    platform: typeof r.platform === 'string' ? r.platform.slice(0, 60) : '',
    languages: Array.isArray(r.languages) ? r.languages.filter((x) => typeof x === 'string').slice(0, 20) : [],
    plugins: typeof r.plugins === 'number' ? r.plugins : -1,
    chrome: r.chrome === true,
    webdriver: typeof r.webdriver === 'boolean' ? r.webdriver : null,
    cdp: r.cdp === true,
    screen: tuple(r.screen),
    inner: tuple(r.inner),
    dpr: typeof r.dpr === 'number' ? r.dpr : 0,
    touch: typeof r.touch === 'number' ? r.touch : 0,
    webglRenderer: typeof r.webglRenderer === 'string' ? r.webglRenderer.slice(0, 200) : null,
    uaData: r.uaData && typeof r.uaData === 'object' ? { platform: typeof r.uaData.platform === 'string' ? r.uaData.platform : null, mobile: r.uaData.mobile === true } : null,
    worker: r.worker === true,
    cookieEnabled: r.cookieEnabled !== false,
  };
}

/**
 * 根据环境信息打分。uaHeader 是服务端在请求头里看到的 UA，用来和浏览器上报的对一下。
 * 缺失整份报告时 allMissing 为 true，这时只给一个中等权重的信号，由调用方决定怎么办。
 */
export function evaluateEnvSignals(env: EnvReport | null, uaHeader: string): { signals: Signal[]; allMissing: boolean } {
  const out: Signal[] = [];
  if (!env) {
    out.push(signal('env.missing', 30, true, '没有收到环境信息'));
    return { signals: out, allMissing: true };
  }
  const family = browserFamily(env.ua);
  const mobile = claimsMobile(env.ua);
  const desktopChromium = claimsDesktopChromium(env.ua);

  out.push(signal('env.webdriver', 70, env.webdriver === true, env.webdriver === true ? 'navigator.webdriver 为 true' : undefined));
  out.push(signal('env.cdp', 45, env.cdp, env.cdp ? '探测到 DevTools 协议' : undefined));
  out.push(signal('env.headless_ua', 60, /HeadlessChrome/i.test(env.ua), 'HeadlessChrome'));

  const renderer = env.webglRenderer ?? '';
  const software = /swiftshader|llvmpipe|basic render|softpipe|software rasterizer|mesa offscreen/i.test(renderer);
  out.push(signal('env.software_webgl', 35, software, software ? `WebGL 渲染器：${renderer.slice(0, 80)}` : undefined));

  const mismatch = uaPlatformMismatch(env);
  out.push(signal('env.platform_mismatch', 35, Boolean(mismatch), mismatch ?? undefined));

  // 桌面版 Chrome 一定有 window.chrome。微信、QQ 等套壳浏览器不一定有，不查。
  const shell = family === 'wechat' || family === 'qq' || family === 'uc';
  out.push(signal('env.chrome_missing', 30, desktopChromium && !shell && !env.chrome, desktopChromium && !shell && !env.chrome ? 'UA 说是桌面 Chrome，但没有 window.chrome' : undefined));

  // 无头模式的典型特征：没有插件、语言列表为空。手机版 Chrome 本来就没有插件，不查。
  out.push(signal('env.no_plugins_no_languages', 40, desktopChromium && env.plugins === 0 && env.languages.length === 0, '没有插件也没有语言'));
  out.push(signal('env.no_languages', 15, !mobile && env.languages.length === 0, '语言列表为空'));

  const zeroScreen = env.screen[0] <= 0 || env.screen[1] <= 0 || env.inner[0] <= 0 || env.inner[1] <= 0;
  out.push(signal('env.zero_screen', 40, zeroScreen, zeroScreen ? '窗口尺寸为 0' : undefined));

  out.push(signal('env.mobile_without_touch', 30, mobile && env.touch === 0, mobile && env.touch === 0 ? 'UA 说是手机，但触摸点数为 0' : undefined));
  out.push(signal('env.weird_dpr', 20, env.dpr > 0 && (env.dpr < 0.5 || env.dpr > 6), `像素比为 ${env.dpr}`));

  const uaDiffers = env.ua !== uaHeader && env.ua.length > 0 && uaHeader.length > 0;
  out.push(signal('env.ua_mismatch', 45, uaDiffers, uaDiffers ? '浏览器上报的 UA 和请求头不一致' : undefined));

  return { signals: out, allMissing: false };
}

function uaPlatformMismatch(env: EnvReport): string | null {
  const fromUa = uaOs(env.ua);
  const fromPlatform = platformOs(env.platform);
  const fromUaData = env.uaData ? platformOs(env.uaData.platform) : 'unknown';
  const compatible = (a: string, b: string): boolean => {
    if (a === 'unknown' || b === 'unknown') return true;
    if (a === b) return true;
    if ((a === 'iphone' || a === 'ipad' || a === 'ios') && (b === 'iphone' || b === 'ipad' || b === 'ios')) return true;
    // 安卓设备的 platform 有时只写 Linux。
    if (a === 'android' && b === 'linux') return true;
    return false;
  };
  if (!compatible(fromUa, fromPlatform)) return `UA 说 ${fromUa}，platform 说 ${fromPlatform}`;
  if (!compatible(fromUa, fromUaData)) return `UA 说 ${fromUa}，Client Hints 说 ${fromUaData}`;
  return null;
}

/** 浏览器端的行为记录：验证期间有没有鼠标、键盘、触摸、滚动事件。 */
export interface BehaviorReport {
  mouse: number;
  key: number;
  touch: number;
  scroll: number;
  /** 验证页停留的毫秒数。 */
  durationMs: number;
  /** 页面是否处于可见状态。后台标签页里没有操作是正常的。 */
  visible: boolean;
  /** 鼠标事件的间隔是否过于均匀、位移是否完全一致。 */
  regular: boolean;
}

export function normalizeBehavior(raw: unknown): BehaviorReport {
  const r = (typeof raw === 'object' && raw !== null ? raw : EMPTY) as Partial<BehaviorReport>;
  const n = (v: unknown) => (typeof v === 'number' && v >= 0 ? Math.min(v, 1_000_000) : 0);
  return { mouse: n(r.mouse), key: n(r.key), touch: n(r.touch), scroll: n(r.scroll), durationMs: n(r.durationMs), visible: r.visible !== false, regular: r.regular === true };
}

/** 触屏设备上没有鼠标移动是正常的，这时不查「没有操作」。 */
export function evaluateBehaviorSignals(behavior: BehaviorReport | null, opts: { touchDevice: boolean; interactive: boolean }): Signal[] {
  const out: Signal[] = [];
  if (!behavior) return [signal('behavior.missing', 15, true, '没有收到行为记录')];
  out.push(signal('behavior.synthetic', 45, behavior.regular, behavior.regular ? '鼠标事件的间隔和位移过于均匀' : undefined));
  if (!opts.touchDevice) {
    const none = behavior.mouse === 0 && behavior.key === 0 && behavior.scroll === 0;
    out.push(signal('behavior.none', opts.interactive ? 0 : 25, none && behavior.visible, none ? '验证期间没有任何鼠标、键盘、滚动事件' : undefined));
  }
  return out;
}
