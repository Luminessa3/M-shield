import { Button, Progress, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { PlusOutlined } from '@ant-design/icons';
import { useMemo } from 'react';
import { useNavigate } from 'react-router';
import type { SiteDto, SiteMetricsDto } from '@mshield/protocol';
import { errorMessage } from '../api/client';
import { useOverview, useSites } from '../api/queries';
import { CenteredLoading, ErrorState, PageHeader } from '../components/Page';
import { NoSites } from '../components/KpiGrid';
import { fmtBytes, fmtCompact, fmtPct, fmtRelative } from '../components/fmt';
import { rangeFrom } from '../components/range';
import { ModeTag } from '../components/tags';
import { useLocale, useT } from '../i18n';
import { sitePath } from '../sites/siteNav';
import { CreateSiteWizard } from './sites/CreateSite';

export function SitesPage() {
  const t = useT();
  const { locale } = useLocale();
  const navigate = useNavigate();
  const sites = useSites();
  // 起点固定，理由同顶栏的攻击提示：避免每次渲染都产生新的查询。
  const from = useMemo(() => rangeFrom('24h'), []);
  const overview = useOverview(from);
  const stats = new Map<string, SiteMetricsDto>((overview.data?.sites ?? []).map((s) => [s.site.id, s]));

  const columns: ColumnsType<SiteDto> = [
    {
      title: t('站点'),
      key: 'site',
      render: (_, s) => {
        const stat = stats.get(s.id);
        return (
          <Space direction="vertical" size={0}>
            <Space size={8} wrap>
              <Typography.Text strong>{s.name}</Typography.Text>
              {stat?.underAttack ? (
                <Tag color="error" style={{ marginInlineEnd: 0 }}>
                  {t('疑似攻击中')}
                </Tag>
              ) : null}
            </Space>
            <Typography.Text type="secondary" className="mshield-mono" style={{ fontSize: 12 }}>
              {new Intl.ListFormat(locale, { type: 'conjunction' }).format(s.hostnames)}
            </Typography.Text>
          </Space>
        );
      },
    },
    { title: t('模式'), width: 96, render: (_, s) => <ModeTag mode={s.mode} /> },
    { title: t('24 小时请求'), align: 'right', width: 132, render: (_, s) => fmtCompact(stats.get(s.id)?.totals.requests ?? 0) },
    {
      title: t('拒绝率'),
      align: 'right',
      width: 96,
      render: (_, s) => {
        const totals = stats.get(s.id)?.totals;
        const rate = totals && totals.requests > 0 ? totals.blocked / totals.requests : null;
        return <span style={{ color: rate !== null && rate >= 0.2 ? '#cf1322' : undefined, fontWeight: rate !== null && rate >= 0.2 ? 600 : undefined }}>{fmtPct(rate)}</span>;
      },
    },
    {
      title: t('24 小时流量'),
      width: 190,
      render: (_, s) => {
        const q = stats.get(s.id)?.quota;
        if (!q) return '—';
        const usage = q.dailyEgressLimitBytes > 0 ? q.egressBytes / q.dailyEgressLimitBytes : 0;
        return (
          <div>
            <Progress percent={Math.min(100, usage * 100)} size="small" showInfo={false} status={usage >= 0.9 ? 'exception' : 'normal'} style={{ marginBottom: 0 }} />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {fmtBytes(q.egressBytes)}
            </Typography.Text>
          </div>
        );
      },
    },
    {
      title: t('策略'),
      width: 120,
      render: (_, s) => (
        <Space size={4}>
          <span className="mshield-mono">v{s.policyVersion}</span>
          {s.policyExpiresAt ? <Tag style={{ marginInlineEnd: 0 }}>{t('临时')}</Tag> : null}
        </Space>
      ),
    },
    { title: t('创建'), width: 120, render: (_, s) => <Typography.Text type="secondary">{fmtRelative(s.createdAt)}</Typography.Text> },
  ];

  return (
    <div className="mshield-page">
      <PageHeader
        title={t('站点')}
        desc={t('每个站点对应一组主机名。点进去管理它的策略和安全事件。')}
        extra={
          <Button type="primary" icon={<PlusOutlined />} onClick={() => navigate('/sites/new')}>
            {t('新建站点')}
          </Button>
        }
      />
      {sites.isPending ? (
        <CenteredLoading />
      ) : sites.error ? (
        <ErrorState detail={errorMessage(sites.error)} onRetry={() => void sites.refetch()} />
      ) : sites.data.length === 0 ? (
        <NoSites onCreate={() => navigate('/sites/new')} />
      ) : (
        <Table<SiteDto>
          rowKey="id"
          columns={columns}
          dataSource={sites.data}
          pagination={false}
          scroll={{ x: 860 }}
          loading={overview.isPending}
          onRow={(s) => ({ onClick: () => navigate(sitePath(s.id)), style: { cursor: 'pointer' } })}
          rowClassName={() => 'mshield-row'}
        />
      )}
    </div>
  );
}

export function NewSitePage() {
  const t = useT();
  const navigate = useNavigate();
  return (
    <div className="mshield-page" style={{ maxWidth: 860 }}>
      <PageHeader title={t('新建站点')} desc={t('三步：基本信息、初始策略、完成。')} />
      <CreateSiteWizard onDone={() => navigate('/sites')} />
    </div>
  );
}
