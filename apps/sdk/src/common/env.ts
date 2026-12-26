import type { EnvReport } from '../global';

/**
 * 采集浏览器环境。每一项都是浏览器里公开能读到的东西，只用来判断「这是不是一个真的浏览器」。
 * 不采集能认出具体个人的信息（不做 canvas、音频、字体指纹），也不跨站。
 *
 * 这里的承诺是「任何一项读不到都填缺省值，绝不因为采集失败把宿主页面搞坏」：所有可能抛错的读取
 * 都过 safe()，而不是靠「浏览器里一般不会缺」。防指纹插件、企业策略、奇怪的 WebView 都会让
 * navigator.plugins 之类的 getter 直接抛异常，而这段代码跑在别人的页面上，抛一次就是白屏。
 */
export async function collectEnv(): Promise<EnvReport> {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const safe = <T>(read: () => T, fallback: T): T => {
    try {
      return read();
    } catch {
      return fallback;
    }
  };
  return {
    ua: safe(() => nav?.userAgent ?? '', ''),
    platform: safe(() => nav?.platform ?? '', ''),
    languages: safe(() => (Array.isArray(nav?.languages) ? nav!.languages.filter((x) => typeof x === 'string').slice(0, 20) : []), []),
    plugins: safe(() => (typeof nav?.plugins?.length === 'number' ? nav.plugins.length : -1), -1),
    chrome: hasChromeObject(),
    webdriver: safe(() => (typeof nav?.webdriver === 'boolean' ? nav.webdriver : null), null),
    cdp: detectDevToolsProtocol(),
    screen: safe(() => [window.screen.width || 0, window.screen.height || 0] as [number, number], [0, 0]),
    inner: safe(() => [window.innerWidth || 0, window.innerHeight || 0] as [number, number], [0, 0]),
    dpr: safe(() => window.devicePixelRatio || 0, 0),
    touch: safe(() => nav?.maxTouchPoints ?? 0, 0),
    webglRenderer: webglRenderer(),
    uaData: safe(() => readUaData(), null),
    // 浏览器是否支持 Worker（Blob）。注意这是「支持不支持」，不是「这次的工作量证明有没有在 Worker 里算」——
    // 后者由 flow.ts 自己知道，不走这份报告。目前服务端只归一化、不参与打分，留着是为了以后做兼容性判断。
    worker: safe(() => typeof Worker !== 'undefined' && typeof Blob !== 'undefined', false),
    cookieEnabled: safe(() => nav?.cookieEnabled !== false, true),
  };
}

function readUaData(): { platform: string | null; mobile: boolean } | null {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string; mobile?: boolean } };
  const uad = nav.userAgentData;
  if (!uad) return null;
  return { platform: typeof uad.platform === 'string' ? uad.platform : null, mobile: uad.mobile === true };
}

/**
 * 桌面版 Chrome、Edge 一定有 window.chrome 这个对象；无头模式没有。
 * 只看对象在不在，不看 chrome.runtime：2026-12-20 实测，有界面的 Edge 里 chrome.runtime 也是 undefined，
 * 拿它判断会把所有 Edge 用户都误判成可疑。
 */
function hasChromeObject(): boolean {
  try {
    const w = window as unknown as { chrome?: unknown };
    return typeof w.chrome === 'object' && w.chrome !== null;
  } catch {
    return false;
  }
}

/** 同一个页面里这份判断不会变：缓存住，省掉每次取题都往控制台打一个对象的开销。 */
let cdpCache: boolean | undefined;

/**
 * 自动化工具通过 DevTools 协议控制浏览器时，会在页面上留下痕迹：
 * 开了 Runtime 域之后，console 打印对象时协议会去读对象的 id 属性；chromedriver 还会在 window/document 上挂 cdc_ 开头的变量。
 * 真人开着开发者工具时也会命中第一种，所以这个信号在服务端只触发更严格的验证，不会直接拒绝（权重 45）。
 *
 * 已知的误报来源：某些前端日志/错误上报库会把 console 参数序列化一遍，从而触发下面那个 getter。
 * 这类误报和「真人开着 devtools」是同一类，服务端不会据此直接拒绝；要彻底消掉只能去掉这个探针，
 * 但那样就少一个能认出 chromedriver 的信号，所以保留，只做一次性缓存。
 */
function detectDevToolsProtocol(): boolean {
  if (cdpCache !== undefined) return cdpCache;
  cdpCache = probeDevToolsProtocol();
  return cdpCache;
}

function probeDevToolsProtocol(): boolean {
  try {
    const w = window as unknown as Record<string, unknown>;
    const d = document as unknown as Record<string, unknown>;
    for (const key of Object.keys(w)) if (key.startsWith('cdc_')) return true;
    for (const key of Object.keys(d)) if (key.startsWith('cdc_')) return true;
    if (typeof console === 'undefined' || typeof console.debug !== 'function') return false;
    let touched = false;
    const probe: Record<string, unknown> = {};
    Object.defineProperty(probe, 'id', {
      get(): string {
        touched = true;
        return 'mshield';
      },
      enumerable: true,
    });
    console.debug(probe);
    return touched;
  } catch {
    return false;
  }
}

/** 同一个页面里 GPU 渲染器字符串不会变：缓存住，省掉每次取题都新建一个 WebGL 上下文（低端机上要几毫秒）。 */
let webglCache: string | null | undefined;

function webglRenderer(): string | null {
  if (webglCache !== undefined) return webglCache;
  webglCache = readWebglRenderer();
  return webglCache;
}

function readWebglRenderer(): string | null {
  try {
    const canvas = document.createElement('canvas');
    const gl = (canvas.getContext('webgl') ?? canvas.getContext('experimental-webgl')) as WebGLRenderingContext | null;
    if (!gl) return null;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = ext ? (gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) as string) : (gl.getParameter(gl.RENDERER) as string);
    // 顺手释放上下文，别占着显卡资源。
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return typeof renderer === 'string' ? renderer.slice(0, 200) : null;
  } catch {
    return null;
  }
}
