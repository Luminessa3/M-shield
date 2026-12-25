import { Alert, Card, Col, Empty, Row, Segmented, Space, Spin, Tag, Typography } from 'antd';
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import type { EventDto, TopItemDto, TopKind } from '@mshield/protocol';
import { SITE_MODE_LABELS } from '@mshield/protocol';
import { errorMessage } from '../../api/client';
import { seriesQueryOptions, useEvents, useTop } from '../../api/queries';
import { EventDrawer } from '../../components/EventDrawer';
import { ActionTag, ReasonTags } from '../../components/tags';
import { KpiCard } from '../../components/KpiCard';
import { TRAFFIC_COLORS, TrafficChart } from '../../components/TrafficChart';
import { rangeFrom } from '../../components/range';
import { sitePath } from '../../sites/siteNav';
import { useOutletContext } from 'react-router';
import type { SiteOutletContext } from './SiteLayout';
import { fmtInt, fmtPct, fmtRelative } from '../../components/fmt';
import { useT } from '../../i18n';

const REFRESH_MS = 2_000;
/** 排行卡片比事件流刷得慢：被攻击时来源排行不会一秒一变，5 秒足够看出趋势。 */
const TOP_REFRESH_MS = 5_000;

/** 排行卡片里「被挑战」那一段的颜色。三种挑战级别在这里合成一段，用轻量挑战的橙色。 */
const CHALLENGED_COLOR = TRAFFIC_COLORS.light;

/**
 * 实时页：最近 15 分钟的请求走势，加上一条每 2 秒刷新的事件流。
 * 被攻击的时候最先在这里看出来。
 */
export function RealtimePage() {
  const t = useT();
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
          message={t('疑似正在被攻击')}
          description={t('最近 5 分钟 {total} 个请求里有 {flagged} 个被挑战或拒绝。确认是攻击的话，可以把处置模式切到「紧急」，或者临时调低阈值。', {
            total: fmtInt(req5),
            flagged: fmtInt(flagged),
          })}
          action={<a onClick={() => navigate(sitePath(site.id, 'policy'))}>{t('去调整策略')}</a>}
        />
      ) : (
        <Alert
          type="info"
          showIcon
          message={t('最近 5 分钟没有明显的攻击迹象。当前是「{mode}」模式，页面每 2 秒自动刷新。', { mode: t(SITE_MODE_LABELS[site.mode]) })}
        />
      )}

      <Row gutter={[12, 12]}>
        <Col xs={12} xl={6}>
          <KpiCard
            title={t('最近一分钟')}
            tip={t('最新一个完整分钟里的请求数')}
            value={fmtInt(last?.requests ?? 0)}
            sub={previous ? t('上一分钟 {n}', { n: fmtInt(previous.requests) }) : t('还在等第一分钟的数据')}
          />
        </Col>
        <Col xs={12} xl={6}>
          <KpiCard
            title={t('最近 5 分钟被挑战')}
            tip={t('无感、轻量、交互三类验证之和')}
            value={fmtInt(challenged5)}
            tone={challenged5 > 0 ? 'warning' : 'normal'}
            sub={t('占 {pct}', { pct: fmtPct(req5 > 0 ? challenged5 / req5 : null) })}
          />
        </Col>
        <Col xs={12} xl={6}>
          <KpiCard
            title={t('最近 5 分钟被拒绝')}
            tip={t('被直接拒绝的请求')}
            value={fmtInt(blocked5)}
            tone={blocked5 > 0 ? 'danger' : 'normal'}
            sub={t('占 {pct}', { pct: fmtPct(req5 > 0 ? blocked5 / req5 : null) })}
          />
        </Col>
        <Col xs={12} xl={6}>
          <KpiCard
            title={t('最近 5 分钟通过验证')}
            tip={t('验证通过的人次数')}
            value={fmtInt(sum5((p) => p.challengePassed))}
            sub={t('失败 {n}', { n: fmtInt(sum5((p) => p.challengeFailed)) })}
          />
        </Col>
      </Row>

      <Card size="small" title={t('最近 15 分钟的请求')} extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>{t('每分钟一格，每 5 秒刷新')}</Typography.Text>}>
        <TrafficChart points={points} bucket="1m" height={260} loading={series.isPending} />
        {series.error ? <div style={{ color: '#cf1322', fontSize: 13 }}>{errorMessage(series.error)}</div> : null}
      </Card>

      <Row gutter={[12, 12]}>
        <Col xs={24} xl={12}>
          <TopCard siteId={site.id} kind="ip" from={from} title={t('请求来源 Top 10（IP）')} />
        </Col>
        <Col xs={24} xl={12}>
          <TopCard siteId={site.id} kind="path" from={from} title={t('访问路径 Top 10')} />
        </Col>
      </Row>

      <Card size="small" title={t('事件流')} extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>{t('最新 30 条，每 2 秒刷新')}</Typography.Text>} styles={{ body: { padding: 0 } }}>
        {events.error ? (
          <div style={{ padding: 16, color: '#cf1322' }}>{errorMessage(events.error)}</div>
        ) : items.length === 0 ? (
          <div style={{ padding: 24, textAlign: 'center', opacity: 0.55 }}>{t('最近 15 分钟没有请求。用无痕窗口访问一下受保护的地址试试。')}</div>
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
                  {e.kind === 'request'
                    ? `${e.method ?? ''} ${e.path ?? ''}`.trim()
                    : `${t('验证')} · ${e.challenge?.type ?? ''} · ${
                        e.challenge?.outcome === 'passed' ? t('通过') : e.challenge?.outcome === 'failed' ? t('失败') : t('超时')
                      }`}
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

const FLAGGED_OPTIONS = [
  { label: '全部', value: 'all' },
  { label: '只看被挑战或拒绝', value: 'flagged' },
];

/**
 * 排行卡片：最近 15 分钟请求最多的 IP 或路径，每 5 秒刷新。
 * 每行的小进度条画的是这个键的请求里「被拒绝」「被挑战」各占多少，一眼看出谁在挨打、哪个接口在被刷。
 * 点 IP 去 IP 查询（地址栏带上这个 IP，过去就自动查），点路径去安全事件（带上关键词筛选，事件页本来就从地址栏读它）。
 */
function TopCard({ siteId, kind, from, title }: { siteId: string; kind: 'ip' | 'path'; from: string; title: string }) {
  const t = useT();
  const navigate = useNavigate();
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const top = useTop(siteId, kind, from, { flaggedOnly, limit: 10, refetchInterval: TOP_REFRESH_MS });
  const items = top.data?.items ?? [];

  const open = (key: string) => {
    if (kind === 'ip') navigate(`/ips?ip=${encodeURIComponent(key)}`);
    else navigate(`${sitePath(siteId, 'events')}?range=15m&q=${encodeURIComponent(key)}`);
  };

  return (
    <Card size="small" title={title} styles={{ body: { padding: 0 } }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', padding: '10px 16px 8px' }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('最近 15 分钟，每 5 秒刷新 ·')}
          <span className="mshield-dot" style={{ background: TRAFFIC_COLORS.block }} />
          {t('拒绝')}
          <span className="mshield-dot" style={{ background: CHALLENGED_COLOR }} />
          {t('挑战（占该行请求的比例）')}
        </Typography.Text>
        <Segmented
          size="small"
          value={flaggedOnly ? 'flagged' : 'all'}
          options={FLAGGED_OPTIONS.map((o) => ({ value: o.value, label: t(o.label) }))}
          onChange={(v) => setFlaggedOnly(v === 'flagged')}
          aria-label={t('{title}的统计范围', { title })}
        />
      </div>
      {top.isPending ? (
        <div style={{ padding: 24, textAlign: 'center' }}>
          <Spin />
        </div>
      ) : top.error ? (
        <div style={{ padding: 16, color: '#cf1322' }}>{errorMessage(top.error)}</div>
      ) : items.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={flaggedOnly ? t('最近 15 分钟没有被挑战或拒绝的请求') : t('最近 15 分钟没有请求')} style={{ padding: 24 }} />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {items.map((item, index) => (
            <TopRow key={item.key} item={item} rank={index + 1} onOpen={open} />
          ))}
        </div>
      )}
    </Card>
  );
}

function TopRow({ item, rank, onOpen }: { item: TopItemDto; rank: number; onOpen: (key: string) => void }) {
  const t = useT();
  // 占比按这个键自己的请求数算。「只看被挑战或拒绝」时请求数就是两者之和，条子是满的；「全部」时能看出它有多大部分被处置了。
  const share = (part: number): number => (item.requests > 0 ? Math.min(100, (part / item.requests) * 100) : 0);
  return (
    <button
      type="button"
      className="mshield-top-row"
      onClick={() => onOpen(item.key)}
      style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, padding: '8px 16px', border: 0, borderBottom: '1px solid rgba(128,128,128,.15)', cursor: 'pointer', textAlign: 'left', font: 'inherit', color: 'inherit', width: '100%' }}
    >
      <span style={{ width: 20, flexShrink: 0, fontSize: 12, opacity: 0.5 }}>{rank}</span>
      <span className="mshield-mono" style={{ flex: '1 1 120px', minWidth: 0, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {item.key}
      </span>
      <span className="mshield-mono" style={{ flexShrink: 0, width: 84, textAlign: 'right', fontSize: 13 }}>
        {fmtInt(item.requests)}
        <span style={{ opacity: 0.55, fontSize: 12 }}> {t('次')}</span>
      </span>
      <span
        style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}
        title={t('拒绝 {blocked} · 挑战 {challenged}', {
          blocked: fmtPct(item.requests > 0 ? item.blocked / item.requests : null),
          challenged: fmtPct(item.requests > 0 ? item.challenged / item.requests : null),
        })}
      >
        <span className="mshield-topbar" aria-hidden>
          <span style={{ width: `${share(item.blocked)}%`, background: TRAFFIC_COLORS.block }} />
          <span style={{ width: `${share(item.challenged)}%`, background: CHALLENGED_COLOR }} />
        </span>
        <span className="mshield-mono" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
          {t('拒绝 {blocked} · 挑战 {challenged}', { blocked: fmtInt(item.blocked), challenged: fmtInt(item.challenged) })}
        </span>
      </span>
    </button>
  );
}
