import { Button, Result } from 'antd';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useSessionValue } from './SessionContext';

/**
 * 只有系统管理员能进的路由。用在已登录的布局里面，所以这里一定能拿到会话。
 * 界面拦一次是为了别让人点进去才看到一堆报错；真正的拦截在服务端。
 */
export function RequireAdmin({ children }: { children: ReactNode }) {
  const session = useSessionValue();
  const navigate = useNavigate();

  if (session.user.systemRole !== 'admin') {
    return (
      <div className="mshield-page">
        <Result
          status="403"
          title="需要系统管理员权限"
          subTitle="这个页面只对系统管理员开放。站点、策略和安全事件在自己账号里管理。"
          extra={
            <Button type="primary" onClick={() => navigate('/')}>
              回到总览
            </Button>
          }
        />
      </div>
    );
  }
  return <>{children}</>;
}
