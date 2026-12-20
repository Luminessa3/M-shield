import { Button, Card, Result } from 'antd';
import { useNavigate, useParams } from 'react-router';
import { SITE_TABS, sitePath } from '../../sites/siteNav';

const UPCOMING: Record<string, string> = {
  challenge: '挑战页的 Logo、文案、语言、主题色，以及「亲自试一次」。',
  captcha: 'sitekey 和密钥、接入代码、滑块、点字、图像九宫格。',
  realtime: '当前 QPS、拦截率、事件流，以及攻击进行中的提示。',
  alerts: 'Webhook 和邮件通知、触发阈值、历史告警。',
  settings: '删除站点、导出数据。',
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
