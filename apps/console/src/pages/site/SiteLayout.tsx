import { Alert, Button, Space, Tabs, Tag } from 'antd';
import { Outlet, useLocation, useNavigate, useParams } from 'react-router';
import type { SiteDto } from '@mshield/protocol';
import { errorMessage, ApiError } from '../../api/client';
import { useSite } from '../../api/queries';
import { CenteredLoading, ErrorState, PageHeader } from '../../components/Page';
import { ModeTag } from '../../components/tags';
import { SITE_TABS, sitePath, siteTabFromPath, type SiteTabKey } from '../../sites/siteNav';

/** 站点内部的公共框架：加载站点、显示标题和页签。子页面通过 useOutletContext 拿到站点。 */
export function SiteLayout() {
  const { siteId = '' } = useParams();
  const site = useSite(siteId);
  const navigate = useNavigate();
  const location = useLocation();
  const tab = siteTabFromPath(location.pathname);

  if (site.isPending) {
    return (
      <div className="mshield-page">
        <CenteredLoading />
      </div>
    );
  }
  const missing = site.error instanceof ApiError && site.error.status === 404;
  if (site.error || !site.data) {
    return (
      <div className="mshield-page">
        <ErrorState
          title={missing ? '找不到这个站点' : '站点加载失败'}
          detail={missing ? '它可能已经被删除，或者不属于当前登录的账号。' : errorMessage(site.error)}
          onRetry={missing ? undefined : () => void site.refetch()}
        />
      </div>
    );
  }

  return (
    <div className="mshield-page">
      <PageHeader
        title={
          <Space size={8} wrap>
            <span>{site.data.name}</span>
            <ModeTag mode={site.data.mode} />
            {site.data.policyExpiresAt ? <Tag style={{ marginInlineEnd: 0 }}>临时策略</Tag> : null}
          </Space>
        }
        desc={site.data.hostnames.join('、')}
        extra={
          <Button onClick={() => navigate(sitePath(siteId, 'policy'))} disabled={tab === 'policy'}>
            调整策略
          </Button>
        }
      />
      {/* 被平台管理员暂停时，这个站点的每个页面都要看得见：站长会奇怪为什么不拦截了，得知道原因和该找谁。 */}
      {site.data.paused ? (
        <Alert
          type="error"
          showIcon
          role="alert"
          style={{ marginBottom: 12 }}
          message="这个站点已被平台管理员暂停，验证和防护接口都按『没有开启防护』处理。如有疑问请联系平台管理员。"
        />
      ) : null}
      <Tabs
        activeKey={tab ?? 'overview'}
        onChange={(key) => navigate(sitePath(siteId, key as SiteTabKey))}
        items={SITE_TABS.map((t) => ({
          key: t.key,
          disabled: !t.available,
          label: (
            <span>
              {t.label}
              {t.available ? null : (
                <Tag bordered={false} style={{ marginInlineEnd: 0, marginInlineStart: 6, opacity: 0.8 }}>
                  {t.stage}
                </Tag>
              )}
            </span>
          ),
        }))}
      />
      <Outlet context={{ site: site.data } satisfies SiteOutletContext} />
    </div>
  );
}

export interface SiteOutletContext {
  site: SiteDto;
}
