import { Card, Col, Row, Typography } from 'antd';
import type { AdminStatsDto } from '@mshield/protocol';
import { useAdminStats } from '../../api/queries';
import { ErrorState } from '../../components/Page';
import { KpiCard } from '../../components/KpiCard';
import { fmtInt, fmtRelative } from '../../components/fmt';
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
function statCards(d: AdminStatsDto | undefined): StatCard[] {
  const n = (v: number | undefined): string => (d ? fmtInt(v) : '—');
  return [
    { key: 'users', title: '用户数', tip: '全部用户，包括被停用的。', value: n(d?.users), sub: `管理员 ${n(d?.adminUsers)} 人` },
    { key: 'disabledUsers', title: '被停用', tip: '停用后不能登录。', value: n(d?.disabledUsers), sub: '停用的用户', tone: d && d.disabledUsers > 0 ? 'warning' : 'normal' },
    { key: 'adminUsers', title: '管理员数', tip: '能进「系统管理」的用户。', value: n(d?.adminUsers), sub: '系统管理员' },
    { key: 'sites', title: '站点数', tip: '全部用户建的站点。', value: n(d?.sites), sub: `被暂停 ${n(d?.pausedSites)} 个` },
    { key: 'pausedSites', title: '被暂停', tip: '被管理员暂停的站点。暂停后不做任何防护。', value: n(d?.pausedSites), sub: '暂停的站点', tone: d && d.pausedSites > 0 ? 'warning' : 'normal' },
    { key: 'events24h', title: '24 小时事件', tip: '全部站点最近 24 小时的请求和验证记录。', value: n(d?.events24h), sub: '全部站点' },
    { key: 'blocked24h', title: '24 小时拒绝', tip: '全部站点最近 24 小时被直接拒绝的请求数。', value: n(d?.blocked24h), sub: '被拒绝的请求', tone: d && d.blocked24h > 0 ? 'danger' : 'normal' },
    { key: 'challenged24h', title: '24 小时挑战', tip: '全部站点最近 24 小时被下发验证的请求数。', value: n(d?.challenged24h), sub: '被挑战的请求', tone: d && d.challenged24h > 0 ? 'warning' : 'normal' },
  ];
}

/** 系统管理的概览：全平台的数字。active 为 false（切到别的标签页）时不刷新。 */
export function AdminOverviewTab({ active }: { active: boolean }) {
  const stats = useAdminStats({ enabled: active });

  if (stats.error) {
    return (
      <Card size="small">
        <ErrorState title="统计加载失败" detail={authErrorText(stats.error)} onRetry={() => void stats.refetch()} />
      </Card>
    );
  }

  return (
    <Card
      size="small"
      title="平台概览"
      extra={
        stats.dataUpdatedAt ? (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            每 10 秒刷新 · 更新于 {fmtRelative(new Date(stats.dataUpdatedAt).toISOString())}
          </Typography.Text>
        ) : null
      }
    >
      <Row gutter={[12, 12]}>
        {statCards(stats.data).map((c) => (
          <Col key={c.key} xs={12} md={8} xl={6}>
            <KpiCard title={c.title} tip={c.tip} value={c.value} sub={c.sub} tone={c.tone} loading={stats.isPending} />
          </Col>
        ))}
      </Row>
    </Card>
  );
}
