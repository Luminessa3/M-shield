import { Card } from 'antd';
import type { ReactNode } from 'react';

/**
 * 登录、注册、找回密码三个页面共用的外框：居中的一张卡，顶上是品牌。
 * 抽出来是为了三个页面的观感和尺寸完全一致。
 */
export function AuthCard({ children, width = 384 }: { children: ReactNode; width?: number }) {
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24 }}>
      <Card style={{ width, maxWidth: '100%' }} styles={{ body: { padding: '32px 32px 24px' } }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 20 }}>
          <div style={{ width: 38, height: 38, borderRadius: 11, background: '#3b6cf6', display: 'grid', placeItems: 'center', color: '#fff', fontWeight: 700, fontSize: 18 }}>M</div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 17 }}>M-Shield 控制台</div>
            <div style={{ fontSize: 12, opacity: 0.55 }}>网站防 CC 盾与人机验证</div>
          </div>
        </div>
        {children}
      </Card>
    </div>
  );
}
