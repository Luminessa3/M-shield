import { createBrowserRouter, Navigate } from 'react-router';
import { RequireAuth } from './auth/SessionContext';
import { AppShell } from './layout/AppShell';
import { RouteError } from './components/Page';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { NewSitePage, SitesPage } from './pages/SitesPage';
import { SiteLayout } from './pages/site/SiteLayout';
import { SiteOverviewPage } from './pages/site/SiteOverviewPage';
import { EventsPage } from './pages/site/EventsPage';
import { PolicyPage } from './pages/site/PolicyPage';
import { OriginPage } from './pages/site/OriginPage';
import { SiteTabPage } from './pages/site/SiteTabPage';

/**
 * 地址结构：
 * /login                     登录
 * /                          总览
 * /sites                     站点列表
 * /sites/new                 新建站点向导（要排在 :siteId 前面，靠静态段优先匹配）
 * /sites/:siteId             站点概览
 * /sites/:siteId/events      安全事件
 * /sites/:siteId/policy      策略
 * /sites/:siteId/origin      源站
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
      {
        path: 'sites/:siteId',
        element: <SiteLayout />,
        children: [
          { index: true, element: <SiteOverviewPage /> },
          { path: 'events', element: <EventsPage /> },
          { path: 'policy', element: <PolicyPage /> },
          { path: 'origin', element: <OriginPage /> },
          { path: ':tab', element: <SiteTabPage /> },
        ],
      },
    ],
  },
  { path: '*', element: <Navigate to="/" replace /> },
]);
