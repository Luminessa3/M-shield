import type { CaptchaChallenge, CaptchaKind, CaptchaVerifyResult } from '@mshield/protocol';
import { ApiError, apiBaseFromScript, apiPost } from '../common/api';
import { BehaviorTracker } from '../common/behavior';
import { h, injectStyles } from '../common/dom';
import { collectEnv } from '../common/env';
import { isPuzzleCancelled, renderClickText, renderHold, renderSlider, type PuzzleAnswer } from '../common/puzzle';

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
}

const widgets = new Map<string, Widget>();
let seq = 0;
let nextId = (): string => `ms_captcha_${++seq}`;

const TEXT_IDLE = '点击进行人机验证';
const TEXT_RUNNING = '正在验证…';
const TEXT_DONE = '验证成功';
const TEXT_BLOCKED = '验证失败';
const SUB_IDLE = '确认您是真人，不是自动化程序';
const SUB_ERROR = '点击重试';

function findSitekey(el: HTMLElement): string {
  const own = el.getAttribute('data-sitekey');
  if (own) return own;
  const script = document.querySelector<HTMLScriptElement>('script[src*="/shield/cdn/"][data-sitekey]');
  return script?.getAttribute('data-sitekey') ?? window.MSHIELD_SITEKEY ?? '';
}

const api = apiBaseFromScript('/shield/api/v1');

type WidgetState = 'idle' | 'running' | 'done' | 'error' | 'blocked';

function render(widget: Widget, state: WidgetState, message?: string): void {
  const { box, text, sub, root } = widget;
  root.classList.toggle('is-running', state === 'running');
  root.classList.toggle('is-done', state === 'done');
  root.classList.toggle('is-blocked', state === 'blocked');
  box.replaceChildren();
  if (state === 'done') box.append(h('span', { class: 'ms-check' }));
  else if (state === 'running') box.append(h('span', { class: 'ms-spin' }));
  else if (state === 'blocked') box.append(h('span', { class: 'ms-cross' }));
  text.textContent = state === 'idle' ? TEXT_IDLE : state === 'running' ? TEXT_RUNNING : state === 'done' ? TEXT_DONE : state === 'blocked' ? TEXT_BLOCKED : '验证未完成';
  sub.textContent = state === 'error' || state === 'blocked' ? message ?? SUB_ERROR : state === 'done' ? '' : SUB_IDLE;
}

function stopCountdown(widget: Widget): void {
  if (widget.countdown) clearInterval(widget.countdown);
  widget.countdown = null;
}

/** 把剩余秒数说成一句话。 */
function waitText(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒后可以重试`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} 分钟后可以重试` : `${minutes} 分 ${String(rest).padStart(2, '0')} 秒后可以重试`;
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
      render(widget, 'error', '现在可以重试了');
      return;
    }
    render(widget, 'blocked', waitText(left));
  };
  tick();
  widget.countdown = setInterval(tick, 1000);
  widget.options['error-callback']?.('blocked');
}

function build(el: HTMLElement, options: WidgetOptions & { sitekey: string }): Widget {
  const id = nextId();
  const box = h('div', { class: 'ms-captcha-box' });
  const text = h('div', { class: 'ms-captcha-text' }, TEXT_IDLE);
  const sub = h('div', { class: 'ms-captcha-sub' }, SUB_IDLE);
  const logo = h('div', { class: 'ms-captcha-logo' }, h('b', {}, 'M-Shield'), '人机验证');
  const row = h('div', { class: 'ms-captcha-row', role: 'button', tabindex: '0', 'aria-label': TEXT_IDLE }, box, h('div', { class: '', style: 'flex:1' }, text, sub), logo);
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
  };
  widget.tracker.attach();
  const run = (): void => void verify(widget);
  row.addEventListener('click', run);
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      run();
    }
  });
  widgets.set(id, widget);
  return widget;
}

async function fetchChallenge(widget: Widget, kind?: CaptchaKind): Promise<CaptchaChallenge> {
  const env = await collectEnv();
  return apiPost<CaptchaChallenge>(`${api}/captcha/challenge`, { sitekey: widget.options.sitekey, kind: kind ?? widget.options.kind, env });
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
  const run = ++widget.run;
  // 编号变了说明有人点了「换一题」或 reset，这一轮作废。
  const stale = (): boolean => run !== widget.run;
  render(widget, 'running');
  widget.pop.style.display = 'none';
  try {
    let next: CaptchaChallenge | null = null;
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
      const refresh = h('button', { type: 'button' }, '换一题');
      // 「换一题」= 中止当前这道题（题目还在加载图片时也可以），然后回到循环开头重新取题。不计入失败次数。
      refresh.onclick = (): void => abort.abort();
      // 点字题的标题和「换一题」在这一行；题目自己不再画标题（headless），「撤销」在题面下方。
      const head = h('div', { class: 'ms-pop-head' }, h('b', {}, challenge.kind === 'slider' ? '拖动滑块完成拼图' : challenge.kind === 'hold' ? '按住按钮，指针进入高亮区时松手' : '点字验证'), refresh);
      const box = h('div');
      inner.append(head, box);
      const renderPuzzle: Promise<PuzzleAnswer> =
        challenge.kind === 'slider' && challenge.slider
          ? renderSlider(box, challenge.slider, origin, { signal: abort.signal, latencyMs: latency })
          : challenge.kind === 'click-text' && challenge.clickText
            ? renderClickText(box, challenge.clickText, origin, { signal: abort.signal, headless: true })
            : challenge.kind === 'hold' && challenge.hold
              ? renderHold(box, challenge.hold, { signal: abort.signal, latencyMs: latency })
              : Promise.reject(new Error('题目类型不支持'));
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
      render(widget, 'error', result.error === 'rate-limited' ? '请求太频繁，稍后再试' : '没有通过，点击重试');
      widget.options['error-callback']?.(result.error ?? 'invalid');
      return;
    }
    if (stale()) return;
    render(widget, 'error', '尝试次数过多，稍后再试');
  } catch (err) {
    if (stale()) return;
    // 取题或交卷时被拦。限时拦截（连错到上限等，服务端说了还要等多久）：显示倒计时。
    if (err instanceof ApiError && err.code === 'blocked' && err.retryAfterSec !== undefined && err.retryAfterSec > 0) {
      blockWidget(widget, err.retryAfterSec);
      return;
    }
    const message =
      err instanceof ApiError && err.code === 'blocked'
        ? '没有通过，点击重试' // 被拒但不是限时的（比如环境里有自动化工具的痕迹）：不显示倒计时，按没通过处理。
        : err instanceof ApiError && err.code === 'rate-limited'
          ? '请求太频繁，稍后再试'
          : err instanceof Error && err.message.includes('HTTP')
            ? '网络异常，点击重试'
            : '出现错误，点击重试';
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
};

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
      callback: callbackName && typeof g[callbackName] === 'function' ? (g[callbackName] as (t: string) => void) : undefined,
      'error-callback': errorName && typeof g[errorName] === 'function' ? (g[errorName] as () => void) : undefined,
      'expired-callback': expiredName && typeof g[expiredName] === 'function' ? (g[expiredName] as () => void) : undefined,
    });
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', autoload, { once: true });
else autoload();
