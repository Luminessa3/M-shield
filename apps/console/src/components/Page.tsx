import { Result, Button, Typography } from 'antd';
import { isRouteErrorResponse, useNavigate, useRouteError } from 'react-router';
import type { ReactNode } from 'react';

/** 每个页面顶部的标题区。 */
export function PageHeader({ title, desc, extra }: { title: ReactNode; desc?: ReactNode; extra?: ReactNode }) {
  return (
    <div className="mshield-page-head">
      <div style={{ minWidth: 0 }}>
        <h1 className="mshield-page-title">{title}</h1>
        {desc ? <p className="mshield-page-desc">{desc}</p> : null}
      </div>
      {extra ? <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>{extra}</div> : null}
    </div>
  );
}

/** 整页的错误提示，带返回和重试。 */
export function ErrorState({ title = '页面出错了', detail, onRetry }: { title?: string; detail?: ReactNode; onRetry?: () => void }) {
  const navigate = useNavigate();
  return (
    <Result
      status="error"
      title={title}
      subTitle={
        <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
          {detail}
        </Typography.Paragraph>
      }
      extra={[
        onRetry ? (
          <Button key="retry" type="primary" onClick={onRetry}>
            重试
          </Button>
        ) : null,
        <Button key="back" onClick={() => navigate('/')}>
          回到总览
        </Button>,
      ]}
    />
  );
}

/** 路由级的兜底：组件渲染抛错时显示。 */
export function RouteError() {
  const navigate = useNavigate();
  const error = useRouteError();
  const detail = isRouteErrorResponse(error) ? `${error.status} ${error.statusText}` : error instanceof Error ? error.message : '未知错误';
  return <ErrorState detail={detail} onRetry={() => navigate(0)} />;
}

/** 居中的加载提示。 */
export function CenteredLoading({ tip = '正在加载…' }: { tip?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: 240 }}>
      <span style={{ opacity: 0.6 }}>{tip}</span>
    </div>
  );
}

export function NotFoundSite() {
  return <ErrorState title="找不到这个站点" detail="它可能已经被删除，或者不属于当前账号。" onRetry={() => undefined} />;
}
