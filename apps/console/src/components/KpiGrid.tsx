import { Button, Card, Empty, Progress, Row, Col, Tag, type MenuProps } from 'antd';
import { useNavigate } from 'react-router';
import type { ReactNode } from 'react';
import type { MetricsTotals, SiteMetricsDto } from '@mshield/protocol';
import { KpiCard } from './KpiCard';
import { fmtBytes, fmtCompact, fmtInt, fmtMs, fmtPct } from './fmt';

interface Props {
  totals: MetricsTotals;
  /** 传了就多显示一张流量用量的卡片。 */
  quota?: { egressBytes: number; dailyEgressLimitBytes: number };
  /** 流量卡片上补充说明这是哪个站点的用量。总览页用。 */
  quotaNote?: ReactNode;
  loading?: boolean;
  /** 点卡片直接去某个地方，参数是查询串（不含问号）。空串表示不带筛选。 */
  onDrill?: (query: string) => void;
  /** 或者先弹菜单选去向。 */
  drillMenu?: (query: string) => MenuProps;
}

const ratio = (part: number, total: number): number | null => (total > 0 ? part / total : null);

/** 六张指标卡：请求、拒绝、挑战、真人通过率、挑战耗时、流量用量。有去向的卡片可以直接点。 */
export function KpiGrid({ totals, quota, quotaNote, loading, onDrill, drillMenu }: Props) {
  const passRate = ratio(totals.challengePassed, totals.challengePassed + totals.challengeFailed + totals.challengeTimeout);
  const usage = quota && quota.dailyEgressLimitBytes > 0 ? quota.egressBytes / quota.dailyEgressLimitBytes : null;
  const usageTone = usage !== null && usage >= 0.9 ? 'danger' : usage !== null && usage >= 0.7 ? 'warning' : 'normal';

  const target = (query: string): { onClick?: () => void; menu?: MenuProps } =>
    onDrill ? { onClick: () => onDrill(query) } : drillMenu ? { menu: drillMenu(query) } : {};

  const cards: ReactNode[] = [
    <KpiCard
      key="requests"
      loading={loading}
      title="总请求"
      tip="这段时间内经过防护网关的全部请求，不含验证事件本身。"
      value={fmtCompact(totals.requests)}
      sub={`已放行 ${fmtInt(totals.passed)}（${fmtPct(ratio(totals.passed, totals.requests))}）`}
      {...target('')}
    />,
    <KpiCard
      key="blocked"
      loading={loading}
      title="已拒绝"
      tip="被直接拒绝的请求数：黑名单、蜜罐、风险分过高等。"
      value={fmtCompact(totals.blocked)}
      tone={totals.blocked > 0 ? 'danger' : 'normal'}
      sub={`占全部请求 ${fmtPct(ratio(totals.blocked, totals.requests))}`}
      {...target('actions=block')}
    />,
    <KpiCard
      key="challenged"
      loading={loading}
      title="已挑战"
      tip="被下发验证的请求数：无感验证、轻量挑战、交互验证三类之和。"
      value={fmtCompact(totals.challenged)}
      sub={`无感 ${fmtCompact(totals.silent)} · 轻量 ${fmtCompact(totals.light)} · 交互 ${fmtCompact(totals.interactive)}`}
      {...target('actions=silent&actions=light&actions=interactive')}
    />,
    <KpiCard
      key="passRate"
      loading={loading}
      title="真人通过率"
      tip="验证通过数 ÷（通过 + 失败 + 超时）。这段时间没有验证发生时显示「—」。"
      value={fmtPct(passRate)}
      tone={passRate !== null && passRate < 0.95 ? 'warning' : 'normal'}
      sub={`通过 ${fmtInt(totals.challengePassed)} · 失败 ${fmtInt(totals.challengeFailed)} · 超时 ${fmtInt(totals.challengeTimeout)}`}
      {...target('actions=challenge')}
    />,
    <KpiCard
      key="latency"
      loading={loading}
      title="挑战耗时"
      tip="从下发验证到出结果的时间。P50 是一半人在这时间内完成，P99 是 99% 的人。"
      value={fmtMs(totals.challengeMsP50)}
      sub={`P99 ${fmtMs(totals.challengeMsP99)}`}
      {...target('actions=challenge')}
    />,
  ];

  if (quota) {
    cards.push(
      <KpiCard
        key="egress"
        loading={loading}
        title="流量用量"
        tip="这段时间网关发出的流量。上限是平台给每个站点的每日配额，用完会被平台限流。"
        value={fmtBytes(quota.egressBytes)}
        tone={usageTone}
        sub={
          <span>
            <Progress percent={Math.min(100, Math.round((usage ?? 0) * 100))} size="small" showInfo={false} status={usageTone === 'danger' ? 'exception' : 'normal'} style={{ marginBottom: 2 }} />
            {quotaNote ? `${quotaNote} · ` : ''}每站每日上限 {fmtBytes(quota.dailyEgressLimitBytes)}
          </span>
        }
      />,
    );
  }

  return (
    <Row gutter={[12, 12]}>
      {cards.map((card, i) => (
        <Col key={i} xs={12} md={8} xl={4}>
          {card}
        </Col>
      ))}
    </Row>
  );
}

/** 总览页上「先选站点再下钻」的菜单。 */
export function useSiteDrillMenu(preset: string, sites: readonly SiteMetricsDto[]): (query: string) => MenuProps {
  const navigate = useNavigate();
  return (query: string) => ({
    items: sites.map((s) => ({
      key: s.site.id,
      label: (
        <span style={{ display: 'flex', justifyContent: 'space-between', gap: 16 }}>
          <span>{s.site.name}</span>
          <Tag style={{ marginInlineEnd: 0 }} color={s.underAttack ? 'error' : 'default'}>
            {s.underAttack ? '疑似攻击' : `${fmtCompact(s.totals.requests)} 请求`}
          </Tag>
        </span>
      ),
    })),
    onClick: (info: { key: string }) => navigate(`/sites/${info.key}/events?range=${preset}${query ? `&${query}` : ''}`),
  });
}

export function NoSites({ onCreate }: { onCreate: () => void }) {
  return (
    <Card>
      <Empty description="还没有站点。先新建一个，让流量经过防护网关。">
        <Button type="primary" onClick={onCreate}>
          新建站点
        </Button>
      </Empty>
    </Card>
  );
}
