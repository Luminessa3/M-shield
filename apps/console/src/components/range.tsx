import { Segmented } from 'antd';
import type { SeriesBucket } from '@mshield/protocol';

/** 时间范围的预设。不同页面用到的子集不同。 */
export type RangePreset = '15m' | '1h' | '24h' | '3d' | '7d';

export interface RangeInfo {
  value: RangePreset;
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
  return (
    <Segmented
      value={value}
      onChange={(next) => onChange(next as RangePreset)}
      options={RANGE_PRESETS.filter((p) => presets.includes(p.value)).map((p) => ({ label: p.label, value: p.value }))}
    />
  );
}

/** 横轴标签的格式跟着粒度走。 */
export function bucketLabelFormat(bucket: SeriesBucket): string {
  if (bucket === '1m') return 'HH:mm';
  if (bucket === '1h') return 'MM-DD HH时';
  return 'MM-DD';
}
