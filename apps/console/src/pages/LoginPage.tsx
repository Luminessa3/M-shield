import { Alert, App as AntdApp, Button, Form, Input, Typography } from 'antd';
import { LockOutlined, MailOutlined } from '@ant-design/icons';
import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ApiError } from '../api/client';
import { useAuthSettings, useLogin, useSession } from '../api/queries';
import { SelfCaptcha } from '../components/SelfCaptcha';
import { AuthCard } from './auth/AuthCard';
import { authErrorText } from './auth/authErrors';
import { useT } from '../i18n';

interface LoginForm {
  email: string;
  password: string;
}

/** 上一个页面可以留在这条地址上的话（react-router 的 location.state）。 */
interface LoginLocationState {
  /** 已经登录的人送回原来的页面。 */
  from?: string;
  /** 提示，比如「密码已重置」。显示在表单上方。 */
  notice?: string;
  /** 找回密码之后回来时，把邮箱预先填好。 */
  email?: string;
}

export function LoginPage() {
  const t = useT();
  const login = useLogin();
  const session = useSession();
  const settings = useAuthSettings();
  const navigate = useNavigate();
  const location = useLocation();
  const { message } = AntdApp.useApp();

  const state = (location.state ?? null) as LoginLocationState | null;
  // 已经登录的直接送回原来的页面。
  const from = state?.from ?? '/';
  useEffect(() => {
    if (session.data) navigate(from, { replace: true });
  }, [session.data, from, navigate]);

  // 「注册」只在服务端明确说开放注册时显示；「忘记密码」只要拿到了设置就显示。
  // 设置接口报错或 404（旧版本的控制面）时两个都不显示，登录本身不受影响。
  const registrationOpen = settings.data?.registrationOpen === true;
  const canRegisterOrReset = settings.data !== undefined;
  // 控制台自己启用了人机验证时，设置接口里带着 siteKey：一进来就把组件渲染出来，不再等「连错几次」。
  const selfCaptcha = settings.data?.selfCaptcha ?? null;
  const [captchaToken, setCaptchaToken] = useState('');
  /** 每加一就清掉组件里的勾（服务端说凭证不能用时用）。 */
  const [captchaReset, setCaptchaReset] = useState(0);
  const [captchaHint, setCaptchaHint] = useState<string | null>(null);

  const onFinish = (values: LoginForm) => {
    setCaptchaHint(null);
    login.mutate(
      { email: values.email.trim(), password: values.password, ...(captchaToken ? { captcha: captchaToken } : {}) },
      {
        onSuccess: () => navigate(from, { replace: true }),
        onError: (err) => {
          const code = err instanceof ApiError ? err.code : undefined;
          // 凭证被服务端拒了（没带、过期、已经用过）：清掉重来，别让人拿着一个已经作废的凭证反复点。
          if (code === 'CAPTCHA_REQUIRED' || code === 'CAPTCHA_INVALID') {
            setCaptchaToken('');
            setCaptchaReset((n) => n + 1);
            setCaptchaHint(code === 'CAPTCHA_REQUIRED' ? t('请先完成下面的人机验证') : t('人机验证没有通过，请重新验证'));
            return;
          }
          // 账号被停用时服务端回 403 ACCOUNT_DISABLED，这里给一句明确的提示；其它情况用服务端自己的说明。
          message.error(authErrorText(err, t));
        },
      },
    );
  };

  return (
    <AuthCard>
      {state?.notice ? <Alert type="success" showIcon message={state.notice} style={{ marginBottom: 16 }} /> : null}
      <Form<LoginForm> layout="vertical" onFinish={onFinish} requiredMark={false} initialValues={{ email: state?.email ?? '', password: '' }}>
        <Form.Item name="email" label={t('邮箱')} rules={[{ required: true, whitespace: true, message: t('请输入邮箱') }]}>
          <Input prefix={<MailOutlined />} placeholder="you@example.com" autoComplete="username" autoFocus />
        </Form.Item>
        <Form.Item name="password" label={t('密码')} rules={[{ required: true, message: t('请输入密码') }]}>
          <Input.Password prefix={<LockOutlined />} placeholder={t('密码')} autoComplete="current-password" />
        </Form.Item>
        {selfCaptcha ? (
          <Form.Item label={t('人机验证')} style={{ marginBottom: 12 }}>
            <SelfCaptcha config={selfCaptcha} resetKey={captchaReset} onToken={setCaptchaToken} />
            {captchaHint ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {captchaHint}
              </Typography.Text>
            ) : null}
          </Form.Item>
        ) : null}
        {/* 按钮一直可点：组件加载失败、或者服务端没配置时都能直接提交，拦人的事交给服务端。 */}
        <Button type="primary" htmlType="submit" block loading={login.isPending} style={{ marginTop: 4 }}>
          {t('登录')}
        </Button>
      </Form>
      {/* 固定高度：链接要等设置接口回来才出现，不留位置的话表单会往下跳一下。 */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', minHeight: 32, marginTop: 8 }}>
        {registrationOpen ? (
          <Button type="link" style={{ padding: 0 }} onClick={() => navigate('/register')}>
            {t('还没有账号？注册')}
          </Button>
        ) : (
          <span />
        )}
        {canRegisterOrReset ? (
          <Button type="link" style={{ padding: 0 }} onClick={() => navigate('/forgot-password')}>
            {t('忘记密码？')}
          </Button>
        ) : null}
      </div>
      {registrationOpen ? null : (
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
          {t('第一次使用？站长账号由控制面服务启动时创建：在')} <span className="mshield-mono">apps/api/.env</span> {t('里设置')}{' '}
          <span className="mshield-mono">MESHIELD_BOOTSTRAP_EMAIL</span> {t('和')} <span className="mshield-mono">MESHIELD_BOOTSTRAP_PASSWORD</span> {t('后重启服务。')}
        </Typography.Paragraph>
      )}
    </AuthCard>
  );
}
