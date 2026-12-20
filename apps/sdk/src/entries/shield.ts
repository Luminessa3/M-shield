import type { CaptchaChallenge } from '@mshield/protocol';
import { CLEARANCE_COOKIE, RETURN_TOKEN_PARAM } from '@mshield/protocol/constants';
import { apiBaseFromScript } from '../common/api';
import { BehaviorTracker } from '../common/behavior';
import { h, injectStyles } from '../common/dom';
import { runShieldFlow, type FlowHandlers, type FlowResult } from '../common/flow';
import { renderClickText, renderSlider } from '../common/puzzle';
import type { MShieldSdk } from '../global';

/**
 * 嵌入式防护盾。放在网站自己的页面里：
 *
 *   <script src="https://<防护盾>/shield/cdn/v/<版本>/shield.js" data-sitekey="sk_…"></script>
 *
 * 做的事：
 *   1. 看页面上有没有还有效的通行令牌（Cookie 里的 __mshield_clearance）。
 *   2. 没有或快过期：在后台完成验证，把新令牌写进 Cookie。网站后端的中间件只要认这个 Cookie 就行。
 *   3. 低风险时全程无感；风险高一点时显示一个短暂的等待层；再高就要做题。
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
function mountHost(): HTMLElement {
  const existing = document.querySelector<HTMLElement>('[data-mshield-challenge]');
  if (existing) return existing;
  const overlay = h('div', { class: 'ms-overlay', role: 'dialog', 'aria-label': '安全验证' });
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

function makeHandlers(opts: Options, tracker: BehaviorTracker, title: string): FlowHandlers {
  let host: HTMLElement | null = null;
  let statusEl: HTMLElement | null = null;
  const ensureHost = (): HTMLElement => {
    if (!host) {
      host = mountHost();
      host.append(h('h2', {}, title), h('p', { class: 'ms-desc' }, '为了保护网站安全，请完成验证。'), statusEl = h('div', { class: 'ms-status', style: 'display:flex;align-items:center;gap:10px;margin:0 0 12px' }, h('span', { class: 'ms-spinner', style: 'width:18px;height:18px;border-radius:50%;border:2px solid #e5e7eb;border-top-color:#3b6cf6;animation:ms-rot .8s linear infinite' }), h('span', { class: 'ms-status-text' })));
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
    puzzle: async (challenge: CaptchaChallenge, retry) => {
      const el = ensureHost();
      const statusRow = el.querySelector('.ms-status');
      if (statusRow) statusRow.remove();
      let box = el.querySelector<HTMLElement>('.ms-puzzle');
      if (!box) {
        box = h('div', { class: 'ms-puzzle' });
        el.append(box);
      }
      box.replaceChildren();
      if (retry) box.append(h('div', { class: 'ms-hint', style: 'color:#b45309;margin:0 0 8px;text-align:left' }, challenge.kind === 'slider' ? '没有对准，再试一次。' : '顺序不对，再试一次。'));
      const inner = h('div');
      box.append(inner);
      const origin = new URL(opts.api, location.href).origin;
      if (challenge.kind === 'slider' && challenge.slider) return renderSlider(inner, challenge.slider, origin);
      if (challenge.kind === 'click-text' && challenge.clickText) return renderClickText(inner, challenge.clickText, origin);
      throw new Error('题目类型不支持。');
    },
  };
}

function showError(message: string): void {
  const host = mountHost();
  host.replaceChildren(h('h2', {}, '暂时无法进入'), h('div', { class: 'ms-msg' }, message), h('p', { class: 'ms-hint' }, '如果一直无法通过，请联系网站管理员。'));
}

// ---------- 入口 ----------

function main(): void {
  const opts = readOptions();
  if (!opts) return;
  injectStyles();
  const tracker = new BehaviorTracker();
  tracker.attach();
  const passCallbacks: Array<(token: string) => void> = [];
  let running: Promise<string> | null = null;

  const ensure = (): Promise<string> => {
    const now = currentToken(opts.cookieName);
    if (now) return Promise.resolve(now.token);
    if (running) return running;
    running = (async (): Promise<string> => {
      const existing = readCookie(opts.cookieName);
      const result: FlowResult = await runShieldFlow({ api: opts.api, sitekey: opts.sitekey, page: location.href, token: existing ?? undefined, behavior: tracker, handlers: makeHandlers(opts, tracker, '正在验证您的访问') });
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
          location.reload();
        }
        return result.token;
      }
      if (result.reason === 'blocked') showError(result.message);
      else showError(`${result.message} 请刷新页面重试。`);
      throw new Error(result.message);
    })().finally(() => {
      running = null;
    });
    return running;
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
      if (!currentToken(opts.cookieName)) void ensure().catch(() => undefined);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }
}

main();
