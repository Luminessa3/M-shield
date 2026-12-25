/**
 * 浏览器端上报给服务端的两种记录。字段和服务端 @mshield/shield-core 里的 EnvReport、BehaviorReport 一一对应；
 * 这里不直接引用那个包，是因为它依赖 Node 的类型，不该进浏览器的编译。
 */
import type { Lang } from './common/i18n';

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
  /**
   * 这一块组件用哪种语言。不传就按 ①<脚本> 上的 data-lang ②setLang() ③navigator.language 的顺序定。
   * 出题之前就定下来：外壳文案和题面提示必须是同一种语言。
   */
  lang?: string;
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
  /** 换语言：之后新建的组件用它，页面上已有的组件外壳也立刻换成新语言。返回生效的语言（认不出就是当前语言）。 */
  setLang(lang: string): Lang;
  /** 页面上第一个组件用的语言；没有组件时返回按 ①②③ 规则定下来的语言。 */
  getLang(): Lang;
}

declare global {
  interface Window {
    mshield?: Partial<MShieldSdk> & { captcha?: CaptchaSdk };
    mshieldCaptcha?: CaptchaSdk;
    MSHIELD_SITEKEY?: string;
  }
}
