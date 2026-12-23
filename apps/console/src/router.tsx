import { createBrowserRouter, Navigate, Outlet } from 'react-router';
import { RequireAdmin } from './auth/RequireAdmin';
import { RequireAuth } from './auth/SessionContext';
import { AppShell } from './layout/AppShell';
import { RouteError } from './components/Page';
import { LoginPage } from './pages/LoginPage';
import { RegisterPage } from './pages/RegisterPage';
import { ForgotPasswordPage } from './pages/ForgotPasswordPage';
import { HelpPage, PrivacyPage } from './pages/DocPages';
import { OverviewPage } from './pages/OverviewPage';
import { NewSitePage, SitesPage } from './pages/SitesPage';
import { IpLookupPage } from './pages/IpLookupPage';
import { AccountPage } from './pages/AccountPage';
import { AdminPage } from './pages/AdminPage';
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
 * /register                  注册（要不要邀请码、邮箱验证码由 /auth/settings 决定）
 * /forgot-password           找回密码
 * /privacy                   隐私说明（人机验证组件右下角「隐私」的落地页，不要求登录）
 * /help                      帮助（同上，组件右下角「帮助」）
 * /                          总览
 * /sites                     站点列表
 * /sites/new                 新建站点向导（要排在 :siteId 前面，靠静态段优先匹配）
 * /ips                       IP 查询
 * /account                   账号设置
 * /admin                     系统管理（只有系统管理员能进，别的用户看到「需要系统管理员权限」）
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
  {
    // 不用登录的三个页面放在一起，共用一个出错时的兜底页：哪个页面抛了错都显示提示，而不是整页空白。
    element: <Outlet />,
    errorElement: <RouteError />,
    children: [
      { path: '/login', element: <LoginPage /> },
      { path: '/register', element: <RegisterPage /> },
      { path: '/forgot-password', element: <ForgotPasswordPage /> },
      { path: '/privacy', element: <PrivacyPage /> },
      { path: '/help', element: <HelpPage /> },
    ],
  },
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
      { path: 'account', element: <AccountPage /> },
      {
        path: 'admin',
        element: (
          <RequireAdmin>
            <AdminPage />
          </RequireAdmin>
        ),
      },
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
