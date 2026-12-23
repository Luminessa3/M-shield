/**
 * 浏览器端上报给服务端的两种记录。字段和服务端 @mshield/shield-core 里的 EnvReport、BehaviorReport 一一对应；
 * 这里不直接引用那个包，是因为它依赖 Node 的类型，不该进浏览器的编译。
 */

export interface EnvReport {
  ua: string;
  platform: string;
  languages: string[];
  plugins: number;
  chrome: boolean;
  webdriver: boolean | null;
  cdp: boolean;
  screen: [number, number];
  inner: [number, number];
  dpr: number;
  touch: number;
  webglRenderer: string | null;
  uaData: { platform: string | null; mobile: boolean } | null;
  worker: boolean;
  cookieEnabled: boolean;
}

export interface BehaviorReport {
  mouse: number;
  key: number;
  touch: number;
  scroll: number;
  durationMs: number;
  visible: boolean;
  regular: boolean;
}

export interface MShieldSdk {
  version: string;
  sitekey: string;
  api: string;
  getToken(): string | null;
  ensure(): Promise<string>;
  reset(): void;
  onPass(callback: (token: string) => void): void;
}

export interface WidgetOptions {
  sitekey?: string;
  responseName?: string;
  kind?: 'auto' | 'slider' | 'click-text' | 'hold' | 'chain' | 'flash';
  /** 这次验证是为哪个动作做的（登录、下单……）。后端 siteverify 要传同一个值。也可以用 data-action 属性。 */
  action?: string;
  callback?: (token: string) => void;
  'expired-callback'?: () => void;
  'error-callback'?: (error: string) => void;
}

export interface CaptchaSdk {
  render(element: HTMLElement | string, options?: WidgetOptions): string | null;
  /** 不传参数时取页面上第一个组件的。 */
  getResponse(widget?: string | HTMLElement): string | undefined;
  /** 不传参数时重置页面上全部组件。 */
  reset(widget?: string | HTMLElement): void;
  remove(widget: string | HTMLElement): void;
}

declare global {
  interface Window {
    mshield?: Partial<MShieldSdk> & { captcha?: CaptchaSdk };
    mshieldCaptcha?: CaptchaSdk;
    MSHIELD_SITEKEY?: string;
  }
}
