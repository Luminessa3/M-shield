import type { EnvReport } from '../global';

/**
 * 采集浏览器环境。每一项都是浏览器里公开能读到的东西，只用来判断「这是不是一个真的浏览器」。
 * 不采集能认出具体个人的信息（不做 canvas、音频、字体指纹），也不跨站。
 * 任何一项读不到就填缺省值，绝不因为采集失败把宿主页面搞坏。
 */
export async function collectEnv(): Promise<EnvReport> {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const ua = nav?.userAgent ?? '';
  let uaData: EnvReport['uaData'] = null;
  try {
    const uad = (nav as Navigator & { userAgentData?: { platform?: string; mobile?: boolean } } | undefined)?.userAgentData;
    if (uad) uaData = { platform: typeof uad.platform === 'string' ? uad.platform : null, mobile: uad.mobile === true };
  } catch {
    uaData = null;
  }
  return {
    ua,
    platform: nav?.platform ?? '',
    languages: Array.isArray(nav?.languages) ? nav!.languages.filter((x) => typeof x === 'string').slice(0, 20) : [],
    plugins: typeof nav?.plugins?.length === 'number' ? nav.plugins.length : -1,
    chrome: hasChromeObject(),
    webdriver: typeof nav?.webdriver === 'boolean' ? nav.webdriver : null,
    cdp: detectDevToolsProtocol(),
    screen: [screen?.width ?? 0, screen?.height ?? 0],
    inner: [window.innerWidth || 0, window.innerHeight || 0],
    dpr: window.devicePixelRatio || 0,
    touch: nav?.maxTouchPoints ?? 0,
    webglRenderer: webglRenderer(),
    uaData,
    worker: typeof Worker !== 'undefined' && typeof Blob !== 'undefined',
    cookieEnabled: nav?.cookieEnabled !== false,
  };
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

/**
 * 自动化工具通过 DevTools 协议控制浏览器时，会在页面上留下痕迹：
 * 开了 Runtime 域之后，console 打印对象时协议会去读对象的 id 属性；chromedriver 还会在 window/document 上挂 cdc_ 开头的变量。
 * 真人开着开发者工具时也会命中第一种，所以这个信号在服务端只触发更严格的验证，不会直接拒绝。
 */
function detectDevToolsProtocol(): boolean {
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

function webglRenderer(): string | null {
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
