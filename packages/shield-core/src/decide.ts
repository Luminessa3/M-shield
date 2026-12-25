import { scoreOf, type Action, type Signal, type Thresholds } from './types';
import { levelSatisfies, type ClearanceLevel } from './token';

/** 信号到原因码的对应。控制台把原因码翻译成大白话。 */
export const SIGNAL_REASON: Record<string, string> = {
  honeypot: 'R_HONEYPOT',
  scanner: 'R_SCANNER',
  'ua.tool': 'R_UA_KNOWN_LIB',
  'ua.fake_searchbot': 'R_UA_KNOWN_LIB',
  'ja3.tool': 'R_JA3_TOOL',
  'headers.implausible': 'R_HEADERS_IMPLAUSIBLE',
  no_token: 'R_NO_TOKEN',
  'rate.ip': 'R_RATE_IP',
  'rate.prefix': 'R_RATE_PREFIX',
  'rate.take': 'R_RATE_IP',
  'rate.token': 'R_TOKEN_BUDGET',
  'env.webdriver': 'R_AUTOMATION_ARTIFACT',
  'env.cdp': 'R_AUTOMATION_ARTIFACT',
  'env.headless_ua': 'R_HEADLESS',
  'env.software_webgl': 'R_HEADLESS',
  'env.platform_mismatch': 'R_ENV_INCONSISTENT',
  'env.chrome_missing': 'R_ENV_INCONSISTENT',
  'env.no_plugins_no_languages': 'R_ENV_INCONSISTENT',
  'env.no_languages': 'R_ENV_INCONSISTENT',
  'env.zero_screen': 'R_ENV_INCONSISTENT',
  'env.mobile_without_touch': 'R_ENV_INCONSISTENT',
  'env.weird_dpr': 'R_ENV_INCONSISTENT',
  'env.ua_mismatch': 'R_ENV_INCONSISTENT',
  'env.hdr': 'R_HEADERS_IMPLAUSIBLE',
  'env.missing': 'R_NOJS_TIMEOUT',
  'behavior.synthetic': 'R_BEHAVIOR_LOW',
  'behavior.none': 'R_NO_BEHAVIOR',
  'behavior.missing': 'R_NO_BEHAVIOR',
  'pow.invalid': 'R_POW_INVALID',
  'pow.expired': 'R_POW_INVALID',
  'pow.binding': 'R_POW_INVALID',
  'pow.format': 'R_POW_INVALID',
  'pow.replay': 'R_POW_REPLAY',
  attempts: 'R_CHALLENGE_EXHAUSTED',
  'slider.miss': 'R_INTERACTIVE_FAIL',
  'trail.bot': 'R_BEHAVIOR_LOW',
  'click.wrong': 'R_INTERACTIVE_FAIL',
  'click.serverGap': 'R_BEHAVIOR_LOW',
  'puzzle.early': 'R_BEHAVIOR_LOW',
  // 跨站信誉（apps/api 与 shield-core 的 reputation.ts）：反复失败按「验证次数用尽」这一类原因记，
  // 原因码目录（packages/protocol/src/reasonCodes.ts）和控制在别人手上，这里不新增码，只复用最接近的那个。
  'rep.farm': 'R_CHALLENGE_EXHAUSTED',
  'rep.rate': 'R_RATE_IP',
  // 公开名单（intel.ts）：数据中心/云厂商、Tor 出口、扫描器 UA。都是「网段/来源可疑」这一类。
  'net.hosting': 'R_ASN_BLOCKLIST',
  'net.tor': 'R_ASN_BLOCKLIST',
  'ua.scan': 'R_UA_KNOWN_LIB',
  'list.block': 'R_IP_BLOCKLIST',
  'list.asn': 'R_ASN_BLOCKLIST',
  path: 'R_PATH_RULE_BLOCK',
  rule: 'R_RULE_MATCH',
  'rate.path': 'R_RATE_PATH',
  'min.level': 'R_SENSITIVE_PATH',
  emergency: 'R_EMERGENCY_MODE',
  'score.block': 'R_SCORE_BLOCK',
  reputation: 'R_IP_BLOCKLIST',
};

/** 命中且权重大于 0 的信号对应的原因码，去重，保持信号顺序。extras 追加在后面。 */
export function reasonsFor(signals: Signal[], extras: string[] = []): string[] {
  const out: string[] = [];
  for (const s of signals) {
    if (!s.hit || s.weight <= 0) continue;
    const code = SIGNAL_REASON[s.key] ?? 'R_LOW_RISK';
    if (!out.includes(code)) out.push(code);
  }
  for (const code of extras) if (code && !out.includes(code)) out.push(code);
  return out;
}

export interface DecideInput {
  signals: Signal[];
  thresholds: Thresholds;
  /** 路径规则或紧急模式要求的最低验证等级。 */
  minLevel: ClearanceLevel | null;
  /** 已持有的通行令牌的等级。没有令牌传 null。 */
  clearance: { level: ClearanceLevel } | null;
  /** 名单或路径规则的直接结论，附带原因码。 */
  hard?: { action: 'block' | 'allow'; reason: string } | null;
}

const LEVEL_OF: Record<Action, ClearanceLevel | null> = { pass: null, allow: null, block: null, silent: 'silent', light: 'light', interactive: 'interactive' };

/**
 * 把评分和各项约束折算成最终的处置。
 *
 *   硬性结论优先（名单、路径规则）。
 *   风险分 ≥ 拒绝阈值：拒绝。
 *   没有令牌的访客，至少要做一次无感验证。这一步是「浏览器必须执行 JS」的门槛，脚本直连过不去。
 *   路径规则、紧急模式要求的验证等级不够时，升到要求的等级。
 */
export function decide(input: DecideInput): { action: Action; score: number; reasons: string[]; level: ClearanceLevel | null } {
  const score = scoreOf(input.signals);
  const reasons = reasonsFor(input.signals);
  const t = input.thresholds;

  if (input.hard?.action === 'block') return { action: 'block', score, reasons: [input.hard.reason, ...reasons.filter((r) => r !== input.hard?.reason)], level: null };
  if (input.hard?.action === 'allow') return { action: 'allow', score, reasons: [input.hard.reason], level: null };

  let action: Action = score >= t.block ? 'block' : score >= t.interactive ? 'interactive' : score >= t.light ? 'light' : score >= t.silent ? 'silent' : 'pass';
  if (action === 'block' && !reasons.includes('R_SCORE_BLOCK')) reasons.push('R_SCORE_BLOCK');
  if (action === 'pass' && !input.clearance) action = 'silent';

  const minLevel = input.minLevel;
  if (minLevel) {
    const current = LEVEL_OF[action];
    const satisfiedByToken = action === 'pass' && input.clearance !== null && levelSatisfies(input.clearance.level, minLevel);
    const satisfiedByAction = current !== null && levelSatisfies(current, minLevel);
    if (!satisfiedByToken && !satisfiedByAction) {
      action = minLevel;
      reasons.push(minLevel === 'interactive' ? 'R_SENSITIVE_PATH' : minLevel === 'light' ? 'R_SENSITIVE_PATH' : 'R_NO_TOKEN');
    }
  }
  return { action, score, reasons, level: LEVEL_OF[action] };
}
