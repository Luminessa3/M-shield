/**
 * 自定义规则：策略文档里的 `rules` 数组（协议包里叫 SiteRule）。
 *
 * 和「路径规则」不是一回事：路径规则只看路径、命中就套用动作；
 * 这里的每条规则可以同时限定路径、方法、UA、IP、国家、ASN，从上到下匹配，命中第一条就停。
 * 顺序就是优先级，所以界面上要能上移、下移。
 *
 * 形状以协议包为准：条件都收在 `conditions` 里（没写的条件不参与判断），能同时限定多个条件。
 */
import { MAX_SITE_RULES, type RuleAction, type SiteRule } from '@mshield/protocol';
import type { TFn } from '../../../i18n';

/** 界面上的写法就是协议里的写法：一条自定义规则。 */
export type CustomRule = SiteRule;

/** 界面最多放这么多条。再多就该拆成几条前缀规则，而不是一条条堆着。 */
export const CUSTOM_RULE_LIMIT = MAX_SITE_RULES;

export const HTTP_METHODS: readonly string[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/** 动作的显示名和说明：label / hint 都是中文原文（翻译 key），渲染时过 t()。 */
export const CUSTOM_RULE_ACTION_META: Readonly<Record<RuleAction, { label: string; color: string; hint: string }>> = {
  block: { label: '拒绝', color: 'error', hint: '命中就直接拒绝，连验证页都不给。' },
  challenge: { label: '至少交互验证', color: 'purple', hint: '命中就至少要做滑块或点字，访客过一遍才能进。适合登录、下单这类接口。' },
  pass: { label: '放行', color: 'success', hint: '命中就放行，不再按风险分升级处置。可以人为给某个合作方开一条通道。' },
  skip: { label: '完全跳过', color: 'default', hint: '跳过识别、限速和记录。用于健康检查、支付回调这类地址。' },
};

/** 读出规则。接口还没上线这个字段时，当作空列表。 */
export function readCustomRules(doc: { rules?: CustomRule[] }): CustomRule[] {
  const raw = doc.rules;
  if (!Array.isArray(raw)) return [];
  // 服务端校验过结构，这里只补一个默认值：enabled 是可选的，缺省就是启用。
  return raw.map((rule) => ({ ...rule, enabled: rule.enabled !== false }));
}

/** 写回策略文档。规则删光时给空数组：协议里的默认值就是空数组，服务端会照常接受。 */
export function withCustomRules<T extends { rules?: CustomRule[] }>(doc: T, rules: CustomRule[]): T {
  return { ...doc, rules };
}

/** 新规则的默认值：默认启用、默认拒绝（最保守）。条件留空，逼着填一个。 */
export function newCustomRule(): CustomRule {
  return {
    id: `cr_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    action: 'block',
    enabled: true,
    conditions: {},
  };
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/;
const IPV6 = /^[0-9a-fA-F:]+(?:\/(\d{1,3}))?$/;

/** IP 或 CIDR。IPv4 逐段核对 0–255，网段核对前缀长度。 */
export function isIpOrCidr(value: string): boolean {
  const v4 = IPV4.exec(value);
  if (v4) {
    const octets = [v4[1]!, v4[2]!, v4[3]!, v4[4]!].map(Number);
    const prefix = v4[5] === undefined ? 32 : Number(v4[5]);
    return octets.every((n) => n >= 0 && n <= 255) && prefix >= 0 && prefix <= 32;
  }
  const v6 = IPV6.exec(value);
  if (v6) {
    // 宽松地认 IPv6：必须有冒号，前缀长度不超过 128。真正判断合法性交给服务端。
    const prefix = v6[1] === undefined ? 128 : Number(v6[1]);
    return value.includes(':') && prefix >= 0 && prefix <= 128;
  }
  return false;
}

/** 有没有填至少一个条件。一条什么条件都没有的规则会匹配所有流量，不能保存（服务端也会拒绝）。 */
export function hasCondition(rule: CustomRule): boolean {
  const c = rule.conditions;
  return Boolean(c.path || (c.methods && c.methods.length > 0) || c.ua || c.ip !== undefined || c.country !== undefined || c.asn !== undefined);
}

/** 保存前能不能点。返回空数组表示没问题；否则每条都是给人看的一句话。 */
export function ruleProblems(rule: CustomRule, t: TFn): string[] {
  const problems: string[] = [];
  const c = rule.conditions;
  if (!hasCondition(rule)) problems.push(t('至少要填一个条件：路径、方法、UA、IP、国家、ASN 里至少一项。'));
  if (c.path?.type === 'regex') {
    try {
      new RegExp(c.path.value);
    } catch {
      problems.push(t('路径正则编译不过，检查一下括号和转义。'));
    }
  }
  if (c.path?.type === 'prefix' && !c.path.value.startsWith('/')) problems.push(t('路径前缀要以 / 开头，比如 /admin。'));
  if (c.country !== undefined && !/^[A-Z]{2}$/.test(c.country)) problems.push(t('国家填两位代码，比如 CN、US。'));
  if (c.ip !== undefined && !isIpOrCidr(c.ip)) problems.push(t('IP 填单个地址（1.2.3.4）或网段（1.2.3.0/24）；IPv6 直接填。'));
  if (c.asn !== undefined && (!Number.isInteger(c.asn) || c.asn < 0 || c.asn > 4_294_967_295)) {
    problems.push(t('ASN 是 0 到 4294967295 之间的整数，比如 13335。'));
  }
  return problems;
}

/** 列表里那一列条件摘要：每条都是一个短语，和抽屉里的字段一一对应。 */
export function conditionTexts(rule: CustomRule, t: TFn): string[] {
  const out: string[] = [];
  const c = rule.conditions;
  if (c.path) out.push(c.path.type === 'regex' ? t('路径正则 {value}', { value: c.path.value }) : t('路径前缀 {value}', { value: c.path.value }));
  if (c.methods && c.methods.length > 0) out.push(t('方法 {methods}', { methods: c.methods.join(' ') }));
  if (c.ua) out.push(t('UA {mode} {value}', { mode: c.ua.mode === 'include' ? t('包含') : t('不包含'), value: c.ua.value }));
  if (c.ip !== undefined) out.push(`IP ${c.ip}`);
  if (c.country !== undefined) out.push(t('国家 {value}', { value: c.country }));
  if (c.asn !== undefined) out.push(`ASN ${c.asn}`);
  return out;
}

/** 给无障碍名字和提示用的一句话。 */
export function describeRule(rule: CustomRule, t: TFn): string {
  const texts = conditionTexts(rule, t);
  return texts.length > 0 ? texts.join(t('；')) : t('没有条件');
}
