import { Alert, Button, Card, Col, Empty, Input, Progress, Row, Select, Space, Switch, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { LeftOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons';
import { useEffect, useMemo, useState } from 'react';
import { useOutletContext, useSearchParams } from 'react-router';
import { REASON_CODE_MAP, type EventDto } from '@mshield/protocol';
import { ApiError, errorMessage } from '../../api/client';
import { useEvents, useReasonCodes, type EventFilters } from '../../api/queries';
import { EventDrawer, ListActions } from '../../components/EventDrawer';
import { ellipsis, fmtMs, fmtRelative, fmtTime } from '../../components/fmt';
import { RangeSwitch, isRangePreset, rangeFrom, rangeInfo } from '../../components/range';
import { ActionTag, ReasonTags } from '../../components/tags';
import { useT } from '../../i18n';
import type { SiteOutletContext } from './SiteLayout';

type EventAction = EventDto['action'];

/** 处置筛选项：label 是中文原文（翻译 key）。 */
const ACTION_OPTIONS: { value: EventAction; label: string }[] = [
  { value: 'pass', label: '放行' },
  { value: 'silent', label: '无感验证' },
  { value: 'light', label: '轻量挑战' },
  { value: 'interactive', label: '交互验证' },
  { value: 'block', label: '拒绝' },
  { value: 'challenge', label: '验证结果' },
];

const isAction = (v: string): v is EventAction => ACTION_OPTIONS.some((o) => o.value === v);

const parseList = (value: string | null): string[] | undefined => {
  const list = (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
};

const PAGE_SIZE = 50;

/**
 * 安全事件：逐条请求和它们的处置。筛选条件放在地址栏里，所以从指标卡点进来时自带筛选，
 * 刷新、分享链接都不会丢。翻页用游标，条件一变就回到第一页。
 */
export function EventsPage() {
  const t = useT();
  const { site } = useOutletContext<SiteOutletContext>();
  const [params, setParams] = useSearchParams();
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [search, setSearch] = useState(params.get('q') ?? '');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [opened, setOpened] = useState<EventDto | null>(null);
  const reasonCodes = useReasonCodes();

  const rangeParam = params.get('range');
  const preset = isRangePreset(rangeParam) ? rangeParam : '24h';
  const from = useMemo(() => rangeFrom(preset), [preset]);

  const filters = useMemo<EventFilters>(() => {
    const actions = parseList(params.get('actions'))?.filter(isAction);
    const reasons = parseList(params.get('reasons'))?.filter((c) => REASON_CODE_MAP.has(c));
    const ip = params.get('ip') ?? undefined;
    const q = params.get('q') ?? undefined;
    const wouldAct = params.get('wouldAct') === '1' || undefined;
    return {
      ...(actions?.length ? { actions } : {}),
      ...(reasons?.length ? { reasons } : {}),
      ...(ip ? { ip } : {}),
      ...(q ? { q } : {}),
      ...(wouldAct ? { wouldAct } : {}),
    };
  }, [params]);

  const cursor = cursors[cursors.length - 1] ?? null;
  const query = useEvents(site.id, filters, from, cursor, { refetchInterval: autoRefresh && cursors.length === 1 ? 15_000 : false });

  // 游标失效（比如服务重启后）时回到第一页，而不是卡在报错上。
  useEffect(() => {
    if (query.error instanceof ApiError && query.error.code === 'INVALID_CURSOR') setCursors([null]);
  }, [query.error]);

  const update = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    }
    setCursors([null]);
    setParams(next, { replace: true });
  };

  const hasFilter = Boolean(filters.actions || filters.reasons || filters.ip || filters.q || filters.wouldAct);
  // 原因码的标题来自 protocol（中文），用中文原文当翻译 key。
  const reasonOptions = (reasonCodes.data ?? []).map((c) => ({ value: c.code, label: `${t(c.title)}（${c.code}）` }));

  const columns: ColumnsType<EventDto> = [
    {
      title: t('时间'),
      dataIndex: 'ts',
      width: 104,
      render: (ts: string) => (
        <Tooltip title={ts}>
          <span className="mshield-mono" style={{ fontSize: 12 }}>
            {fmtTime(ts)}
          </span>
        </Tooltip>
      ),
    },
    {
      title: t('访客'),
      key: 'visitor',
      width: 190,
      render: (_, e) => (
        <div style={{ minWidth: 0 }}>
          <div className="mshield-mono" style={{ fontSize: 13 }}>
            {e.ip || '—'}
          </div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {[e.country, e.asn].filter(Boolean).join(' · ')}
          </Typography.Text>
        </div>
      ),
    },
    {
      title: t('请求'),
      key: 'request',
      render: (_, e) =>
        e.kind === 'challenge' ? (
          <Typography.Text type="secondary">{t('验证：{type}', { type: e.challenge?.type ?? '—' })}</Typography.Text>
        ) : (
          <Tooltip title={e.path ?? undefined}>
            <span className="mshield-mono" style={{ fontSize: 13, wordBreak: 'break-all' }}>
              <Typography.Text type="secondary">{e.method ?? '—'}</Typography.Text> {ellipsis(e.path ?? '—', 60)}
            </span>
          </Tooltip>
        ),
    },
    { title: t('处置'), key: 'action', width: 132, render: (_, e) => <ActionTag event={e} /> },
    { title: t('原因'), key: 'reasons', width: 220, render: (_, e) => <ReasonTags reasons={e.reasons} max={2} /> },
    {
      title: t('风险分'),
      dataIndex: 'score',
      width: 96,
      render: (score: number) => (
        <Tooltip title={t('风险分 {score}', { score })}>
          <Progress percent={score} size="small" showInfo={false} status={score >= 65 ? 'exception' : 'normal'} style={{ marginBottom: 0 }} />
        </Tooltip>
      ),
    },
    {
      title: t('耗时'),
      key: 'ms',
      width: 84,
      render: (_, e) => (e.challenge?.ms != null ? <span className="mshield-mono">{fmtMs(e.challenge.ms)}</span> : <span style={{ opacity: 0.4 }}>—</span>),
    },
    {
      title: '',
      key: 'actions',
      width: 132,
      render: (_, e) => (
        <div onClick={(ev) => ev.stopPropagation()}>
          <ListActions siteId={site.id} event={e} />
        </div>
      ),
    },
  ];

  const data = query.data?.items ?? [];
  const nextPage = query.data?.nextCursor ?? null;
  const rangeLabel = t(rangeInfo(preset).label);

  return (
    <>
      <Card size="small" style={{ marginBottom: 12 }}>
        <Row gutter={[8, 8]} align="middle">
          <Col xs={24} md="auto">
            <RangeSwitch value={preset} onChange={(next) => update({ range: next })} presets={['15m', '1h', '24h', '3d']} />
          </Col>
          <Col xs={24} sm={12} lg="auto">
            <Select
              mode="multiple"
              allowClear
              placeholder={t('处置：全部')}
              value={filters.actions ?? []}
              onChange={(values) => update({ actions: values.length ? values.join(',') : null })}
              options={ACTION_OPTIONS.map((o) => ({ value: o.value, label: t(o.label) }))}
              style={{ minWidth: 150, width: '100%' }}
              maxTagCount="responsive"
              aria-label={t('按处置筛选')}
            />
          </Col>
          <Col xs={24} sm={12} lg="auto">
            <Select
              mode="multiple"
              allowClear
              showSearch
              placeholder={t('原因：全部')}
              value={filters.reasons ?? []}
              onChange={(values) => update({ reasons: values.length ? values.join(',') : null })}
              options={reasonOptions}
              optionFilterProp="label"
              loading={reasonCodes.isPending}
              style={{ minWidth: 190, width: '100%' }}
              maxTagCount="responsive"
              aria-label={t('按原因筛选')}
            />
          </Col>
          <Col xs={24} md={8} lg={6}>
            {filters.ip ? (
              <Space wrap>
                <Tag closable onClose={() => update({ ip: null })} style={{ marginInlineEnd: 0 }}>
                  {t('IP：{ip}', { ip: filters.ip })}
                </Tag>
              </Space>
            ) : (
              <Input
                allowClear
                prefix={<SearchOutlined />}
                placeholder={t('搜索 IP、路径、UA、ASN')}
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  if (e.target.value === '') update({ q: null });
                }}
                onPressEnter={() => update({ q: search.trim() || null })}
                onBlur={() => search.trim() !== (filters.q ?? '') && update({ q: search.trim() || null })}
                aria-label={t('搜索')}
              />
            )}
          </Col>
          <Col flex="auto" style={{ marginLeft: 'auto' }}>
            <Space wrap size={[8, 8]} style={{ justifyContent: 'flex-end', display: 'flex' }}>
              <Tooltip title={t('只看观察模式下「本来会被挑战或拒绝」的请求。用来评估误伤。')}>
                <Switch size="small" checked={Boolean(filters.wouldAct)} onChange={(v) => update({ wouldAct: v ? '1' : null })} aria-label={t('只看观察模式下会被处置的')} />
                <span style={{ fontSize: 13, marginRight: 8 }}>{t('观察模式拟处置')}</span>
              </Tooltip>
              <Tooltip title={cursors.length === 1 ? t('第一页每 15 秒自动刷新') : t('翻到后面几页时不自动刷新')}>
                <Switch size="small" checked={autoRefresh && cursors.length === 1} onChange={setAutoRefresh} aria-label={t('自动刷新')} />
                <span style={{ fontSize: 13 }}>{t('自动刷新')}</span>
              </Tooltip>
              {hasFilter ? (
                <Button type="link" size="small" style={{ padding: 0 }} onClick={() => update({ actions: null, reasons: null, ip: null, q: null, wouldAct: null })}>
                  {t('重置筛选')}
                </Button>
              ) : null}
            </Space>
          </Col>
        </Row>
      </Card>

      {filters.wouldAct && site.mode !== 'observe' ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message={t('站点现在不在观察模式')}
          description={t('「观察模式拟处置」只在站点处于观察模式的那段时间里有记录。')}
        />
      ) : null}

      <Card size="small" styles={{ body: { padding: 0 } }}>
        <Table<EventDto>
          rowKey="id"
          size="small"
          columns={columns}
          dataSource={data}
          pagination={false}
          scroll={{ x: 1080 }}
          loading={query.isPending && data.length === 0 ? true : query.isFetching && data.length > 0}
          onRow={(e) => ({ onClick: () => setOpened(e), style: { cursor: 'pointer' } })}
          locale={{
            emptyText: query.error ? (
              <Alert type="error" showIcon message={t('事件加载失败')} description={errorMessage(query.error)} style={{ margin: 16 }} />
            ) : (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  <span>
                    {hasFilter ? t('没有符合条件的事件。') : t('这段时间没有事件。')}
                    <br />
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t('还从没收到过事件的话，请确认防护网关已经接入，并且能连上控制面上报。')}
                    </Typography.Text>
                  </span>
                }
              />
            ),
          }}
        />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 16px 0', flexWrap: 'wrap' }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {t('最近 {range}', { range: rangeLabel })} · {t('本页 {n} 条', { n: data.length })}
            {query.dataUpdatedAt ? ` · ${t('更新于 {when}', { when: fmtRelative(new Date(query.dataUpdatedAt).toISOString()) })}` : ''}
          </Typography.Text>
          <Space>
            <Button icon={<LeftOutlined />} disabled={cursors.length <= 1} onClick={() => setCursors((c) => c.slice(0, -1))}>
              {t('上一页')}
            </Button>
            <span className="mshield-mono">{t('第 {n} 页', { n: cursors.length })}</span>
            <Button disabled={!nextPage || query.isFetching} onClick={() => nextPage && setCursors((c) => [...c, nextPage])}>
              {t('下一页')}
              <RightOutlined />
            </Button>
          </Space>
        </div>
      </Card>

      <EventDrawer siteId={site.id} event={opened} onClose={() => setOpened(null)} />
    </>
  );
}
