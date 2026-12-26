import type { CaptchaChallenge, CaptchaKind, CaptchaVerifyResult } from '@mshield/protocol';
import { ApiError, apiBaseFromScript, apiPost, askReveal } from '../common/api';
import { BehaviorTracker } from '../common/behavior';
import { BRAND, h, injectStyles, scriptTag, svgIcon } from '../common/dom';
import { collectEnv } from '../common/env';
import { currentLang, onLangChange, setLang, translator, type Lang, type T } from '../common/i18n';
import { isPuzzleCancelled, renderChain, renderClickText, renderFlash, renderHold, renderSlider, type PuzzleAnswer } from '../common/puzzle';

/**
 * 人机验证组件。接入方式和同类产品一样：
 *
 *   <div class="mshield-captcha" data-sitekey="sk_…"></div>
 *   <script src="https://<防护盾>/shield/cdn/stable/captcha.js" async defer></script>
 *
 * 验证通过后令牌自动写进一个隐藏的表单字段（名字默认是 mshield-captcha-response），
 * 网站后端收到表单后拿它调 siteverify，或者用站点密钥离线校验。
 *
 * 也可以用脚本渲染：window.mshield.captcha.render(element, { sitekey, callback })，getResponse(id)、reset(id)。
 */
import type { CaptchaSdk, WidgetOptions } from '../global';

type WidgetState = 'idle' | 'running' | 'done' | 'error' | 'blocked';

interface Widget {
  id: string;
  root: HTMLElement;
  box: HTMLElement;
  text: HTMLElement;
  sub: HTMLElement;
  pop: HTMLElement;
  input: HTMLInputElement;
  options: Required<Pick<WidgetOptions, 'responseName' | 'kind'>> & WidgetOptions & { sitekey: string };
  tracker: BehaviorTracker;
  token: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** 每点一次「验证」加一。还在跑的旧流程发现编号变了，就悄悄收手（比如点了「换一题」或者 reset）。 */
  run: number;
  /** 被限流时的倒计时。 */
  countdown: ReturnType<typeof setInterval> | null;
  /**
   * 这个组件用的语言。在出题之前就定下来并存住：外壳文案（「点击进行人机验证」）和题面提示
   * 必须同一种语言，不能在取题往返期间被 navigator.language 或页面上后来的 setLang 改掉。
   */
  lang: Lang;
  /** lang 对应的取词函数。 */
  strings: T;
  /** 当前画的是哪个状态（setLang 换语言时要按原状态重画外壳）。 */
  state: WidgetState;
  /** 外壳里那两处文字类的节点（品牌块、整行的读屏说明），换语言时一起换。 */
  brand: HTMLElement;
  row: HTMLElement;
}

const widgets = new Map<string, Widget>();
let seq = 0;
const nextId = (): string => `ms_captcha_${++seq}`;

/**
 * 语言从 common/i18n 统一解析（data-lang → setLang → navigator.language）。
 * 这个组件只在出题之前定一次语言并存进 widget，之后不再跟着 navigator 变。
 */

function findSitekey(el: HTMLElement): string {
  const own = el.getAttribute('data-sitekey');
  if (own) return own;
  const script = document.querySelector<HTMLScriptElement>('script[src*="/shield/cdn/"][data-sitekey]');
  return script?.getAttribute('data-sitekey') ?? window.MSHIELD_SITEKEY ?? '';
}

const api = apiBaseFromScript('/shield/api/v1');

/**
 * 右下角品牌块里的链接指向哪里。默认是脚本自己所在的网站——脚本从 <root>/shield/cdn/… 加载，就取它的 origin，
 * 和 apiBaseFromScript 一个思路：不写死域名，换部署地址不用改代码。
 * 页面上可以用 <script src="…/captcha.js" data-home="https://example.com"> 覆盖（白标、给别的品牌做落地页时用）。
 */
function resolveHome(): string {
  const tag = scriptTag();
  if (tag) {
    const override = tag.getAttribute('data-home')?.trim();
    if (override) {
      try {
        const url = new URL(override, location.href);
        // 这个地址要写进链接的 href，只认 http(s)：javascript: 之类的一律不接。
        if (url.protocol === 'http:' || url.protocol === 'https:') return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
      } catch {
        // 写错的 data-home 当没写，退回脚本自己的 origin。
      }
    }
    try {
      if (tag.src) return new URL(tag.src).origin;
    } catch {
      // 地址解析不了，接着退回当前页面的 origin。
    }
  }
  return location.origin;
}

const HOME = resolveHome();

/**
 * 品牌标志：盾牌 + 字母 M。M 用两笔折线画，笔画粗、轮廓简单，24×24 下仍能读出来。
 * 形状和控制台自己的 logo（apps/console/public/logo.svg、components/BrandMark.tsx）是同一份路径：
 * 访客在别人网站上看到的标志，和控制台顶栏、登录卡上的必须是同一个，否则「这俩是不是一家」要解释。
 * 全部写死在常量里（没有任何插值），拼进 DOM 不引入 XSS 面，也不发额外的图片请求。
 */
const MARK_SVG = `
<svg class="ms-captcha-mark" width="24" height="24" viewBox="0 0 32 32" aria-hidden="true" focusable="false" xmlns="http://www.w3.org/2000/svg">
  <path d="M16 2.2 27.4 6.7v9.6c0 7.4-4.8 12.9-11.4 14.3C9.4 29.2 4.6 23.7 4.6 16.3V6.7Z" fill="${BRAND}"/>
  <path d="M10.1 21.8V11.5l5.9 5.7 5.9-5.7v10.3" fill="none" stroke="#fff" stroke-width="3.1" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

/**
 * 右下角的品牌块：左边 24×24 的盾牌标志，右边两行——「M-Shield」和下面一行小字「隐私 · 帮助」。
 * 标志和「M-Shield」都指向官网首页（新标签页打开）；「隐私」「帮助」也是真链接，指向官网下的两个页面。
 * 整块是一条链接，读屏念的说明（aria-label）也随语言变。
 */
function buildBrand(t: T): HTMLElement {
  const link = (href: string, attrs: Record<string, string> = {}, ...children: Array<Node | string>): HTMLElement =>
    h('a', { href, target: '_blank', rel: 'noopener noreferrer', ...attrs }, ...children);
  const brand = link(HOME, { class: 'ms-captcha-brand', 'aria-label': t('brandAria') }, svgIcon(MARK_SVG), h('b', {}, 'M-Shield'));
  return h('div', { class: 'ms-captcha-logo' }, brand, h('div', { class: 'ms-captcha-links' }, link(`${HOME}/privacy`, {}, t('privacy')), ' · ', link(`${HOME}/help`, {}, t('help'))));
}

function render(widget: Widget, state: WidgetState, message?: string): void {
  const { box, text, sub, root, strings: t } = widget;
  widget.state = state;
  root.classList.toggle('is-running', state === 'running');
  root.classList.toggle('is-done', state === 'done');
  root.classList.toggle('is-blocked', state === 'blocked');
  box.replaceChildren();
  if (state === 'done') box.append(h('span', { class: 'ms-check' }));
  else if (state === 'running') box.append(h('span', { class: 'ms-spin' }));
  else if (state === 'blocked') box.append(h('span', { class: 'ms-cross' }));
  text.textContent = state === 'idle' ? t('idle') : state === 'running' ? t('running') : state === 'done' ? t('done') : state === 'blocked' ? t('blocked') : t('incomplete');
  sub.textContent = state === 'error' || state === 'blocked' ? message ?? t('subRetry') : state === 'done' ? '' : t('subIdle');
}

function stopCountdown(widget: Widget): void {
  if (widget.countdown) clearInterval(widget.countdown);
  widget.countdown = null;
}

/** 把剩余秒数说成一句话。 */
function waitText(seconds: number, t: T): string {
  if (seconds < 60) return t('waitSec', { n: seconds });
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? t('waitMin', { n: minutes }) : t('waitMinSec', { m: minutes, s: String(rest).padStart(2, '0') });
}

/**
 * 连错到上限，服务端把这个访客拦了一段时间。显示「验证失败」和倒计时，时间到了再允许重试。
 * 服务端没说要等多久时，按一分钟算。
 */
function blockWidget(widget: Widget, retryAfterSec?: number): void {
  stopCountdown(widget);
  widget.pop.style.display = 'none';
  widget.pop.replaceChildren();
  const until = Date.now() + Math.max(1, retryAfterSec && retryAfterSec > 0 ? retryAfterSec : 60) * 1000;
  const tick = (): void => {
    const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    if (left === 0) {
      stopCountdown(widget);
      render(widget, 'error', widget.strings('retryNow'));
      return;
    }
    render(widget, 'blocked', waitText(left, widget.strings));
  };
  tick();
  widget.countdown = setInterval(tick, 1000);
  widget.options['error-callback']?.('blocked');
}

function build(el: HTMLElement, options: WidgetOptions & { sitekey: string }): Widget {
  const id = nextId();
  // 语言在画外壳之前就定下来：这个组件的 lang、strings 之后不再变（除非页面上显式调了 setLang）。
  const lang = currentLang(options.lang ?? el.getAttribute('data-lang'));
  const t = translator(lang);
  const box = h('div', { class: 'ms-captcha-box' });
  const text = h('div', { class: 'ms-captcha-text' }, t('idle'));
  const sub = h('div', { class: 'ms-captcha-sub' }, t('subIdle'));
  const logo = buildBrand(t);
  const row = h('div', { class: 'ms-captcha-row', role: 'button', tabindex: '0', 'aria-label': t('idle') }, box, h('div', { class: '', style: 'flex:1' }, text, sub), logo);
  const pop = h('div', { class: 'ms-pop', style: 'display:none' });
  const input = h('input', { type: 'hidden', name: options.responseName ?? 'mshield-captcha-response' });
  const root = h('div', { class: 'ms-captcha', 'data-mshield-widget': id }, row, pop);
  root.style.width = el.style.width || '';
  el.replaceChildren(root);
  if (el.tagName === 'FORM' || el.closest('form')) el.closest('form')!.append(input);
  else root.append(input);
  const widget: Widget = {
    id,
    root,
    box,
    text,
    sub,
    pop,
    input,
    options: { ...options, responseName: options.responseName ?? 'mshield-captcha-response', kind: options.kind ?? 'auto' },
    tracker: new BehaviorTracker(),
    token: null,
    timer: null,
    run: 0,
    countdown: null,
    lang,
    strings: t,
    state: 'idle',
    brand: logo,
    row,
  };
  widget.tracker.attach();
  const run = (): void => void verify(widget);
  row.addEventListener('click', run);
  // 品牌块的链接就在这一行里面：点它（或者用键盘在链接上回车）不该顺带触发验证，所以把冒泡拦在这一层。
  logo.addEventListener('click', (e) => e.stopPropagation());
  logo.addEventListener('keydown', (e) => e.stopPropagation());
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      run();
    }
  });
  widgets.set(id, widget);
  return widget;
}

/** 站点切到「关闭」时，服务端不出题，直接回一张 silent 凭证；其余情况都是一道题。 */
type FetchedChallenge = CaptchaChallenge & { pass?: { token: string; expiresAt: number } };

async function fetchChallenge(widget: Widget, kind?: CaptchaKind): Promise<FetchedChallenge> {
  const env = await collectEnv();
  return apiPost<FetchedChallenge>(`${api}/captcha/challenge`, { sitekey: widget.options.sitekey, kind: kind ?? widget.options.kind, action: widget.options.action, env });
}

/**
 * 访客开了「减少动态效果」（前庭功能敏感的人会开）：蓄力题的指针一直在动，不适合他们。
 * 这里直接向服务端要一道点字题，而不是让他们硬着头皮做。只换一次，换不到就照原样做。
 */
function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
}

async function submit(widget: Widget, challenge: CaptchaChallenge, answer: PuzzleAnswer): Promise<CaptchaVerifyResult> {
  const env = await collectEnv();
  return apiPost<CaptchaVerifyResult>(`${api}/captcha/verify`, {
    sitekey: widget.options.sitekey,
    challengeId: challenge.challengeId,
    answer: answer.answer,
    ...(answer.trail && answer.trail.length > 1 ? { trail: answer.trail } : {}),
    // 点字题的点击记录、题目画好的时刻：服务端用它看点击的节奏和移动像不像人。没有记录按不像人处理，所以只要有一点击就带上。
    ...(answer.clicks && answer.clicks.length > 0 ? { clicks: answer.clicks, readyAt: answer.readyAt } : {}),
    touch: answer.keyboard === true || answer.touch === true,
    keyboard: answer.keyboard === true ? true : undefined,
    // 蓄力题：这一次是按下还是松开，以及客户端对时估计（服务端只用来做一致性核对）。
    ...(answer.hold ? { hold: answer.hold } : {}),
    // 接力题：这一步是第几步（服务端要求它和下发的序号一致）。
    ...(answer.step !== undefined ? { step: answer.step } : {}),
    env,
    behavior: widget.tracker.report(),
  });
}

/**
 * 验证流程：取题 → 出示 → 交卷。没通过时服务端会带着下一道题回来，直接接着做；
 * 点「换一题」是中止当前这道题、重新取一道，不计入失败次数。
 * 连错到上限会被服务端拦一段时间，显示倒计时。
 */
async function verify(widget: Widget): Promise<void> {
  if (widget.root.classList.contains('is-running') || widget.token || widget.countdown) return;
  const t = widget.strings;
  const run = ++widget.run;
  // 编号变了说明有人点了「换一题」或 reset，这一轮作废。
  const stale = (): boolean => run !== widget.run;
  render(widget, 'running');
  widget.pop.style.display = 'none';
  try {
    let next: FetchedChallenge | null = null;
    /** 取题往返的一半，给蓄力题估计服务端时间用。 */
    let latency = 0;
    let downgraded = false;
    for (let wrong = 0; wrong < 5 && !stale(); ) {
      // ---- 取题（或者用服务端上一轮给的那道） ----
      if (!next) {
        widget.pop.replaceChildren();
        widget.pop.style.display = 'none';
        render(widget, 'running');
        const askedAt = performance.now();
        next = await fetchChallenge(widget);
        latency = Math.round((performance.now() - askedAt) / 2);
        if (stale()) return;
        // 站点处于「关闭」：服务端直接给了凭证，不用出题。组件显示「验证成功」，表单照常提交。
        if (next.pass) {
          accept(widget, next.pass.token, next.pass.expiresAt);
          return;
        }
        // 访客开了「减少动态效果」：蓄力题的指针一直在动，换一道点字题。只换这一次，换不到就照原样做。
        if (next.kind === 'hold' && !downgraded && prefersReducedMotion()) {
          downgraded = true;
          const askedAgainAt = performance.now();
          const calm = await fetchChallenge(widget, 'click-text');
          latency = Math.round((performance.now() - askedAgainAt) / 2);
          if (stale()) return;
          next = calm;
        }
      }
      const challenge: CaptchaChallenge = next;
      next = null;

      // ---- 出示 ----
      const origin = new URL(api, location.href).origin;
      const inner = h('div');
      widget.pop.replaceChildren(inner);
      widget.pop.style.display = 'block';
      const abort = new AbortController();
      const refresh = h('button', { type: 'button' }, t('refresh'));
      // 「换一题」= 中止当前这道题（题目还在加载图片时也可以），然后回到循环开头重新取题。不计入失败次数。
      refresh.onclick = (): void => abort.abort();
      // 点字题的标题和「换一题」在这一行；题目自己不再画标题（headless），「撤销」在题面下方。
      const title =
        challenge.kind === 'slider'
          ? t('titleSlider')
          : challenge.kind === 'hold'
            ? t('titleHold')
            : challenge.kind === 'chain'
              ? t('titleChain')
              : challenge.kind === 'flash'
                ? t('titleFlash')
                : t('titleClickText');
      const head = h('div', { class: 'ms-pop-head' }, h('b', {}, title), refresh);
      const box = h('div');
      inner.append(head, box);
      // 题目内部的所有文案也走同一份语言包：lang 传下去，题面和外壳不会各说一种语言。
      const puzzleOptions = { signal: abort.signal, latencyMs: latency, lang: widget.lang };
      const renderPuzzle: Promise<PuzzleAnswer> =
        challenge.kind === 'slider' && challenge.slider
          ? renderSlider(box, challenge.slider, origin, puzzleOptions)
          : challenge.kind === 'click-text' && challenge.clickText
            ? renderClickText(box, challenge.clickText, origin, { ...puzzleOptions, headless: true })
            : challenge.kind === 'chain' && challenge.chain
              ? renderChain(box, challenge.chain, origin, { ...puzzleOptions, headless: true })
              : challenge.kind === 'flash' && challenge.flash
                ? renderFlash(box, challenge.flash, origin, {
                    ...puzzleOptions,
                    headless: true,
                    // 「再看一次」记在服务端：这里发一个单独的请求，不是交卷。
                    reveal: (seq) => askReveal({ api, sitekey: widget.options.sitekey, challengeId: challenge.challengeId, seq, behavior: widget.tracker.report() }),
                  })
                : challenge.kind === 'hold' && challenge.hold
                  ? renderHold(box, challenge.hold, puzzleOptions)
                  : Promise.reject(new Error(t('kindUnsupportedShort')));
      let answer: PuzzleAnswer;
      try {
        answer = await renderPuzzle;
      } catch (err) {
        if (isPuzzleCancelled(err)) continue;
        throw err;
      }
      if (stale()) return;

      // ---- 交卷 ----
      widget.pop.classList.add('is-busy');
      const result = await submit(widget, challenge, answer);
      widget.pop.classList.remove('is-busy');
      if (stale()) return;
      if (result.success && result.token) {
        accept(widget, result.token, result.expiresAt);
        return;
      }
      if (result.next) {
        // 多步题还没做完（蓄力题的下一阶段或下一轮）：接着出示，不算失败、也不抖。
        next = result.next;
        continue;
      }
      if (result.retry) {
        wrong += 1;
        widget.pop.classList.remove('ms-shake');
        void widget.pop.offsetWidth;
        widget.pop.classList.add('ms-shake');
        next = result.retry;
        continue;
      }
      wrong += 1;
      if (result.error === 'blocked') {
        blockWidget(widget, result.retryAfterSec);
        return;
      }
      render(widget, 'error', result.error === 'rate-limited' ? t('tooFast') : t('notPassed'));
      widget.options['error-callback']?.(result.error ?? 'invalid');
      return;
    }
    if (stale()) return;
    render(widget, 'error', t('tooMany'));
  } catch (err) {
    if (stale()) return;
    // 取题或交卷时被拦。限时拦截（连错到上限等，服务端说了还要等多久）：显示倒计时。
    if (err instanceof ApiError && err.code === 'blocked' && err.retryAfterSec !== undefined && err.retryAfterSec > 0) {
      blockWidget(widget, err.retryAfterSec);
      return;
    }
    const t = widget.strings;
    const message =
      err instanceof ApiError && err.code === 'blocked'        ? t('notPassed') // 被拒但不是限时的（比如环境里有自动化工具的痕迹）：不显示倒计时，按没通过处理。
        : err instanceof ApiError && err.code === 'rate-limited'
          ? t('tooFast')
          : err instanceof ApiError && err.code === 'site-disabled'
            ? t('sitePaused') // 站点被平台暂停（不是站长自己关的「关闭」模式）：说清楚找谁，别让人一直点重试。
            : err instanceof Error && err.message.includes('HTTP')
              ? t('errNetwork')
              : t('errGeneric');
    render(widget, 'error', message);
    widget.options['error-callback']?.(err instanceof Error ? err.message : 'error');
  }
}

function accept(widget: Widget, token: string, expiresAt?: number): void {
  widget.token = token;
  widget.input.value = token;
  widget.pop.style.display = 'none';
  render(widget, 'done');
  // 表单凭证 5 分钟有效。到期前把它清掉，免得表单带着过期的凭证提交。
  const ttl = expiresAt ? Math.max(5, expiresAt - Date.now() / 1000) : 240;
  if (widget.timer) clearTimeout(widget.timer);
  widget.timer = setTimeout(() => {
    reset(widget);
    widget.options['expired-callback']?.();
  }, ttl * 1000);
  widget.options.callback?.(token);
}

function reset(widget: Widget): void {
  if (widget.timer) clearTimeout(widget.timer);
  widget.timer = null;
  widget.token = null;
  // 让还在跑的那一轮流程作废。
  widget.run += 1;
  stopCountdown(widget);
  widget.input.value = '';
  widget.pop.style.display = 'none';
  widget.pop.replaceChildren();
  render(widget, 'idle');
}

function resolve(widget: string | HTMLElement): Widget | undefined {
  if (typeof widget === 'string') return widgets.get(widget);
  const root = widget.matches('.ms-captcha') ? widget : widget.querySelector<HTMLElement>('.ms-captcha');
  const id = root?.getAttribute('data-mshield-widget');
  return id ? widgets.get(id) : undefined;
}

const sdk: CaptchaSdk = {
  render(element, options = {}) {
    const el = typeof element === 'string' ? document.querySelector<HTMLElement>(element) : element;
    if (!el) return null;
    const existing = el.querySelector('.ms-captcha')?.getAttribute('data-mshield-widget');
    if (existing) return existing;
    const sitekey = options.sitekey ?? findSitekey(el);
    if (!sitekey) {
      if (options['error-callback']) options['error-callback']('missing-sitekey');
      return null;
    }
    injectStyles();
    return build(el, { ...options, sitekey }).id;
  },
  getResponse(widget) {
    const w = typeof widget === 'undefined' ? [...widgets.values()][0] : resolve(widget);
    return w?.token ?? undefined;
  },
  reset(widget) {
    const list = typeof widget === 'undefined' ? [...widgets.values()] : [resolve(widget)].filter((w): w is Widget => Boolean(w));
    for (const w of list) reset(w);
  },
  remove(widget) {
    const w = resolve(widget);
    if (!w) return;
    if (w.timer) clearTimeout(w.timer);
    w.run += 1;
    stopCountdown(w);
    widgets.delete(w.id);
    w.root.remove();
  },
  setLang(lang) {
    // 换语言＝把页面上的组件重画一遍（重画在下面 onLangChange 里统一做）。
    return setLang(lang);
  },
  getLang() {
    return [...widgets.values()][0]?.lang ?? currentLang();
  },
};

/**
 * 页面中途调 setLang()（比如站长的语言切换）：把已经画出来的组件外壳换成新语言。
 * 已经打开的那道题不重画——题面里的字和提示是跟着这一道题画的，中途换掉等于把题目改了；
 * 关掉弹层再点一次就是新语言。所以这里只换外壳的品牌块、读屏说明和状态文字。
 */
onLangChange((next) => {
  for (const w of widgets.values()) {
    w.lang = next;
    w.strings = translator(next);
    const fresh = buildBrand(w.strings);
    // 品牌块里是链接：换了新节点要把「别把点击冒泡到整行」的拦截重新挂上，否则点「隐私」会顺带触发验证。
    fresh.addEventListener('click', (e) => e.stopPropagation());
    fresh.addEventListener('keydown', (e) => e.stopPropagation());
    w.brand.replaceWith(fresh);
    w.brand = fresh;
    w.row.setAttribute('aria-label', w.strings('idle'));
    // 只有这几种状态属于「界面文案」。验证中、已通过、被限流那几处写的是实际状态，改了会和状态打架。
    if (w.state === 'idle' || w.state === 'error') render(w, w.state);
  }
});

window.mshieldCaptcha = sdk;
window.mshield = Object.assign(window.mshield ?? {}, { captcha: sdk });

function autoload(): void {
  const targets = document.querySelectorAll<HTMLElement>('.mshield-captcha, [data-mshield-captcha]');
  for (const el of targets) {
    if (el.querySelector('.ms-captcha')) continue;
    const sitekey = findSitekey(el);
    if (!sitekey) continue;
    injectStyles();
    const callbackName = el.getAttribute('data-callback');
    const errorName = el.getAttribute('data-error-callback');
    const expiredName = el.getAttribute('data-expired-callback');
    const g = window as unknown as Record<string, unknown>;
    build(el, {
      sitekey,
      responseName: el.getAttribute('data-response-name') ?? undefined,
      kind: (el.getAttribute('data-kind') as WidgetOptions['kind']) ?? 'auto',
      action: el.getAttribute('data-action') ?? undefined,
      callback: callbackName && typeof g[callbackName] === 'function' ? (g[callbackName] as (t: string) => void) : undefined,
      'error-callback': errorName && typeof g[errorName] === 'function' ? (g[errorName] as () => void) : undefined,
      'expired-callback': expiredName && typeof g[expiredName] === 'function' ? (g[expiredName] as () => void) : undefined,
    });
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', autoload, { once: true });
else autoload();
