import { Alert, App as AntdApp, Button, Form, Input, Typography } from 'antd';
import { LockOutlined, MailOutlined } from '@ant-design/icons';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ApiError } from '../api/client';
import { useAuthSettings, useLogin, useSession } from '../api/queries';
import { AuthCard } from './auth/AuthCard';
import { authErrorText } from './auth/authErrors';

/** 人机验证组件暴露到 window 上的接口（apps/sdk 的 captcha.js）。 */
interface MsCaptchaSdk {
  render(el: HTMLElement, options: { sitekey: string; callback?: (token: string) => void; 'error-callback'?: (code: string) => void }): string | null;
  getResponse(id: string): string | undefined;
  reset(id: string): void;
}
declare global {
  interface Window {
    mshieldCaptcha?: MsCaptchaSdk;
  }
}

const CAPTCHA_SCRIPT_ID = 'mshield-self-captcha';

/** 动态加载组件脚本（只加载一次）。 */
function loadCaptchaScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.getElementById(CAPTCHA_SCRIPT_ID) as HTMLScriptElement | null;
    if (existing) {
      if (window.mshieldCaptcha) resolve();
      else existing.addEventListener('load', () => resolve(), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.id = CAPTCHA_SCRIPT_ID;
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('人机验证脚本没有加载出来'));
    document.head.append(script);
  });
}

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
  // 控制台自己的登录保护：服务端在「失败到门槛」时回 CAPTCHA_REQUIRED，这里把组件亮出来。
  const selfCaptcha = settings.data?.selfCaptcha ?? null;
  const [captchaNeeded, setCaptchaNeeded] = useState(false);
  const [captchaToken, setCaptchaToken] = useState('');
  const [captchaHint, setCaptchaHint] = useState<string | null>(null);
  const captchaHost = useRef<HTMLDivElement | null>(null);
  const captchaWidget = useRef<string | null>(null);

  useEffect(() => {
    if (!captchaNeeded || !selfCaptcha || !captchaHost.current || captchaWidget.current) return;
    let cancelled = false;
    loadCaptchaScript(selfCaptcha.script)
      .then(() => {
        if (cancelled || !captchaHost.current || !window.mshieldCaptcha) return;
        captchaWidget.current = window.mshieldCaptcha.render(captchaHost.current, {
          sitekey: selfCaptcha.sitekey,
          callback: (token) => {
            setCaptchaToken(token);
            setCaptchaHint(null);
          },
          'error-callback': () => setCaptchaHint('验证没有通过，请重新验证'),
        });
      })
      .catch(() => {
        if (!cancelled) setCaptchaHint('人机验证组件没有加载出来，请刷新页面重试');
      });
    return () => {
      cancelled = true;
    };
  }, [captchaNeeded, selfCaptcha]);

  const onFinish = (values: LoginForm) => {
    login.mutate(
      { email: values.email.trim(), password: values.password, ...(captchaNeeded && captchaToken ? { captcha: captchaToken } : {}) },
      {
        onSuccess: () => navigate(from, { replace: true }),
        onError: (err) => {
          const code = err instanceof ApiError ? err.code : undefined;
          // 失败次数到门槛了：不弹错误，直接把组件亮出来；上一次的凭证不能用就重置它。
          if (code === 'CAPTCHA_REQUIRED' || code === 'CAPTCHA_INVALID') {
            setCaptchaNeeded(true);
            if (code === 'CAPTCHA_INVALID') {
              setCaptchaToken('');
              if (captchaWidget.current) window.mshieldCaptcha?.reset(captchaWidget.current);
              setCaptchaHint('验证没有通过，请重新验证');
            } else {
              setCaptchaHint('登录失败次数较多，请先完成下面的验证');
            }
            return;
          }
          // 账号被停用时服务端回 403 ACCOUNT_DISABLED，这里给一句明确的中文；其它情况用服务端自己的说明。
          message.error(authErrorText(err));
        },
      },
    );
  };

  return (
    <AuthCard>
      {state?.notice ? <Alert type="success" showIcon message={state.notice} style={{ marginBottom: 16 }} /> : null}
      <Form<LoginForm> layout="vertical" onFinish={onFinish} requiredMark={false} initialValues={{ email: state?.email ?? '', password: '' }}>
        <Form.Item name="email" label="邮箱" rules={[{ required: true, whitespace: true, message: '请输入邮箱' }]}>
          <Input prefix={<MailOutlined />} placeholder="you@example.com" autoComplete="username" autoFocus />
        </Form.Item>
        <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
          <Input.Password prefix={<LockOutlined />} placeholder="密码" autoComplete="current-password" />
        </Form.Item>
        {captchaNeeded ? (
          <Form.Item label="人机验证" style={{ marginBottom: 12 }}>
            <div ref={captchaHost} />
            {captchaHint ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {captchaHint}
              </Typography.Text>
            ) : null}
          </Form.Item>
        ) : null}
        <Button type="primary" htmlType="submit" block loading={login.isPending} disabled={captchaNeeded && !captchaToken} style={{ marginTop: 4 }}>
          登录
        </Button>
      </Form>
      {/* 固定高度：链接要等设置接口回来才出现，不留位置的话表单会往下跳一下。 */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', minHeight: 32, marginTop: 8 }}>
        {registrationOpen ? (
          <Button type="link" style={{ padding: 0 }} onClick={() => navigate('/register')}>
            还没有账号？注册
          </Button>
        ) : (
          <span />
        )}
        {canRegisterOrReset ? (
          <Button type="link" style={{ padding: 0 }} onClick={() => navigate('/forgot-password')}>
            忘记密码？
          </Button>
        ) : null}
      </div>
      {registrationOpen ? null : (
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
          第一次使用？站长账号由控制面服务启动时创建：在 <span className="mshield-mono">apps/api/.env</span> 里设置{' '}
          <span className="mshield-mono">MESHIELD_BOOTSTRAP_EMAIL</span> 和 <span className="mshield-mono">MESHIELD_BOOTSTRAP_PASSWORD</span> 后重启服务。
        </Typography.Paragraph>
      )}
    </AuthCard>
  );
}
