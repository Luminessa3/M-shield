import { Button, Card, Result } from 'antd';
import { useNavigate, useParams } from 'react-router';
import { SITE_TABS, sitePath } from '../../sites/siteNav';

const UPCOMING: Record<string, string> = {
  alerts: 'Webhook 和邮件通知、触发阈值、历史告警。',
};

/** 直接输入地址进入还没开发的页面时看到的说明。不放空壳，如实告诉还差什么。 */
export function SiteTabPage() {
  const { siteId = '', tab = '' } = useParams();
  const navigate = useNavigate();
  const def = SITE_TABS.find((t) => t.path === tab);
  if (!def) {
    return (
      <Card>
        <Result status="404" title="没有这个页面" extra={<Button onClick={() => navigate(sitePath(siteId))}>回到站点概览</Button>} />
      </Card>
    );
  }
  return (
    <Card>
      <Result
        status="info"
        title={`「${def.label}」还在开发`}
        subTitle={`计划在 ${def.stage ?? '后续'} 阶段交付：${UPCOMING[def.key] ?? ''}`}
        extra={
          <Button type="primary" onClick={() => navigate(sitePath(siteId))}>
            回到概览
          </Button>
        }
      />
    </Card>
  );
}
