import type { CaptchaChallenge, ShieldStep } from '@mshield/protocol';
import { RETURN_TOKEN_PARAM } from '@mshield/protocol/constants';
import { askReveal, apiBaseFromScript } from '../common/api';
import { BehaviorTracker } from '../common/behavior';
import { h, injectStyles } from '../common/dom';
import { runShieldFlow, type FlowHandlers, type FlowResult } from '../common/flow';
import { renderChain, renderClickText, renderFlash, renderHold, renderSlider } from '../common/puzzle';
import { noteReload } from '../common/reload';

/**
 * 拦截式挑战页的控制器。页面本身由服务端渲染（见 api/src/shield/page.ts），
 * 第一步要做什么已经写在 #mshield-config 里，这个脚本接着往下走，直到通过或被拒绝。
 *
 * 通过之后：
 *   - 整站代理：服务端已经在验证接口的响应里写了 Cookie，刷新页面即可；
 *   - 托管的挑战页：带着令牌跳回网站（地址里的 return 参数）。
 */

interface PageConfig {
  sitekey: string;
  step: ShieldStep;
  mode: 'proxy' | 'hosted';
  api: string;
  return?: string;
  returnMode: 'query' | 'hash';
  appearance: { brandColor: string };
}

function readConfig(): PageConfig | null {
  try {
    const el = document.getElementById('mshield-config');
    if (!el?.textContent) return null;
    return JSON.parse(el.textContent) as PageConfig;
  } catch {
    return null;
  }
}

const $ = (id: string): HTMLElement | null => document.getElementById(id);

function setStatus(text: string | null): void {
  const box = $('ms-status');
  const label = $('ms-status-text');
  if (!box || !label) return;
  if (text === null) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  label.textContent = text;
}

function showMessage(text: string, ok = false): void {
  const box = $('ms-error');
  if (!box) return;
  box.hidden = false;
  box.classList.toggle('is-info', ok);
  box.replaceChildren(h('div', {}, text));
}

function puzzleHost(): HTMLElement {
  let host = $('ms-puzzle');
  if (!host) {
    host = h('div', { id: 'ms-puzzle', class: 'ms-puzzle' });
    ($('ms-root') ?? document.body).append(host);
  }
  host.hidden = false;
  return host;
}

function makeHandlers(cfg: PageConfig, tracker: BehaviorTracker): FlowHandlers {
  return {
    status: (text) => {
      setStatus(text);
      const host = $('ms-puzzle');
      if (host) host.hidden = true;
    },
    puzzle: async (challenge: CaptchaChallenge, retry, latencyMs) => {
      setStatus(null);
      const host = puzzleHost();
      host.replaceChildren();
      if (retry && challenge.kind !== 'hold') {
        const tip = h('div', { class: 'ms-hint', style: 'color:#b45309;margin:0 0 8px' }, challenge.kind === 'slider' ? '没有对准，再试一次。' : '没有点对，再试一次。');
        host.append(tip);
      }
      const box = h('div');
      host.append(box);
      const origin = new URL(cfg.api, location.href).origin;
      try {
        if (challenge.kind === 'slider' && challenge.slider) return await renderSlider(box, challenge.slider, origin);
        if (challenge.kind === 'click-text' && challenge.clickText) return await renderClickText(box, challenge.clickText, origin);
        if (challenge.kind === 'chain' && challenge.chain) return await renderChain(box, challenge.chain, origin);
        if (challenge.kind === 'flash' && challenge.flash) return await renderFlash(box, challenge.flash, origin, { reveal: (seq) => askReveal({ api: cfg.api, sitekey: cfg.sitekey, challengeId: challenge.challengeId, seq, behavior: tracker.report() }) });
        if (challenge.kind === 'hold' && challenge.hold) return await renderHold(box, challenge.hold, { latencyMs });
      } catch {
        throw new Error('题目显示失败，请刷新页面重试。');
      }
      throw new Error('题目类型不支持，请刷新页面重试。');
    },
  };
}

function finish(cfg: PageConfig, result: Extract<FlowResult, { ok: true }>): void {
  const puzzle = $('ms-puzzle');
  if (puzzle) puzzle.hidden = true;
  if (cfg.mode === 'hosted' && cfg.return) {
    setStatus('验证通过，正在返回…');
    const target = new URL(cfg.return);
    if (cfg.returnMode === 'hash') target.hash = `${RETURN_TOKEN_PARAM}=${result.token}`;
    else target.searchParams.set(RETURN_TOKEN_PARAM, result.token);
    setTimeout(() => location.replace(target.toString()), 150);
    return;
  }
  setStatus('验证通过，正在进入…');
  if (noteReload()) {
    setTimeout(() => location.reload(), 150);
  } else {
    setStatus(null);
    showMessage('验证已通过，但页面没能自动进入。请确认浏览器允许本站使用 Cookie，然后手动刷新。', true);
  }
}

function blocked(message: string, retryAfterSec?: number): void {
  setStatus(null);
  const puzzle = $('ms-puzzle');
  if (puzzle) puzzle.hidden = true;
  const host = $('ms-error') ?? document.body;
  host.hidden = false;
  host.classList.remove('is-info');
  const counter = h('span', {}, retryAfterSec && retryAfterSec > 0 ? `，${retryAfterSec} 秒后可以重试` : '');
  host.replaceChildren(h('div', {}, `${message}${counter}`));
  if (retryAfterSec && retryAfterSec > 0) {
    const btn = h('button', { class: 'ms-btn', type: 'button', disabled: 'true' }, `重试`);
    host.append(btn);
    let left = retryAfterSec;
    const tick = (): void => {
      left -= 1;
      if (left <= 0) {
        counter.textContent = '';
        btn.disabled = false;
        btn.textContent = '重试';
        btn.onclick = () => location.reload();
        return;
      }
      counter.textContent = `，${left} 秒后可以重试`;
      setTimeout(tick, 1000);
    };
    setTimeout(tick, 1000);
  }
}

function main(): void {
  const cfg = readConfig();
  if (!cfg || !$('ms-root')) return;
  injectStyles();
  try {
    document.documentElement.style.setProperty('--brand', cfg.appearance.brandColor);
  } catch {
    // 颜色非法就用默认的。
  }
  const tracker = new BehaviorTracker();
  if (cfg.step.status === 'blocked') {
    blocked(cfg.step.message, cfg.step.retryAfterSec);
    return;
  }
  void runShieldFlow({ api: cfg.api, sitekey: cfg.sitekey, page: location.href, initial: cfg.step, behavior: tracker, handlers: makeHandlers(cfg, tracker) }).then((result) => {
    if (result.ok) finish(cfg, result);
    else if (result.reason === 'blocked') blocked(result.message, result.retryAfterSec);
    else {
      setStatus(null);
      showMessage(`${result.message} 请刷新页面重试；如果一直不行，请联系网站管理员。`);
    }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', main, { once: true });
else main();
