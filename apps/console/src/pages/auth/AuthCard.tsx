import { Card } from 'antd';
import type { ReactNode } from 'react';
import { BrandMark } from '../../components/BrandMark';
import { LocaleSelectFloat } from '../../components/LocaleSelect';
import { useT } from '../../i18n';

/**
 * 登录、注册、找回密码三个页面共用的外框：居中的一张卡，顶上是品牌。
 * 抽出来是为了三个页面的观感和尺寸完全一致。
 *
 * 语言开关放在右上角：这三个页面还没有顶栏，但访客可能看不懂默认语言，
 * 得在填表之前就能换（换完不刷新页面，已经填的内容还在）。
 */
export function AuthCard({ children, width = 384 }: { children: ReactNode; width?: number }) {
  const t = useT();
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24 }}>
      <LocaleSelectFloat />
      <Card style={{ width, maxWidth: '100%' }} styles={{ body: { padding: '32px 32px 24px' } }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 20 }}>
          <BrandMark size={38} />
          <div>
            <div style={{ fontWeight: 700, fontSize: 17 }}>{t('M-Shield 控制台')}</div>
            <div style={{ fontSize: 12, opacity: 0.55 }}>{t('网站防 CC 盾与人机验证')}</div>
          </div>
        </div>
        {children}
      </Card>
    </div>
  );
}
