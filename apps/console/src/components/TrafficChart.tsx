import { Spin, theme as antdTheme } from 'antd';
import dayjs from 'dayjs';
import { useMemo } from 'react';
import type { BarSeriesOption } from 'echarts/charts';
import type { SeriesBucket, SeriesPointDto } from '@mshield/protocol';
import { EChart, type EChartOption } from './EChart';
import { useBucketLabelFormat } from './range';
import { useT } from '../i18n';

/** 五种处置在所有图表里的固定配色，和标签颜色保持一致。 */
export const TRAFFIC_COLORS = { pass: '#52c41a', silent: '#1677ff', light: '#faad14', interactive: '#722ed1', block: '#f5222d' } as const;

/** 把多个站点的序列按时间桶相加，用于「全部站点」的总图。 */
export function mergeSeriesPoints(lists: readonly SeriesPointDto[][]): SeriesPointDto[] {
  const byBucket = new Map<string, SeriesPointDto>();
  for (const points of lists) {
    for (const p of points) {
      const existing = byBucket.get(p.bucket);
      byBucket.set(
        p.bucket,
        existing
          ? {
              bucket: p.bucket,
              requests: existing.requests + p.requests,
              passed: existing.passed + p.passed,
              silent: existing.silent + p.silent,
              light: existing.light + p.light,
              interactive: existing.interactive + p.interactive,
              blocked: existing.blocked + p.blocked,
              challengePassed: existing.challengePassed + p.challengePassed,
              challengeFailed: existing.challengeFailed + p.challengeFailed,
              bytes: existing.bytes + p.bytes,
            }
          : p,
      );
    }
  }
  return [...byBucket.values()].sort((a, b) => a.bucket.localeCompare(b.bucket));
}

interface Props {
  points: SeriesPointDto[];
  bucket: SeriesBucket;
  height?: number;
  /** 数据还没回来时显示加载态，而不是「没有流量」。 */
  loading?: boolean;
}

/** 请求量堆叠柱状图：放行、无感验证、轻量挑战、交互验证、拒绝。 */
export function TrafficChart({ points, bucket, height = 300, loading = false }: Props) {
  const t = useT();
  const labelFormat = useBucketLabelFormat();
  const { token } = antdTheme.useToken();

  const option = useMemo<EChartOption>(() => {
    const series = (name: string, key: keyof typeof TRAFFIC_COLORS, pick: (p: SeriesPointDto) => number): BarSeriesOption => ({
      name,
      type: 'bar',
      stack: 'traffic',
      barMaxWidth: 28,
      emphasis: { focus: 'series' },
      itemStyle: { color: TRAFFIC_COLORS[key] },
      data: points.map(pick),
    });
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      legend: { top: 0, textStyle: { color: token.colorText } },
      grid: { left: 8, right: 8, top: 40, bottom: 8, containLabel: true },
      xAxis: {
        type: 'category',
        data: points.map((p) => dayjs(p.bucket).format(labelFormat(bucket))),
        axisLabel: { color: token.colorTextSecondary, hideOverlap: true },
        axisLine: { lineStyle: { color: token.colorBorderSecondary } },
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value',
        minInterval: 1,
        axisLabel: { color: token.colorTextSecondary },
        splitLine: { lineStyle: { color: token.colorBorderSecondary, type: 'dashed' } },
      },
      series: [
        series(t('放行'), 'pass', (p) => p.passed),
        series(t('无感验证'), 'silent', (p) => p.silent),
        series(t('轻量挑战'), 'light', (p) => p.light),
        series(t('交互验证'), 'interactive', (p) => p.interactive),
        series(t('拒绝'), 'block', (p) => p.blocked),
      ],
    };
  }, [points, bucket, token, t, labelFormat]);

  const empty = points.every((p) => p.requests === 0);
  if (loading) {
    return (
      <div style={{ height, display: 'grid', placeItems: 'center' }}>
        <Spin />
      </div>
    );
  }
  return <EChart option={option} height={height} emptyText={empty ? t('这段时间没有流量') : undefined} />;
}
