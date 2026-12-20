import { createBrowserRouter, Navigate } from 'react-router';
import { RequireAuth } from './auth/SessionContext';
import { AppShell } from './layout/AppShell';
import { RouteError } from './components/Page';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { NewSitePage, SitesPage } from './pages/SitesPage';
import { IpLookupPage } from './pages/IpLookupPage';
import { SiteLayout } from './pages/site/SiteLayout';
import { SiteOverviewPage } from './pages/site/SiteOverviewPage';
import { SetupPage } from './pages/site/SetupPage';
import { EventsPage } from './pages/site/EventsPage';
import { PolicyPage } from './pages/site/PolicyPage';
import { ChallengeAppearancePage } from './pages/site/ChallengeAppearancePage';
import { OriginPage } from './pages/site/OriginPage';
import { RealtimePage } from './pages/site/RealtimePage';
import { SettingsPage } from './pages/site/SettingsPage';
import { SiteTabPage } from './pages/site/SiteTabPage';

/**
 * 地址结构：
 * /login                     登录
 * /                          总览
 * /sites                     站点列表
 * /sites/new                 新建站点向导（要排在 :siteId 前面，靠静态段优先匹配）
 * /ips                       IP 查询
 * /sites/:siteId             站点概览
 * /sites/:siteId/setup       接入指引
 * /sites/:siteId/events      安全事件
 * /sites/:siteId/policy      策略
 * /sites/:siteId/challenge   挑战外观
 * /sites/:siteId/origin      源站
 * /sites/:siteId/realtime    实时
 * /sites/:siteId/settings    设置
 * /sites/:siteId/<其它>       还没开发的页面，显示说明
 */
export const router = createBrowserRouter([
  { path: '/login', element: <LoginPage /> },
  {
    path: '/',
    element: (
      <RequireAuth>
        <AppShell />
      </RequireAuth>
    ),
    errorElement: <RouteError />,
    children: [
      { index: true, element: <OverviewPage /> },
      { path: 'sites', element: <SitesPage /> },
      { path: 'sites/new', element: <NewSitePage /> },
      { path: 'ips', element: <IpLookupPage /> },
      {
        path: 'sites/:siteId',
        element: <SiteLayout />,
        children: [
          { index: true, element: <SiteOverviewPage /> },
          { path: 'setup', element: <SetupPage /> },
          { path: 'events', element: <EventsPage /> },
          { path: 'policy', element: <PolicyPage /> },
          { path: 'challenge', element: <ChallengeAppearancePage /> },
          { path: 'origin', element: <OriginPage /> },
          { path: 'realtime', element: <RealtimePage /> },
          { path: 'settings', element: <SettingsPage /> },
          { path: ':tab', element: <SiteTabPage /> },
        ],
      },
    ],
  },
  { path: '*', element: <Navigate to="/" replace /> },
]);
