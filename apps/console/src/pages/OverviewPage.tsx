import { Alert, Button, Card, Col, Row, Select, Space, Tag, theme as antdTheme } from 'antd';
import { useQueries } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import type { SeriesPointDto, SiteMetricsDto } from '@mshield/protocol';
import { errorMessage } from '../api/client';
import { seriesQueryOptions, useOverview } from '../api/queries';
import { CenteredLoading, ErrorState, PageHeader } from '../components/Page';
import { KpiGrid, NoSites, useSiteDrillMenu } from '../components/KpiGrid';
import { RecentEvents, TopSourcesCard } from '../components/EventLists';
import { fmtCompact } from '../components/fmt';
import { RangeSwitch, rangeFrom, rangeInfo, type RangePreset } from '../components/range';
import { ModeTag } from '../components/tags';
import { TrafficChart, mergeSeriesPoints } from '../components/TrafficChart';
import { useT, useLocale } from '../i18n';
import { sitePath } from '../sites/siteNav';

/** 每个站点一个小卡片：名字、模式、有没有攻击迹象、请求和拒绝数。点了进站点。 */
function SiteStrip({ sites }: { sites: readonly SiteMetricsDto[] }) {
  const t = useT();
  const navigate = useNavigate();
  const { token } = antdTheme.useToken();
  return (
    <Space wrap size={[8, 8]} style={{ marginBottom: 16 }}>
      {sites.map((s) => (
        <button
          key={s.site.id}
          type="button"
          onClick={() => navigate(sitePath(s.site.id))}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '7px 12px', borderRadius: 10, background: 'var(--sider-bg)', border: `1px solid ${s.underAttack ? token.colorError : token.colorBorderSecondary}`, cursor: 'pointer', color: 'inherit', font: 'inherit' }}
        >
          <span style={{ fontWeight: 600 }}>{s.site.name}</span>
          <ModeTag mode={s.site.mode} />
          {s.underAttack ? (
            <Tag color="error" style={{ marginInlineEnd: 0 }}>
              {t('疑似攻击中')}
            </Tag>
          ) : null}
          <span style={{ fontSize: 12, opacity: 0.6 }}>
            {t('{n} 请求 · 拒绝 {blocked}', { n: fmtCompact(s.totals.requests), blocked: fmtCompact(s.totals.blocked) })}
          </span>
        </button>
      ))}
    </Space>
  );
}

const ALL = '__all__';

export function OverviewPage() {
  const t = useT();
  const { locale } = useLocale();
  const navigate = useNavigate();
  const [preset, setPreset] = useState<RangePreset>('24h');
  const range = rangeInfo(preset);
  const from = useMemo(() => rangeFrom(preset), [preset]);
  const overview = useOverview(from);
  const sites = overview.data?.sites ?? [];
  const drillMenu = useSiteDrillMenu(preset, sites);

  // 下面两块卡片默认盯着「被处置得最多」的站点，也可以手动换。
  const [focusChoice, setFocusChoice] = useState<string | null>(null);
  const busiest = useMemo(
    () => sites.reduce<SiteMetricsDto | undefined>((best, s) => (!best || s.totals.blocked + s.totals.challenged > best.totals.blocked + best.totals.challenged ? s : best), undefined),
    [sites],
  );
  const focusId = focusChoice && sites.some((s) => s.site.id === focusChoice) ? focusChoice : (busiest?.site.id ?? '');

  // 总图要把所有站点的序列加起来。这里和站点页用同一份缓存。
  const [chartChoice, setChartChoice] = useState<string>(ALL);
  const series = useQueries({ queries: sites.map((s) => seriesQueryOptions(s.site.id, from, range.bucket)) });
  const seriesData = series.map((r) => r.data?.points ?? []);
  const seriesLoading = series.some((r) => r.isPending);
  const points: SeriesPointDto[] =
    chartChoice === ALL
      ? mergeSeriesPoints(seriesData.filter((list) => list.length > 0))
      : (seriesData[sites.findIndex((s) => s.site.id === chartChoice)] ?? []);

  const siteOptions = [{ value: ALL, label: t('全部站点') }, ...sites.map((s) => ({ value: s.site.id, label: s.site.name }))];
  const attacked = sites.filter((s) => s.underAttack);
  // 流量配额是按站点算的，总览上显示用量最高的那一个，而不是把所有站点加起来。
  const worst = sites.reduce<SiteMetricsDto | undefined>((max, s) => (!max || s.quota.egressBytes > max.quota.egressBytes ? s : max), undefined);

  return (
    <div className="mshield-page">
      <PageHeader title={t('总览')} desc={t('所有站点的请求、处置和流量用量。数字都可以点进去看到单条请求。')} extra={<RangeSwitch value={preset} onChange={setPreset} />} />

      {overview.isPending ? (
        <CenteredLoading />
      ) : overview.error ? (
        <ErrorState detail={errorMessage(overview.error)} onRetry={() => void overview.refetch()} />
      ) : sites.length === 0 ? (
        <NoSites onCreate={() => navigate('/sites?create=1')} />
      ) : (
        <>
          {attacked.length > 0 ? (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 16 }}
              message={t('{n} 个站点最近 5 分钟出现攻击迹象', { n: attacked.length })}
              description={new Intl.ListFormat(locale, { type: 'conjunction' }).format(attacked.map((s) => s.site.name))}
              action={
                <Button size="small" danger onClick={() => navigate(sitePath(attacked[0]?.site.id ?? '', 'events'))}>
                  {t('查看安全事件')}
                </Button>
              }
            />
          ) : null}

          <SiteStrip sites={sites} />

          <KpiGrid
            totals={overview.data.totals}
            quota={worst ? { egressBytes: worst.quota.egressBytes, dailyEgressLimitBytes: worst.quota.dailyEgressLimitBytes } : undefined}
            quotaNote={t('「{name}」的用量最高', { name: worst?.site.name ?? '' })}
            drillMenu={drillMenu}
          />

          <Card
            size="small"
            title={t('请求量')}
            style={{ marginTop: 16 }}
            extra={
              <Select size="small" value={chartChoice} options={siteOptions} onChange={setChartChoice} style={{ minWidth: 140 }} popupMatchSelectWidth={false} aria-label={t('选择图表范围')} />
            }
          >
            <TrafficChart points={points} bucket={range.bucket} height={320} loading={seriesLoading} />
          </Card>

          <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
            <Col xs={24} xl={12}>
              <TopSourcesCard siteId={focusId} from={from} />
            </Col>
            <Col xs={24} xl={12}>
              <RecentEvents siteId={focusId} from={from} extra={<Select size="small" value={focusId} options={sites.map((s) => ({ value: s.site.id, label: s.site.name }))} onChange={setFocusChoice} style={{ minWidth: 120 }} popupMatchSelectWidth={false} aria-label={t('选择站点')} />} />
            </Col>
          </Row>
        </>
      )}
    </div>
  );
}
