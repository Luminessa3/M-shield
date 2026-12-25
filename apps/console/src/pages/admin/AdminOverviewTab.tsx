import { Card, Col, Row, Typography } from 'antd';
import type { AdminStatsDto } from '@mshield/protocol';
import { useAdminStats } from '../../api/queries';
import { ErrorState } from '../../components/Page';
import { KpiCard } from '../../components/KpiCard';
import { fmtInt, fmtRelative } from '../../components/fmt';
import { useT, type TFn } from '../../i18n';
import { authErrorText } from '../auth/authErrors';

interface StatCard {
  key: string;
  title: string;
  tip: string;
  value: string;
  sub: string;
  tone?: 'normal' | 'warning' | 'danger';
}

/** 一份统计怎么摆成八张卡片。数据还没回来时先摆出空的，免得卡片一张张往外跳。 */
function statCards(t: TFn, d: AdminStatsDto | undefined): StatCard[] {
  const n = (v: number | undefined): string => (d ? fmtInt(v) : '—');
  return [
    { key: 'users', title: t('用户数'), tip: t('全部用户，包括被停用的。'), value: n(d?.users), sub: t('管理员 {n} 人', { n: n(d?.adminUsers) }) },
    { key: 'disabledUsers', title: t('被停用'), tip: t('停用后不能登录。'), value: n(d?.disabledUsers), sub: t('停用的用户'), tone: d && d.disabledUsers > 0 ? 'warning' : 'normal' },
    { key: 'adminUsers', title: t('管理员数'), tip: t('能进「系统管理」的用户。'), value: n(d?.adminUsers), sub: t('系统管理员') },
    { key: 'sites', title: t('站点数'), tip: t('全部用户建的站点。'), value: n(d?.sites), sub: t('被暂停 {n} 个', { n: n(d?.pausedSites) }) },
    {
      key: 'pausedSites',
      title: t('被暂停'),
      tip: t('被管理员暂停的站点。暂停后不做任何防护。'),
      value: n(d?.pausedSites),
      sub: t('暂停的站点'),
      tone: d && d.pausedSites > 0 ? 'warning' : 'normal',
    },
    { key: 'events24h', title: t('24 小时事件'), tip: t('全部站点最近 24 小时的请求和验证记录。'), value: n(d?.events24h), sub: t('全部站点') },
    { key: 'blocked24h', title: t('24 小时拒绝'), tip: t('全部站点最近 24 小时被直接拒绝的请求数。'), value: n(d?.blocked24h), sub: t('被拒绝的请求'), tone: d && d.blocked24h > 0 ? 'danger' : 'normal' },
    {
      key: 'challenged24h',
      title: t('24 小时挑战'),
      tip: t('全部站点最近 24 小时被下发验证的请求数。'),
      value: n(d?.challenged24h),
      sub: t('被挑战的请求'),
      tone: d && d.challenged24h > 0 ? 'warning' : 'normal',
    },
  ];
}

/** 系统管理的概览：全平台的数字。active 为 false（切到别的标签页）时不刷新。 */
export function AdminOverviewTab({ active }: { active: boolean }) {
  const t = useT();
  const stats = useAdminStats({ enabled: active });

  if (stats.error) {
    return (
      <Card size="small">
        <ErrorState title={t('统计加载失败')} detail={authErrorText(stats.error, t)} onRetry={() => void stats.refetch()} />
      </Card>
    );
  }

  return (
    <Card
      size="small"
      title={t('平台概览')}
      extra={
        stats.dataUpdatedAt ? (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {t('每 10 秒刷新 · 更新于 {when}', { when: fmtRelative(new Date(stats.dataUpdatedAt).toISOString()) })}
          </Typography.Text>
        ) : null
      }
    >
      <Row gutter={[12, 12]}>
        {statCards(t, stats.data).map((c) => (
          <Col key={c.key} xs={12} md={8} xl={6}>
            <KpiCard title={c.title} tip={c.tip} value={c.value} sub={c.sub} tone={c.tone} loading={stats.isPending} />
          </Col>
        ))}
      </Row>
    </Card>
  );
}
