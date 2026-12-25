import { Alert, Button, Card, Col, Row } from 'antd';
import { useOutletContext } from 'react-router';
import { useNavigate } from 'react-router';
import { useMemo, useState } from 'react';
import type { MetricsTotals } from '@mshield/protocol';
import { errorMessage } from '../../api/client';
import { useOverview, useSeries } from '../../api/queries';
import { RecentEvents } from '../../components/EventLists';
import { KpiGrid } from '../../components/KpiGrid';
import { CenteredLoading, ErrorState } from '../../components/Page';
import { RangeSwitch, rangeFrom, rangeInfo, type RangePreset } from '../../components/range';
import { TrafficChart } from '../../components/TrafficChart';
import { useT } from '../../i18n';
import { sitePath } from '../../sites/siteNav';
import { ModeCard } from './overview/ModeCard';
import type { SiteOutletContext } from './SiteLayout';

/** 站点概览：指标卡、请求量图、处置模式和待办、最近事件。 */
export function SiteOverviewPage() {
  const t = useT();
  const { site } = useOutletContext<SiteOutletContext>();
  const navigate = useNavigate();
  const [preset, setPreset] = useState<RangePreset>('24h');
  const range = rangeInfo(preset);
  const from = useMemo(() => rangeFrom(preset), [preset]);

  const overview = useOverview(from);
  const mine = overview.data?.sites.find((s) => s.site.id === site.id);
  const series = useSeries(site.id, from, range.bucket);

  const drill = (query: string) => navigate(`${sitePath(site.id, 'events')}?range=${preset}${query ? `&${query}` : ''}`);

  if (overview.error) {
    return <ErrorState detail={errorMessage(overview.error)} onRetry={() => void overview.refetch()} />;
  }

  return (
    <>
      {mine?.underAttack ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          message={t('最近 5 分钟有攻击迹象')}
          description={t('被挑战和被拒绝的请求占比很高。可以进入紧急模式，或者先看安全事件确认来源。')}
          action={
            <Button danger size="small" onClick={() => navigate(`${sitePath(site.id, 'events')}?range=15m&actions=block&actions=silent&actions=light&actions=interactive`)}>
              {t('查看安全事件')}
            </Button>
          }
        />
      ) : null}

      <KpiGrid loading={overview.isPending || series.isPending} totals={mine?.totals ?? EMPTY_TOTALS} quota={mine?.quota} onDrill={drill} />

      <Card size="small" title={t('请求量')} style={{ marginTop: 16 }} extra={<RangeSwitch value={preset} onChange={setPreset} />}>
        {series.error ? (
          <ErrorState detail={errorMessage(series.error)} onRetry={() => void series.refetch()} />
        ) : (
          <TrafficChart points={series.data?.points ?? []} bucket={range.bucket} height={300} loading={series.isPending} />
        )}
      </Card>

      <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
        <Col xs={24} xl={9}>
          <ModeCard site={site} underAttack={mine?.underAttack} />
        </Col>
        <Col xs={24} xl={15}>
          {overview.isPending ? <CenteredLoading /> : <RecentEvents siteId={site.id} from={from} count={9} />}
        </Col>
      </Row>
    </>
  );
}

const EMPTY_TOTALS: MetricsTotals = {
  requests: 0,
  passed: 0,
  challenged: 0,
  silent: 0,
  light: 0,
  interactive: 0,
  blocked: 0,
  observeWouldChallenge: 0,
  observeWouldBlock: 0,
  challengePassed: 0,
  challengeFailed: 0,
  challengeTimeout: 0,
  challengeMsP50: null,
  challengeMsP99: null,
  bytes: 0,
  humanPassRate: null,
};
