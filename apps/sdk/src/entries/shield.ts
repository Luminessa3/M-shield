import type { CaptchaChallenge } from '@mshield/protocol';
import { CLEARANCE_COOKIE, RETURN_TOKEN_PARAM } from '@mshield/protocol/constants';
import { askReveal, apiBaseFromScript } from '../common/api';
import { BehaviorTracker } from '../common/behavior';
import { h, injectStyles } from '../common/dom';
import { runShieldFlow, type FlowHandlers, type FlowResult } from '../common/flow';
import { currentLang, translator, type Lang, type T } from '../common/i18n';
import { renderChain, renderClickText, renderFlash, renderHold, renderSlider } from '../common/puzzle';
import { noteReload } from '../common/reload';
import type { MShieldSdk } from '../global';

/**
 * 嵌入式防护盾。放在网站自己的页面里：
 *
 *   <script src="https://<防护盾>/shield/cdn/stable/shield.js" data-sitekey="sk_…"></script>
 *
 * 做的事：
 *   1. 看页面上有没有还有效的通行令牌（Cookie 里的 __mshield_clearance）。
 *   2. 没有或快过期：在后台完成验证，把新令牌写进 Cookie。网站后端的中间件只要认这个 Cookie 就行。
 *   3. 低风险时全程无感；风险高一点时显示一个短暂的等待层；再高就要做题。
 *
 * 网站自己的验证页（脚本标签上带 data-mshield-challenge-page，页面里有 <div data-mshield-challenge> 作为容器）：
 *   由网站后端在没有有效令牌时返回。这个页面本身就是「后端不认手上的令牌」的信号（访客换了网络，或者后端那边的配置有问题），
 *   所以不管 Cookie 里有没有令牌都会重新验证，通过后自动刷新。刷新有上限（每分钟最多 4 次）；
 *   到了上限、或者 Cookie 根本存不下来，就停下来把原因告诉访客，不会无限刷新，也不会无声卡住。
 *   不带这个标记的页面（比如把容器放在普通页面里指定验证界面的位置）照旧：有令牌就不再验证。
 *
 * 单页应用可以调 window.mshield.ensure() 拿令牌放在请求头里，window.mshield.getToken() 取当前令牌。
 *
 * 这个 Cookie 是页面脚本写的（HttpOnly 的 Cookie 脚本写不了），只对当前域名有效。
 */

const VERSION = '0.1.0';

interface Options {
  sitekey: string;
  api: string;
  /** manual：不自动跑，等页面自己调 ensure()。 */
  auto: boolean;
  /**
   * 这个页面是网站后端返回的验证页（脚本标签上带 data-mshield-challenge-page）。
   * 在这种页面上，手上有令牌也会重新验证。
   */
  challengePage: boolean;
  /** 验证通过后跳转的地址。不填就不跳。 */
  return: string | null;
  cookieName: string;
}

function readOptions(): Options | null {
  const script = (document.currentScript ?? document.querySelector('script[data-sitekey][src*="/shield/"]')) as HTMLScriptElement | null;
  const sitekey = script?.getAttribute('data-sitekey') || window.MSHIELD_SITEKEY || '';
  if (!sitekey) return null;
  return {
    sitekey,
    api: script?.getAttribute('data-api') || apiBaseFromScript('/shield/api/v1'),
    auto: (script?.getAttribute('data-auto') ?? 'true').toLowerCase() !== 'false' && script?.getAttribute('data-mode') !== 'manual',
    challengePage: script?.hasAttribute('data-mshield-challenge-page') ?? false,
    return: script?.getAttribute('data-return') ?? null,
    cookieName: script?.getAttribute('data-cookie') || CLEARANCE_COOKIE,
  };
}

function readCookie(name: string): string | null {
  try {
    for (const part of document.cookie.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === name) return v.join('=');
    }
  } catch {
    // 没有读 Cookie 的权限就当没有。
  }
  return null;
}

function claimsOf(token: string): { exp: number; iat: number } | null {
  try {
    const payload = token.split('.')[1] ?? '';
    const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: number; iat?: number };
    return typeof json.exp === 'number' ? { exp: json.exp, iat: json.iat ?? json.exp } : null;
  } catch {
    return null;
  }
}

/** 还有 60 秒以上有效期才算有效。 */
function currentToken(cookieName: string): { token: string; claims: { exp: number; iat: number } } | null {
  const token = readCookie(cookieName);
  if (!token) return null;
  const claims = claimsOf(token);
  if (!claims || claims.exp - Date.now() / 1000 < 60) return null;
  return { token, claims };
}

function writeCookie(name: string, token: string, expiresAt: number): void {
  const maxAge = Math.max(60, Math.floor(expiresAt - Date.now() / 1000));
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  // HttpOnly 的 Cookie 页面脚本写不了。这里的令牌只用来让网站后端认出「这个访客已经验证过」。
  document.cookie = `${name}=${token}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}`;
}

function removeCookie(name: string): void {
  document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax`;
}

// ---------- 界面 ----------

/** 页面自己留的容器：<div data-mshield-challenge></div>。有它就把界面画在里面（网站自己的验证页）；没有就画一个浮层。 */
function mountHost(t: T): HTMLElement {
  const existing = document.querySelector<HTMLElement>('[data-mshield-challenge]');
  if (existing) return existing;
  const overlay = h('div', { class: 'ms-overlay', role: 'dialog', 'aria-label': t('overlayAria') });
  const card = h('div', { class: 'ms-overlay-card' });
  overlay.append(card);
  (document.body ?? document.documentElement).append(overlay);
  overlay.dataset.mshieldOverlay = '1';
  return card;
}

function dismissHost(host: HTMLElement): void {
  const overlay = host.closest<HTMLElement>('.ms-overlay');
  if (overlay?.dataset.mshieldOverlay) overlay.remove();
  else host.replaceChildren();
}

function makeHandlers(opts: Options, tracker: BehaviorTracker, title: string, lang: Lang): FlowHandlers {
  const t = translator(lang);
  let host: HTMLElement | null = null;
  let statusEl: HTMLElement | null = null;
  const ensureHost = (): HTMLElement => {
    if (!host) {
      host = mountHost(t);
      host.append(h('h2', {}, title), h('p', { class: 'ms-desc' }, t('shieldDesc')), statusEl = h('div', { class: 'ms-status', style: 'display:flex;align-items:center;gap:10px;margin:0 0 12px' }, h('span', { class: 'ms-spinner', style: 'width:18px;height:18px;border-radius:50%;border:2px solid #e5e7eb;border-top-color:#3b6cf6;animation:ms-rot .8s linear infinite' }), h('span', { class: 'ms-status-text' })));
    }
    return host;
  };
  return {
    status: (text) => {
      const el = ensureHost();
      el.querySelector('.ms-status-text')!.textContent = text;
      const old = el.querySelector('.ms-puzzle');
      if (old) old.remove();
    },
    puzzle: async (challenge: CaptchaChallenge, retry, latencyMs) => {
      const el = ensureHost();
      const statusRow = el.querySelector('.ms-status');
      if (statusRow) statusRow.remove();
      let box = el.querySelector<HTMLElement>('.ms-puzzle');
      if (!box) {
        box = h('div', { class: 'ms-puzzle' });
        el.append(box);
      }
      box.replaceChildren();
      // 蓄力题自己画「第几轮」的提示；滑块、点字没过时给一句「再试一次」。
      if (retry && challenge.kind !== 'hold') box.append(h('div', { class: 'ms-hint', style: 'color:#b45309;margin:0 0 8px;text-align:left' }, challenge.kind === 'slider' ? t('retrySliderTip') : t('retryClickTip')));
      const inner = h('div');
      box.append(inner);
      const origin = new URL(opts.api, location.href).origin;
      if (challenge.kind === 'slider' && challenge.slider) return renderSlider(inner, challenge.slider, origin, { lang });
      if (challenge.kind === 'click-text' && challenge.clickText) return renderClickText(inner, challenge.clickText, origin, { lang });
      if (challenge.kind === 'chain' && challenge.chain) return renderChain(inner, challenge.chain, origin, { lang });
      if (challenge.kind === 'flash' && challenge.flash) return renderFlash(inner, challenge.flash, origin, { lang, reveal: (seq) => askReveal({ api: opts.api, sitekey: opts.sitekey, challengeId: challenge.challengeId, seq, behavior: tracker.report() }) });
      if (challenge.kind === 'hold' && challenge.hold) return renderHold(inner, challenge.hold, { latencyMs, lang });
      throw new Error(t('kindUnsupportedShort'));
    },
  };
}

function showError(message: string, t: T): void {
  const host = mountHost(t);
  host.replaceChildren(h('h2', {}, t('cannotEnter')), h('div', { class: 'ms-msg' }, message), h('p', { class: 'ms-hint' }, t('contactAdmin')));
}

/**
 * 在网站自己的验证页上验证通过了，要刷新页面让网站后端看到 Cookie。刷新之前先确认两件事，
 * 任何一件不满足就停下来把原因告诉访客，而不是接着刷：
 *   1. 刚写进 Cookie 的令牌能读回来。读不回来说明浏览器不允许本站使用 Cookie，刷新只会把验证再来一遍。
 *   2. 这一分钟内因为验证通过而自动刷新的次数还没到上限。到了上限说明刷新之后又被要求验证
 *      （多半是网站后端不认这个令牌：密钥或站点标识配错了），再刷就是死循环。
 */
function leaveChallengePage(cookieName: string, token: string, t: T): void {
  if (readCookie(cookieName) !== token) showError(t('cookieNotSaved'), t);
  else if (noteReload()) location.reload();
  else showError(t('tooManyReloads'), t);
}

// ---------- 入口 ----------

function main(): void {
  const opts = readOptions();
  if (!opts) return;
  injectStyles();
  const lang = currentLang();
  const t = translator(lang);
  const tracker = new BehaviorTracker();
  tracker.attach();
  const passCallbacks: Array<(token: string) => void> = [];
  let running: Promise<string> | null = null;

  const verify = (): Promise<string> => {
    if (running) return running;
    running = (async (): Promise<string> => {
      const existing = readCookie(opts.cookieName);
      const result: FlowResult = await runShieldFlow({ api: opts.api, sitekey: opts.sitekey, page: location.href, token: existing ?? undefined, behavior: tracker, lang, handlers: makeHandlers(opts, tracker, t('verifyingTitle'), lang) });
      if (result.ok) {
        writeCookie(opts.cookieName, result.token, result.expiresAt);
        for (const cb of passCallbacks) {
          try {
            cb(result.token);
          } catch {
            // 回调出错不影响验证。
          }
        }
        const host = document.querySelector<HTMLElement>('.ms-overlay[data-mshield-overlay] .ms-overlay-card');
        if (host) dismissHost(host);
        if (opts.return) {
          const target = new URL(opts.return, location.href);
          target.searchParams.set(RETURN_TOKEN_PARAM, result.token);
          location.replace(target.toString());
        } else if (document.querySelector('[data-mshield-challenge]')) {
          // 网站自己的验证页：验证完了要重新加载，让网站后端看到 Cookie。
          leaveChallengePage(opts.cookieName, result.token, t);
        }
        return result.token;
      }
      if (result.reason === 'blocked') showError(result.message, t);
      else showError(`${result.message} ${t('retryRefresh')}`, t);
      throw new Error(result.message);
    })().finally(() => {
      running = null;
    });
    return running;
  };

  /**
   * 拿一个通行令牌，必要时先验证。
   *
   * 在网站自己的验证页上（脚本标签带 data-mshield-challenge-page），这个页面本身就是「后端不认手上的令牌」的信号：
   * 访客换了网络（后端核对网段时不认），或者后端那边的配置有问题。这时哪怕 Cookie 里有时间上还没过期的令牌，
   * 也一律重新验证拿一个新的，否则页面会无声地停在这里。
   * 只认这个显式标记、不认「页面上有没有验证容器」：容器也可以放在普通页面里指定验证界面的位置，
   * 那种页面上有令牌就不该再验证，否则每次打开都会重新验证、刷新。
   */
  const ensure = (): Promise<string> => {
    if (!opts.challengePage) {
      const now = currentToken(opts.cookieName);
      if (now) return Promise.resolve(now.token);
    }
    return verify();
  };

  const sdk: MShieldSdk = {
    version: VERSION,
    sitekey: opts.sitekey,
    api: opts.api,
    getToken: () => currentToken(opts.cookieName)?.token ?? null,
    ensure,
    reset: () => removeCookie(opts.cookieName),
    onPass: (cb) => passCallbacks.push(cb),
  };
  window.mshield = Object.assign(window.mshield ?? {}, sdk) as MShieldSdk;
  if (opts.auto) {
    const start = (): void => {
      void ensure().catch(() => undefined);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }
}

main();
