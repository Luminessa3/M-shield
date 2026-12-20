import { App as AntdApp, Button, Card, Form, Input, Typography } from 'antd';
import { LockOutlined, MailOutlined } from '@ant-design/icons';
import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { errorMessage } from '../api/client';
import { useLogin, useSession } from '../api/queries';

interface LoginForm {
  email: string;
  password: string;
}

export function LoginPage() {
  const login = useLogin();
  const session = useSession();
  const navigate = useNavigate();
  const location = useLocation();
  const { message } = AntdApp.useApp();

  // 已经登录的直接送回原来的页面。
  const from = (location.state as { from?: string } | null)?.from ?? '/';
  useEffect(() => {
    if (session.data) navigate(from, { replace: true });
  }, [session.data, from, navigate]);

  const onFinish = (values: LoginForm) => {
    login.mutate(
      { email: values.email.trim(), password: values.password },
      {
        onSuccess: () => navigate(from, { replace: true }),
        onError: (err) => message.error(errorMessage(err)),
      },
    );
  };

  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24 }}>
      <Card style={{ width: 384, maxWidth: '100%' }} styles={{ body: { padding: '32px 32px 24px' } }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 20 }}>
          <div style={{ width: 38, height: 38, borderRadius: 11, background: '#3b6cf6', display: 'grid', placeItems: 'center', color: '#fff', fontWeight: 700, fontSize: 18 }}>M</div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 17 }}>M-Shield 控制台</div>
            <div style={{ fontSize: 12, opacity: 0.55 }}>网站防 CC 盾与人机验证</div>
          </div>
        </div>
        <Form<LoginForm> layout="vertical" onFinish={onFinish} requiredMark={false} initialValues={{ email: '', password: '' }}>
          <Form.Item name="email" label="邮箱" rules={[{ required: true, message: '请输入邮箱' }]}>
            <Input prefix={<MailOutlined />} placeholder="you@example.com" autoComplete="username" autoFocus />
          </Form.Item>
          <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
            <Input.Password prefix={<LockOutlined />} placeholder="密码" autoComplete="current-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={login.isPending} style={{ marginTop: 4 }}>
            登录
          </Button>
        </Form>
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 20, marginBottom: 0 }}>
          第一次使用？站长账号由控制面服务启动时创建：在 <span className="mshield-mono">apps/api/.env</span> 里设置{' '}
          <span className="mshield-mono">MESHIELD_BOOTSTRAP_EMAIL</span> 和 <span className="mshield-mono">MESHIELD_BOOTSTRAP_PASSWORD</span> 后重启服务。
        </Typography.Paragraph>
      </Card>
    </div>
  );
}
