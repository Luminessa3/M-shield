import { Tabs } from 'antd';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { PageHeader } from '../components/Page';
import { useT } from '../i18n';
import { AdminOverviewTab } from './admin/AdminOverviewTab';
import { AdminSettingsTab } from './admin/AdminSettingsTab';
import { AdminSitesTab } from './admin/AdminSitesTab';
import { AdminUsersTab } from './admin/AdminUsersTab';

type AdminTab = 'overview' | 'users' | 'sites' | 'settings';

/** 四个标签页。render 收到「是不是当前标签页」，概览用它决定要不要定时刷新。label 是中文原文（翻译 key）。 */
const TABS: { key: AdminTab; label: string; render: (active: boolean) => ReactNode }[] = [
  { key: 'overview', label: '概览', render: (active) => <AdminOverviewTab active={active} /> },
  { key: 'users', label: '用户', render: () => <AdminUsersTab /> },
  { key: 'sites', label: '站点', render: () => <AdminSitesTab /> },
  { key: 'settings', label: '平台设置', render: () => <AdminSettingsTab /> },
];

const isTab = (value: string | null): value is AdminTab => TABS.some((tab) => tab.key === value);

/**
 * 系统管理：概览、用户、站点、平台设置。整页包在 RequireAdmin 里，只有系统管理员能进。
 * 当前标签页记在地址栏（?tab=users），刷新和分享链接都不会丢。
 */
export function AdminPage() {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tab: AdminTab = isTab(tabParam) ? tabParam : 'overview';

  return (
    <div className="mshield-page" style={{ maxWidth: 1280 }}>
      <PageHeader title={t('系统管理')} desc={t('全部用户、站点和平台设置。只有系统管理员能进。')} />
      <Tabs
        activeKey={tab}
        onChange={(key) => setParams(key === 'overview' ? {} : { tab: key }, { replace: true })}
        items={TABS.map((entry) => ({ key: entry.key, label: t(entry.label), children: entry.render(tab === entry.key) }))}
      />
    </div>
  );
}
