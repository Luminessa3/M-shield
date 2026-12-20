/**
 * 判定过程的结构。网关把每一步的结论和用到的信号放进 trace 字段，这里 defensively 解析，
 * 结构不认识时不报错，原样留给「原始记录」展示。
 */
export interface TraceStage {
  key: string;
  title: string;
  verdict?: string;
  summary?: string;
}

export interface TraceSignal {
  key: string;
  label: string;
  weight?: number;
  hit?: boolean;
  detail?: string;
}

export interface ParsedTrace {
  stages: TraceStage[];
  signals: TraceSignal[];
}

const STAGE_TITLES: Record<string, string> = {
  identity: '识别访客',
  lists: '名单',
  token: '令牌',
  rules: '站点规则',
  rate: '速率',
  scoring: '风险评分',
  challenge: '验证',
  origin: '回源',
  bypass: '跳过检查',
};

export const VERDICT_LABEL: Record<string, { label: string; tone: 'success' | 'error' | 'warning' | 'default' }> = {
  pass: { label: '通过', tone: 'success' },
  fail: { label: '未通过', tone: 'error' },
  challenge: { label: '需要验证', tone: 'warning' },
  block: { label: '拒绝', tone: 'error' },
  skip: { label: '跳过', tone: 'default' },
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const asText = (v: unknown): string | undefined => (typeof v === 'string' || typeof v === 'number' ? String(v) : undefined);
const asNumber = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export function parseTrace(trace: unknown): ParsedTrace {
  const root = isRecord(trace) ? trace : {};
  const stages: TraceStage[] = Array.isArray(root.stages)
    ? root.stages.filter(isRecord).map((s, i) => ({
        key: asText(s.stage) ?? asText(s.key) ?? `stage-${i}`,
        title: STAGE_TITLES[asText(s.stage) ?? ''] ?? asText(s.title) ?? asText(s.stage) ?? `第 ${i + 1} 步`,
        verdict: asText(s.verdict),
        summary: asText(s.summary) ?? asText(s.detail),
      }))
    : [];
  const signals: TraceSignal[] = Array.isArray(root.signals)
    ? root.signals.filter(isRecord).map((s, i) => ({
        key: asText(s.key) ?? `signal-${i}`,
        label: asText(s.label) ?? asText(s.title) ?? asText(s.key) ?? `信号 ${i + 1}`,
        weight: asNumber(s.weight) ?? asNumber(s.score),
        hit: typeof s.hit === 'boolean' ? s.hit : typeof s.pass === 'boolean' ? s.pass : undefined,
        detail: asText(s.detail) ?? asText(s.value),
      }))
    : [];
  return { stages, signals };
}
