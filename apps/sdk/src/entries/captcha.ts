import type { CaptchaChallenge, CaptchaVerifyResult } from '@mshield/protocol';
import { apiBaseFromScript, apiPost } from '../common/api';
import { BehaviorTracker } from '../common/behavior';
import { h, injectStyles } from '../common/dom';
import { collectEnv } from '../common/env';
import { renderClickText, renderSlider } from '../common/puzzle';

/**
 * 人机验证组件。接入方式和同类产品一样：
 *
 *   <div class="mshield-captcha" data-sitekey="sk_…"></div>
 *   <script src="https://<防护盾>/shield/cdn/v/<版本>/captcha.js" async defer></script>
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
}

const widgets = new Map<string, Widget>();
let seq = 0;
let nextId = (): string => `ms_captcha_${++seq}`;

const TEXT_IDLE = '点击进行人机验证';
const TEXT_RUNNING = '正在验证…';
const TEXT_DONE = '验证成功';
const SUB_IDLE = '确认您是真人，不是自动化程序';
const SUB_ERROR = '点击重试';

function findSitekey(el: HTMLElement): string {
  const own = el.getAttribute('data-sitekey');
  if (own) return own;
  const script = document.querySelector<HTMLScriptElement>('script[src*="/shield/cdn/"][data-sitekey]');
  return script?.getAttribute('data-sitekey') ?? window.MSHIELD_SITEKEY ?? '';
}

const api = apiBaseFromScript('/shield/api/v1');

function render(widget: Widget, state: 'idle' | 'running' | 'done' | 'error', message?: string): void {
  const { box, text, sub, root } = widget;
  root.classList.toggle('is-running', state === 'running');
  root.classList.toggle('is-done', state === 'done');
  box.replaceChildren();
  if (state === 'done') box.append(h('span', { class: 'ms-check' }));
  else if (state === 'running') box.append(h('span', { class: 'ms-spin' }));
  text.textContent = state === 'idle' ? TEXT_IDLE : state === 'running' ? TEXT_RUNNING : state === 'done' ? TEXT_DONE : '验证未完成';
  sub.textContent = state === 'error' ? message ?? SUB_ERROR : state === 'done' ? '' : SUB_IDLE;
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

async function fetchChallenge(widget: Widget): Promise<CaptchaChallenge> {
  const env = await collectEnv();
  return apiPost<CaptchaChallenge>(`${api}/captcha/challenge`, { sitekey: widget.options.sitekey, kind: widget.options.kind, env });
}

async function submit(widget: Widget, challenge: CaptchaChallenge, answer: { answer: unknown; trail?: unknown[]; keyboard?: boolean }): Promise<CaptchaVerifyResult> {
  const env = await collectEnv();
  return apiPost<CaptchaVerifyResult>(`${api}/captcha/verify`, {
    sitekey: widget.options.sitekey,
    challengeId: challenge.challengeId,
    answer: answer.answer,
    ...(answer.trail && answer.trail.length > 1 ? { trail: answer.trail } : {}),
    touch: answer.keyboard === true,
    keyboard: answer.keyboard === true ? true : undefined,
    env,
    behavior: widget.tracker.report(),
  });
}

async function verify(widget: Widget): Promise<void> {
  if (widget.root.classList.contains('is-running') || widget.token) return;
  render(widget, 'running');
  widget.pop.style.display = 'none';
  try {
    let challenge = await fetchChallenge(widget);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const origin = new URL(api, location.href).origin;
      const inner = h('div');
      widget.pop.replaceChildren(inner);
      widget.pop.style.display = 'block';
      const refresh = h('button', { type: 'button' }, '换一题');
      refresh.onclick = () => reset(widget);
      const head = h('div', { class: 'ms-pop-head' }, h('b', {}, challenge.kind === 'slider' ? '拖动滑块完成拼图' : '请依次点击文字'), refresh);
      inner.append(head);
      const box = h('div');
      inner.append(box);
      const answer =
        challenge.kind === 'slider' && challenge.slider ? await renderSlider(box, challenge.slider, origin) : challenge.kind === 'click-text' && challenge.clickText ? await renderClickText(box, challenge.clickText, origin) : null;
      if (!answer) throw new Error('题目类型不支持');
      const result = await submit(widget, challenge, answer);
      if (result.success && result.token) {
        accept(widget, result.token, result.expiresAt);
        return;
      }
      if (result.retry) {
        widget.pop.classList.remove('ms-shake');
        void widget.pop.offsetWidth;
        widget.pop.classList.add('ms-shake');
        challenge = result.retry;
        continue;
      }
      render(widget, 'error', result.error === 'rate-limited' ? '请求太频繁，稍后再试' : result.error === 'blocked' ? '当前访问无法验证' : '没有通过，点击重试');
      widget.options['error-callback']?.(result.error ?? 'invalid');
      return;
    }
    throw new Error('尝试次数过多');
  } catch (err) {
    render(widget, 'error', err instanceof Error && err.message.includes('HTTP') ? '网络异常，点击重试' : '出现错误，点击重试');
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
