import { Segmented } from 'antd';
import type { SeriesBucket } from '@mshield/protocol';
import { useLocale, useT, type Locale } from '../i18n';

/** 时间范围的预设。不同页面用到的子集不同。 */
export type RangePreset = '15m' | '1h' | '24h' | '3d' | '7d';

export interface RangeInfo {
  value: RangePreset;
  /** 中文原文，同时是翻译 key：渲染时才过 t()，因为这张表在模块加载时就固定了。 */
  label: string;
  minutes: number;
  /** 画图时用的粒度。 */
  bucket: SeriesBucket;
}

export const RANGE_PRESETS: readonly RangeInfo[] = [
  { value: '15m', label: '15 分钟', minutes: 15, bucket: '1m' },
  { value: '1h', label: '1 小时', minutes: 60, bucket: '1m' },
  { value: '24h', label: '24 小时', minutes: 1_440, bucket: '1h' },
  { value: '3d', label: '3 天', minutes: 4_320, bucket: '1h' },
  { value: '7d', label: '7 天', minutes: 10_080, bucket: '1d' },
];

const DEFAULT: RangeInfo = RANGE_PRESETS[2] ?? { value: '24h', label: '24 小时', minutes: 1_440, bucket: '1h' };

export function rangeInfo(preset: RangePreset | null | undefined): RangeInfo {
  return RANGE_PRESETS.find((p) => p.value === preset) ?? DEFAULT;
}

export function isRangePreset(value: string | null | undefined): value is RangePreset {
  return RANGE_PRESETS.some((p) => p.value === value);
}

/** 起点时间的 ISO 字符串。终点不传，由服务端取「现在」，这样翻页时范围不会漂移太多。 */
export function rangeFrom(preset: RangePreset, now = Date.now()): string {
  return new Date(now - rangeInfo(preset).minutes * 60_000).toISOString();
}

export function RangeSwitch({ value, onChange, presets = ['1h', '24h', '7d'] }: { value: RangePreset; onChange: (next: RangePreset) => void; presets?: readonly RangePreset[] }) {
  const t = useT();
  return (
    <Segmented
      value={value}
      onChange={(next) => onChange(next as RangePreset)}
      options={RANGE_PRESETS.filter((p) => presets.includes(p.value)).map((p) => ({ label: t(p.label), value: p.value }))}
    />
  );
}

/**
 * 横轴标签的格式跟着粒度走。
 * 中文习惯写成「12-25 14时」，其它语言用 24 小时制的「12-25 14:00」——字母直接拼在格式串里
 * dayjs 认不出来，所以按语言分开写。
 */
export function bucketLabelFormat(locale: Locale, bucket: SeriesBucket): string {
  if (bucket === '1m') return 'HH:mm';
  if (bucket === '1h') return locale.startsWith('zh') ? 'MM-DD HH时' : 'MM-DD HH:00';
  return 'MM-DD';
}

/** 组件里直接用的版本：自动带上当前语言。 */
export function useBucketLabelFormat(): (bucket: SeriesBucket) => string {
  const { locale } = useLocale();
  return (bucket) => bucketLabelFormat(locale, bucket);
}
