import { Tag, Tooltip } from 'antd';
import type { ReactNode } from 'react';
import { REASON_CODE_MAP, SITE_MODE_HINTS, SITE_MODE_LABELS, type EventDto, type SiteMode } from '@mshield/protocol';
import { useT, type TFn } from '../i18n';

const MODE_COLOR: Record<SiteMode, string> = { off: 'default', observe: 'processing', protect: 'success', emergency: 'error' };

/**
 * 模式的名称和说明来自 @mshield/protocol（中文常量）。这里拿中文原文当翻译 key：
 * 各语言在 locale 文件里按这条中文登记，登记不到就显示原文，不会出现空白标签。
 */
export function ModeTag({ mode }: { mode: SiteMode }) {
  const t = useT();
  return (
    <Tooltip title={t(SITE_MODE_HINTS[mode])}>
      <Tag color={MODE_COLOR[mode]} style={{ marginInlineEnd: 0 }}>
        {t(SITE_MODE_LABELS[mode])}
      </Tag>
    </Tooltip>
  );
}

type Action = EventDto['action'];

interface ActionMeta {
  /** 中文原文，同时是翻译 key。 */
  label: string;
  color: string;
}

export const ACTION_META: Record<Action, ActionMeta> = {
  pass: { label: '放行', color: 'success' },
  silent: { label: '无感验证', color: 'processing' },
  light: { label: '轻量挑战', color: 'warning' },
  interactive: { label: '交互验证', color: 'purple' },
  block: { label: '拒绝', color: 'error' },
  challenge: { label: '验证结果', color: 'cyan' },
};

const OUTCOME_LABEL: Record<string, string> = { passed: '通过', failed: '失败', timeout: '超时' };
const OUTCOME_COLOR: Record<string, string> = { passed: 'success', failed: 'error', timeout: 'warning' };

/** 处置动作的标签。验证事件再带上结果。 */
export function ActionTag({ event }: { event: Pick<EventDto, 'action' | 'challenge'> }) {
  const t = useT();
  const meta = ACTION_META[event.action];
  if (event.action === 'challenge' && event.challenge) {
    const outcome = OUTCOME_LABEL[event.challenge.outcome];
    return (
      <span style={{ display: 'inline-flex', gap: 4 }}>
        <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>
          {t(meta.label)}
        </Tag>
        <Tag color={OUTCOME_COLOR[event.challenge.outcome] ?? 'default'} style={{ marginInlineEnd: 0 }}>
          {outcome === undefined ? event.challenge.outcome : t(outcome)}
        </Tag>
      </span>
    );
  }
  return (
    <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>
      {t(meta.label)}
    </Tag>
  );
}

const REASON_COLOR: Record<string, string> = { allow: 'success', challenge: 'warning', block: 'error', info: 'default' };

export function ReasonTag({ code }: { code: string }) {
  const t = useT();
  const meta = REASON_CODE_MAP.get(code);
  // 原因码的标题和解释也来自 protocol（中文）。用中文当 key 翻译，翻不到就显示原文。
  const title = meta ? `${t(meta.title)}：${t(meta.explanation)}` : t('未知的原因码');
  return (
    <Tooltip title={title}>
      <Tag color={meta ? REASON_COLOR[meta.category] : 'default'} style={{ marginInlineEnd: 0, fontFamily: 'ui-monospace, Menlo, Consolas, monospace' }}>
        {code}
      </Tag>
    </Tooltip>
  );
}

/** 一行原因码。超过 max 个时收起，悬停能看全部。 */
export function ReasonTags({ reasons, max = 2 }: { reasons: readonly string[]; max?: number }) {
  if (reasons.length === 0) return <span style={{ opacity: 0.45 }}>—</span>;
  const shown = reasons.slice(0, max);
  const rest = reasons.slice(max);
  return (
    <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
      {shown.map((code) => (
        <ReasonTag key={code} code={code} />
      ))}
      {rest.length > 0 && (
        <Tooltip title={<ReasonList codes={rest} />}>
          <Tag style={{ marginInlineEnd: 0 }}>+{rest.length}</Tag>
        </Tooltip>
      )}
    </span>
  );
}

function ReasonList({ codes }: { codes: readonly string[] }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      {codes.map((code) => (
        <ReasonTag key={code} code={code} />
      ))}
    </div>
  );
}

/** 一句大白话解释这次为什么被这样处置。优先用第一条原因。t 不传时返回中文原文（给还没做多语言的调用方用）。 */
export function reasonSummary(reasons: readonly string[], t?: TFn): ReactNode {
  const tr: TFn = t ?? ((key) => key);
  const first = reasons[0];
  if (!first) return tr('没有记录原因');
  const meta = REASON_CODE_MAP.get(first);
  if (!meta) return first;
  return reasons.length > 1 ? tr('{title}（另有 {n} 项信号）', { title: tr(meta.title), n: reasons.length - 1 }) : tr(meta.title);
}
