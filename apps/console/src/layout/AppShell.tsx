import { Badge, Button, Dropdown, Layout, Menu, Select, Tag, Tooltip, Typography, App as AntdApp, theme as antdTheme } from 'antd';
import {
  AimOutlined,
  BulbFilled,
  BulbOutlined,
  ControlOutlined,
  DashboardOutlined,
  GlobalOutlined,
  LogoutOutlined,
  MenuOutlined,
  SettingOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { Outlet, useLocation, useNavigate, useParams } from 'react-router';
import { useMemo, useState } from 'react';
import { errorMessage } from '../api/client';
import { useLogout, useOverview, useSites } from '../api/queries';
import { useSessionValue } from '../auth/SessionContext';
import { UserAvatar } from '../components/UserAvatar';
import { BrandMark } from '../components/BrandMark';
import { LocaleSelect } from '../components/LocaleSelect';
import { rangeFrom } from '../components/range';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useT, useLocale } from '../i18n';
import { SITE_TABS, sitePath, siteTabFromPath, type SiteTabKey } from '../sites/siteNav';
import { useTheme } from '../theme';

function Logo({ collapsed }: { collapsed: boolean }) {
  const t = useT();
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, height: 56, padding: collapsed ? 0 : '0 20px', justifyContent: collapsed ? 'center' : 'flex-start' }}>
      <BrandMark size={30} />
      {collapsed ? null : (
        <div style={{ lineHeight: 1.15 }}>
          <div style={{ fontWeight: 700, fontSize: 15 }}>M-Shield</div>
          <div style={{ fontSize: 11, opacity: 0.55 }}>{t('控制台')}</div>
        </div>
      )}
    </div>
  );
}

/** 顶栏右侧的攻击提示：只要有一个站点出现攻击迹象就亮。 */
function AttackIndicator() {
  const t = useT();
  const { locale } = useLocale();
  const navigate = useNavigate();
  // 起点必须固定：如果每次渲染都用「现在」去算，查询条件的键每次都不一样，会不停地重新请求。
  const from = useMemo(() => rangeFrom('24h'), []);
  const overview = useOverview(from);
  const attacked = overview.data?.sites.filter((s) => s.underAttack) ?? [];
  if (attacked.length === 0) return null;
  // 站点名之间的分隔符也交给 Intl：中文是「、」，英文是 ", "，俄语是 ", "。手拼一个「、」在英文界面里很怪。
  const names = new Intl.ListFormat(locale, { type: 'conjunction' }).format(attacked.map((s) => s.site.name));
  return (
    <Tooltip title={names}>
      <Badge count={attacked.length} size="small" offset={[-2, 2]}>
        <button
          type="button"
          onClick={() => navigate('/')}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, border: 0, background: 'transparent', cursor: 'pointer', color: '#cf1322', padding: 6, borderRadius: 8, whiteSpace: 'nowrap' }}
        >
          <ThunderboltOutlined />
          <span style={{ fontSize: 13, fontWeight: 600 }}>{t('疑似攻击中')}</span>
        </button>
      </Badge>
    </Tooltip>
  );
}

function AccountMenu() {
  const t = useT();
  const session = useSessionValue();
  const logout = useLogout();
  const navigate = useNavigate();
  const { message } = AntdApp.useApp();

  const doLogout = () => {
    logout.mutate(undefined, {
      onSuccess: () => navigate('/login', { replace: true }),
      // 退出没成功时要让人知道（比如网络断了），否则点了没反应，像是界面坏了。
      onError: (err) => message.error(t('退出登录没有成功：{msg}', { msg: errorMessage(err) })),
    });
  };

  return (
    <Dropdown
      menu={{
        items: [
          { key: 'who', disabled: true, label: <Typography.Text type="secondary">{session.user.email}</Typography.Text> },
          { type: 'divider' },
          { key: 'account', icon: <SettingOutlined />, label: t('账号设置'), onClick: () => navigate('/account') },
          // 「系统管理」只给系统管理员看。不是管理员的用户即使知道地址也进不去（路由上有守卫）。
          ...(session.user.systemRole === 'admin' ? [{ key: 'admin', icon: <ControlOutlined />, label: t('系统管理'), onClick: () => navigate('/admin') }] : []),
          { type: 'divider' },
          { key: 'logout', icon: <LogoutOutlined />, label: t('退出登录'), danger: true, onClick: doLogout },
        ],
      }}
    >
      <button type="button" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, border: 0, background: 'transparent', cursor: 'pointer', padding: 4, borderRadius: 8, whiteSpace: 'nowrap' }} aria-label={t('账号菜单')}>
        <UserAvatar avatar={session.user.avatar} />
        <span className="mshield-account-email" style={{ fontSize: 13 }}>
          {session.user.email}
        </span>
      </button>
    </Dropdown>
  );
}

function GlobalMenu({ selected }: { selected: string }) {
  const t = useT();
  const navigate = useNavigate();
  return (
    <Menu
      mode="inline"
      selectedKeys={[selected]}
      onClick={({ key }) => navigate(key)}
      items={[
        { key: '/', icon: <DashboardOutlined />, label: t('总览') },
        { key: '/sites', icon: <GlobalOutlined />, label: t('站点') },
        { key: '/ips', icon: <AimOutlined />, label: t('IP 查询') },
      ]}
    />
  );
}

/** 进入某个站点后，侧边栏切换成这个站点的页面列表，并给出站点切换器。 */
function SiteMenu({ siteId, tab, onSelect }: { siteId: string; tab: SiteTabKey | null; onSelect: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const sites = useSites();
  const { token } = antdTheme.useToken();

  return (
    <>
      <div style={{ padding: '10px 14px 6px' }}>
        <div style={{ fontSize: 12, color: token.colorTextSecondary, marginBottom: 6 }}>{t('当前站点')}</div>
        <Select
          showSearch
          value={siteId}
          style={{ width: '100%' }}
          loading={sites.isPending}
          optionFilterProp="label"
          options={(sites.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
          onChange={(next) => navigate(sitePath(next, tab ?? 'overview'))}
          aria-label={t('切换站点')}
        />
      </div>
      <Menu
        mode="inline"
        selectedKeys={[tab ?? '']}
        onClick={({ key }) => {
          const def = SITE_TABS.find((entry) => entry.key === key);
          if (def) navigate(sitePath(siteId, def.key));
          onSelect();
        }}
        items={SITE_TABS.map((entry) => ({
          key: entry.key,
          icon: entry.icon,
          disabled: !entry.available,
          label: (
            <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span>{t(entry.label)}</span>
              {entry.available ? null : (
                <Tag style={{ marginInlineEnd: 0, opacity: 0.8 }} bordered={false}>
                  {entry.stage}
                </Tag>
              )}
            </span>
          ),
        }))}
      />
      <Menu
        mode="inline"
        onClick={() => {
          navigate('/sites');
          onSelect();
        }}
        items={[{ key: 'all-sites', label: <span style={{ opacity: 0.75 }}>{t('← 全部站点')}</span> }]}
      />
    </>
  );
}

export function AppShell() {
  const t = useT();
  const location = useLocation();
  const { siteId = '' } = useParams();
  const theme = useTheme();
  const isMobile = useMediaQuery('(max-width: 991px)');
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 992);
  const { token } = antdTheme.useToken();

  const tab = useMemo(() => (siteId ? siteTabFromPath(location.pathname) : null), [siteId, location.pathname]);
  // 侧边栏高亮当前所在的入口。账号设置和系统管理不在侧边栏里，这时谁都不高亮。
  const onGlobalPage = (prefix: string): boolean => location.pathname === prefix || location.pathname.startsWith(`${prefix}/`);
  const globalKey = onGlobalPage('/sites') ? '/sites' : onGlobalPage('/ips') ? '/ips' : location.pathname === '/' ? '/' : '';

  return (
    <Layout style={{ minHeight: '100vh' }}>
      {!collapsed && isMobile ? <div className="mshield-sider-mask" onClick={() => setCollapsed(true)} aria-hidden /> : null}
      <Layout.Sider
        collapsed={collapsed}
        collapsible
        breakpoint="lg"
        collapsedWidth={0}
        width={232}
        trigger={null}
        onCollapse={setCollapsed}
        style={{ background: 'var(--sider-bg)', borderInlineEnd: `1px solid ${token.colorBorderSecondary}` }}
      >
        <Logo collapsed={collapsed} />
        {siteId ? <SiteMenu siteId={siteId} tab={tab} onSelect={() => setCollapsed(true)} /> : <GlobalMenu selected={globalKey} />}
      </Layout.Sider>
      <Layout>
        <Layout.Header
          className="mshield-header"
          style={{
            background: 'var(--sider-bg)',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            height: 56,
            padding: '0 16px',
            lineHeight: '56px',
            borderBottom: `1px solid ${token.colorBorderSecondary}`,
            position: 'sticky',
            top: 0,
            zIndex: 50,
          }}
        >
          <Button
            type="text"
            aria-label={collapsed ? t('展开菜单') : t('收起菜单')}
            icon={<MenuOutlined />}
            onClick={() => setCollapsed((c) => !c)}
            style={{ flexShrink: 0 }}
          />
          <Typography.Text type="secondary" className="mshield-header-sub" style={{ fontSize: 13 }}>
            {t('M-Shield · 网站防 CC 盾与人机验证')}
          </Typography.Text>
          <div style={{ flex: 1 }} />
          {/* 右侧一组在窄屏下也不许换行、不许被压成竖排：副标题和账号邮箱在窄屏下隐藏，给它们让地方。 */}
          <div className="mshield-header-right">
            <AttackIndicator />
            <LocaleSelect />
            <Tooltip title={theme.mode === 'dark' ? t('切换到浅色') : t('切换到深色')}>
              <Button type="text" aria-label={t('切换明暗')} icon={theme.mode === 'dark' ? <BulbFilled /> : <BulbOutlined />} onClick={theme.toggle} />
            </Tooltip>
            <AccountMenu />
          </div>
        </Layout.Header>
        <Layout.Content>
          <Outlet />
        </Layout.Content>
      </Layout>
    </Layout>
  );
}
