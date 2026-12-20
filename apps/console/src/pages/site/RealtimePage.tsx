import { Alert, Card, Col, Row, Space, Tag, Typography } from 'antd';
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import type { EventDto } from '@mshield/protocol';
import { SITE_MODE_LABELS } from '@mshield/protocol';
import { errorMessage } from '../../api/client';
import { seriesQueryOptions, useEvents } from '../../api/queries';
import { EventDrawer } from '../../components/EventDrawer';
import { ActionTag, ReasonTags } from '../../components/tags';
import { KpiCard } from '../../components/KpiCard';
import { TrafficChart } from '../../components/TrafficChart';
import { rangeFrom } from '../../components/range';
import { sitePath } from '../../sites/siteNav';
import { useOutletContext } from 'react-router';
import type { SiteOutletContext } from './SiteLayout';
import { fmtInt, fmtPct, fmtRelative } from '../../components/fmt';

const REFRESH_MS = 2_000;

/**
 * 实时页：最近 15 分钟的请求走势，加上一条每 2 秒刷新的事件流。
 * 被攻击的时候最先在这里看出来。
 */
export function RealtimePage() {
  const { site } = useOutletContext<SiteOutletContext>();
  const navigate = useNavigate();
  const [opened, setOpened] = useState<EventDto | null>(null);
  // 起点固定，否则每次渲染都会发新的请求。
  const from = useMemo(() => rangeFrom('15m'), []);
  const series = useQuery({ ...seriesQueryOptions(site.id, from, '1m'), refetchInterval: 5_000 });
  const events = useEvents(site.id, {}, from, null, { refetchInterval: REFRESH_MS });

  const points = series.data?.points ?? [];
  const last = points.at(-1);
  const previous = points.at(-2);
  const last5 = points.slice(-5);
  const sum5 = (pick: (p: (typeof points)[number]) => number): number => last5.reduce((s, p) => s + pick(p), 0);
  const req5 = sum5((p) => p.requests);
  const challenged5 = sum5((p) => p.silent + p.light + p.interactive);
  const blocked5 = sum5((p) => p.blocked);
  const flagged = challenged5 + blocked5;
  // 最近 5 分钟里被挑战加拒绝的占比过半、且数量不小，就当是在被打。
  const underAttack = flagged >= 30 && flagged / Math.max(1, req5) >= 0.5;
  const items = (events.data?.items ?? []).slice(0, 30);

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {underAttack ? (
        <Alert
          type="error"
          showIcon
          message="疑似正在被攻击"
          description={`最近 5 分钟 ${fmtInt(req5)} 个请求里有 ${fmtInt(flagged)} 个被挑战或拒绝。确认是攻击的话，可以把处置模式切到「紧急」，或者临时调低阈值。`}
          action={
            <a onClick={() => navigate(sitePath(site.id, 'policy'))}>去调整策略</a>
          }
        />
      ) : (
        <Alert type="info" showIcon message={`最近 5 分钟没有明显的攻击迹象。当前是「${SITE_MODE_LABELS[site.mode]}」模式，页面每 2 秒自动刷新。`} />
      )}

      <Row gutter={[12, 12]}>
        <Col xs={12} xl={6}>
          <KpiCard title="最近一分钟" tip="最新一个完整分钟里的请求数" value={fmtInt(last?.requests ?? 0)} sub={previous ? `上一分钟 ${fmtInt(previous.requests)}` : '还在等第一分钟的数据'} />
        </Col>
        <Col xs={12} xl={6}>
          <KpiCard title="最近 5 分钟被挑战" tip="无感、轻量、交互三类验证之和" value={fmtInt(challenged5)} tone={challenged5 > 0 ? 'warning' : 'normal'} sub={`占 ${fmtPct(req5 > 0 ? challenged5 / req5 : null)}`} />
        </Col>
        <Col xs={12} xl={6}>
          <KpiCard title="最近 5 分钟被拒绝" tip="被直接拒绝的请求" value={fmtInt(blocked5)} tone={blocked5 > 0 ? 'danger' : 'normal'} sub={`占 ${fmtPct(req5 > 0 ? blocked5 / req5 : null)}`} />
        </Col>
        <Col xs={12} xl={6}>
          <KpiCard title="最近 5 分钟通过验证" tip="验证通过的人次数" value={fmtInt(sum5((p) => p.challengePassed))} sub={`失败 ${fmtInt(sum5((p) => p.challengeFailed))}`} />
        </Col>
      </Row>

      <Card size="small" title="最近 15 分钟的请求" extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>每分钟一格，每 5 秒刷新</Typography.Text>}>
        <TrafficChart points={points} bucket="1m" height={260} loading={series.isPending} />
        {series.error ? <div style={{ color: '#cf1322', fontSize: 13 }}>{errorMessage(series.error)}</div> : null}
      </Card>

      <Card size="small" title="事件流" extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>最新 30 条，每 2 秒刷新</Typography.Text>} styles={{ body: { padding: 0 } }}>
        {events.error ? (
          <div style={{ padding: 16, color: '#cf1322' }}>{errorMessage(events.error)}</div>
        ) : items.length === 0 ? (
          <div style={{ padding: 24, textAlign: 'center', opacity: 0.55 }}>最近 15 分钟没有请求。用无痕窗口访问一下受保护的地址试试。</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {items.map((e) => (
              <button
                key={e.id}
                type="button"
                onClick={() => setOpened(e)}
                style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 16px', border: 0, borderBottom: '1px solid rgba(128,128,128,.15)', background: 'transparent', cursor: 'pointer', textAlign: 'left', font: 'inherit', width: '100%' }}
              >
                <span style={{ fontSize: 12, opacity: 0.6, width: 64, flexShrink: 0 }}>{fmtRelative(e.ts)}</span>
                <ActionTag event={e} />
                <span className="mshield-mono" style={{ fontSize: 12, width: 140, flexShrink: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {e.ip || '—'}
                </span>
                <span className="mshield-mono" style={{ fontSize: 12, opacity: 0.7, flex: 1, minWidth: 80, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {e.kind === 'request' ? `${e.method ?? ''} ${e.path ?? ''}`.trim() : `验证 · ${e.challenge?.type ?? ''} · ${e.challenge?.outcome === 'passed' ? '通过' : e.challenge?.outcome === 'failed' ? '失败' : '超时'}`}
                </span>
                <ReasonTags reasons={e.reasons} max={1} />
                {e.score >= 65 ? (
                  <Tag color="warning" style={{ marginInlineEnd: 0 }}>
                    {e.score}
                  </Tag>
                ) : null}
              </button>
            ))}
          </div>
        )}
      </Card>
      <EventDrawer siteId={site.id} event={opened} onClose={() => setOpened(null)} />
    </Space>
  );
}
