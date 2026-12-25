import { Button, Card, Result } from 'antd';
import { useNavigate, useParams } from 'react-router';
import { useT } from '../../i18n';
import { SITE_TABS, sitePath } from '../../sites/siteNav';

/** 还没开发的页面的说明。key 是页面标识，值是中文原文（也就是翻译 key）。 */
const UPCOMING: Record<string, string> = {
  alerts: 'Webhook 和邮件通知、触发阈值、历史告警。',
};

/** 直接输入地址进入还没开发的页面时看到的说明。不放空壳，如实告诉还差什么。 */
export function SiteTabPage() {
  const t = useT();
  const { siteId = '', tab = '' } = useParams();
  const navigate = useNavigate();
  const def = SITE_TABS.find((entry) => entry.path === tab);
  if (!def) {
    return (
      <Card>
        <Result status="404" title={t('没有这个页面')} extra={<Button onClick={() => navigate(sitePath(siteId))}>{t('回到站点概览')}</Button>} />
      </Card>
    );
  }
  const upcoming = UPCOMING[def.key];
  return (
    <Card>
      <Result
        status="info"
        title={t('「{name}」还在开发', { name: t(def.label) })}
        subTitle={t('计划在 {stage} 阶段交付：{what}', { stage: def.stage ?? t('后续'), what: upcoming === undefined ? '' : t(upcoming) })}
        extra={
          <Button type="primary" onClick={() => navigate(sitePath(siteId))}>
            {t('回到概览')}
          </Button>
        }
      />
    </Card>
  );
}
