import type { CaptchaChallenge, ShieldStep } from '@mshield/protocol';
import type { EnvReport } from '../global';
import { apiPost } from './api';
import type { BehaviorTracker } from './behavior';
import { collectEnv } from './env';
import { currentLang, translator, type Lang } from './i18n';
import { solvePow } from './pow';
import type { PuzzleAnswer } from './puzzle';

/**
 * 验证流程的状态机，挑战页、嵌入式防护盾、人机验证组件共用：
 *   开始 → 要算工作量就算 → 要做题就做 → 通过拿令牌，或者被拒绝。
 * 服务端每一步都回「下一步做什么」，这里只管照做，最多转 8 圈，防止服务端有 bug 时页面卡死。
 */

export interface FlowHandlers {
  /** 给访客看的一句话状态。 */
  status(text: string): void;
  /** 出一道交互题，等访客做完。retry 表示上一道没过；latencyMs 是取题往返的一半（给蓄力题估计服务端时间用）。 */
  puzzle(challenge: CaptchaChallenge, retry: boolean, latencyMs?: number): Promise<PuzzleAnswer>;
}

export type FlowResult =
  | { ok: true; token: string; expiresAt: number; level: string }
  | { ok: false; reason: 'blocked'; message: string; retryAfterSec?: number }
  | { ok: false; reason: 'error'; message: string };

export interface FlowOptions {
  api: string;
  sitekey: string;
  page?: string;
  /** 手上已有的令牌。 */
  token?: string;
  /** 服务端已经算好的第一步（挑战页直接带在页面里，省一次往返）。 */
  initial?: ShieldStep;
  behavior: BehaviorTracker;
  handlers: FlowHandlers;
  /** 状态文案用什么语言。不传就按 ①data-lang ②setLang ③navigator.language 自己定。 */
  lang?: Lang;
}

export async function runShieldFlow(opts: FlowOptions): Promise<FlowResult> {
  const t = translator(opts.lang ?? currentLang());
  const env: EnvReport = await collectEnv();
  const behavior = opts.behavior;
  behavior.attach();
  const body = (): Record<string, unknown> => ({ env, behavior: behavior.report() });
  /** 发请求并记下往返时间：蓄力题要用它估计服务端时间。 */
  const post = async <T>(url: string, payload: Record<string, unknown>): Promise<{ data: T; latencyMs: number }> => {
    const askedAt = performance.now();
    const data = await apiPost<T>(url, payload);
    return { data, latencyMs: Math.round((performance.now() - askedAt) / 2) };
  };
  try {
    let step: ShieldStep;
    let lastLatency = 0;
    if (opts.initial) step = opts.initial;
    else {
      const started = await post<ShieldStep>(`${opts.api}/shield/start`, { sitekey: opts.sitekey, page: opts.page, token: opts.token, env });
      step = started.data;
      lastLatency = started.latencyMs;
    }
    let retried = false;
    for (let round = 0; round < 8; round += 1) {
      if (step.status === 'pass') return { ok: true, token: step.token, expiresAt: step.expiresAt, level: step.level ?? 'silent' };
      if (step.status === 'blocked') return { ok: false, reason: 'blocked', message: step.message, retryAfterSec: step.retryAfterSec };
      if (step.status === 'pow') {
        opts.handlers.status(step.level === 'light' ? t('powLight') : t('powVerify'));
        const counter = await solvePow(step.pow.token);
        step = (await post<ShieldStep>(`${opts.api}/shield/verify`, { sitekey: opts.sitekey, pow: { token: step.pow.token, counter }, ...body() })).data;
        continue;
      }
      if (step.status === 'interactive') {
        const challenge = step.challenge;
        const answer = await opts.handlers.puzzle(challenge, retried, lastLatency);
        retried = true;
        const sent = await post<ShieldStep>(`${opts.api}/shield/verify`, {
          sitekey: opts.sitekey,
          challengeId: challenge.challengeId,
          answer: answer.answer,
          ...(answer.trail && answer.trail.length > 1 ? { trail: answer.trail } : {}),
          // 点字题的点击记录、题目画好的时刻：服务端用它看点击的节奏和移动像不像人。没有记录按不像人处理，所以只要有一点就带上。
          ...(answer.clicks && answer.clicks.length > 0 ? { clicks: answer.clicks, readyAt: answer.readyAt } : {}),
          touch: answer.keyboard === true || answer.touch === true,
          keyboard: answer.keyboard === true ? true : undefined,
          // 蓄力题：这一次是按下还是松开，以及客户端对时估计（服务端只用来做一致性核对）。
          ...(answer.hold ? { hold: answer.hold } : {}),
          // 接力题：这一步是第几步（服务端要求它和下发的序号一致）。
          ...(answer.step !== undefined ? { step: answer.step } : {}),
          ...body(),
        });
        lastLatency = sent.latencyMs;
        step = sent.data;
        continue;
      }
    }
    return { ok: false, reason: 'error', message: t('flowIncomplete') };
  } catch (err) {
    return { ok: false, reason: 'error', message: err instanceof Error ? err.message : t('flowNetwork') };
  }
}

/** 把服务端的「下一步」变成一句话。 */
export function describeStep(step: ShieldStep, lang?: Lang): string {
  const t = translator(lang ?? currentLang());
  if (step.status === 'pass') return t('stepPass');
  if (step.status === 'blocked') return step.message;
  if (step.status === 'pow') return step.level === 'light' ? t('stepWait') : t('stepVerifying');
  if (step.challenge.kind === 'slider') return t('stepSlider');
  if (step.challenge.kind === 'hold') return t('stepHold');
  if (step.challenge.kind === 'chain') return t('stepChain');
  if (step.challenge.kind === 'flash') return t('stepFlash');
  return t('stepClick');
}
