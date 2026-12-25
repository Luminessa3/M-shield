import { Alert, App as AntdApp, Button, Form, Input, Result, Space, Typography } from 'antd';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { ResetPasswordBody } from '@mshield/protocol';
import { ApiError } from '../api/client';
import { useAuthSettings, useForgotPassword, useResetPassword } from '../api/queries';
import { CenteredLoading } from '../components/Page';
import { useCountdown } from '../hooks/useCountdown';
import { useT } from '../i18n';
import { AuthCard } from './auth/AuthCard';
import { authErrorText } from './auth/authErrors';
import { useLeaveIfLoggedIn } from './auth/useLeaveIfLoggedIn';

interface ResetForm {
  email: string;
  code: string;
  password: string;
  confirm: string;
}

/** 多久之后才能重新发一次。发验证码的接口不告诉前端这个数，按服务端的规矩（60 秒）算。 */
const DEFAULT_RESEND_SECONDS = 60;

/**
 * 找回密码：邮箱 → 发验证码 → 输入验证码和新密码 → 回登录页。
 * 两步放在同一张卡里：第二步还能重新发送，不用退回去重填邮箱。
 */
export function ForgotPasswordPage() {
  const t = useT();
  const navigate = useNavigate();
  const session = useLeaveIfLoggedIn();
  const settings = useAuthSettings();
  const forgot = useForgotPassword();
  const reset = useResetPassword();
  const countdown = useCountdown();
  const { message } = AntdApp.useApp();
  const [form] = Form.useForm<ResetForm>();
  const [step, setStep] = useState<'email' | 'reset'>('email');
  /** 已经发过验证码的邮箱。第二步提交和重新发送都用它，不允许在第二步悄悄换成别的邮箱。 */
  const [sentTo, setSentTo] = useState('');
  const [error, setError] = useState<string | null>(null);

  const settingsMissing = settings.error instanceof ApiError && settings.error.status === 404;

  /**
   * 请服务端给这个邮箱发验证码。发得出发不出，服务端对外都回 ok（只有限速回 429）：这样这个页面就没法被拿来
   * 试出哪些邮箱注册过。所以这里成功和「邮箱其实没注册」是同一条路，页面上的说法也是同一句。
   */
  const requestCode = async (email: string): Promise<void> => {
    try {
      await forgot.mutateAsync({ email });
      countdown.start(DEFAULT_RESEND_SECONDS);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        // 刚发过。服务端说了还要等几秒，照它说的等。
        const wait = Number(/(\d+)\s*秒/.exec(err.message)?.[1]);
        countdown.start(Number.isFinite(wait) && wait > 0 ? wait : DEFAULT_RESEND_SECONDS);
      }
      throw err;
    }
  };

  const send = async (): Promise<void> => {
    setError(null);
    try {
      const { email } = await form.validateFields(['email']);
      const target = email.trim();
      await requestCode(target);
      setSentTo(target);
      setStep('reset');
    } catch (err) {
      // 邮箱没填好时字段下面已经标红了，这里只管接口报的错。
      if (err instanceof ApiError) setError(authErrorText(err, t));
    }
  };

  const resend = async (): Promise<void> => {
    setError(null);
    try {
      await requestCode(sentTo);
    } catch (err) {
      if (err instanceof ApiError) setError(authErrorText(err, t));
    }
  };

  const submit = (values: ResetForm) => {
    setError(null);
    const body: ResetPasswordBody = { email: sentTo, code: values.code.trim(), newPassword: values.password };
    reset.mutate(body, {
      onSuccess: () => {
        // 把提示和邮箱留给登录页：登录页会显示这句提示，并把邮箱预先填好。
        navigate('/login', { replace: true, state: { notice: t('密码已重置，请用新密码登录。'), email: sentTo } });
      },
      onError: (err) => setError(authErrorText(err, t)),
    });
  };

  return (
    <AuthCard width={440}>
      {session.isPending || settings.isPending ? (
        <CenteredLoading />
      ) : settings.error || !settings.data ? (
        <Result
          status="warning"
          title={t('暂时无法找回密码')}
          subTitle={settingsMissing ? t('这个控制面没有找回密码功能。') : authErrorText(settings.error, t)}
          extra={
            <Space>
              {settingsMissing ? null : <Button onClick={() => void settings.refetch()}>{t('重试')}</Button>}
              <Button type="primary" onClick={() => navigate('/login')}>
                {t('回登录页')}
              </Button>
            </Space>
          }
        />
      ) : !settings.data.emailConfigured ? (
        <Result
          status="info"
          title={t('找回密码要用邮件服务')}
          subTitle={t('邮件服务未启用，请联系系统管理员重置密码。')}
          extra={
            <Button type="primary" onClick={() => navigate('/login')}>
              {t('回登录页')}
            </Button>
          }
        />
      ) : (
        <>
          <Typography.Title level={5} style={{ marginTop: 0, marginBottom: 16 }}>
            {t('找回密码')}
          </Typography.Title>
          {error ? (
            <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} role="alert" />
          ) : null}
          {step === 'reset' ? (
            // 不管邮箱有没有注册都显示这句。服务端对这两种情况的响应是一样的，见 requestCode。
            <Alert
              type="success"
              showIcon
              message={t('如果邮箱已注册，验证码已发送')}
              description={t('请查收发送到 {email} 的邮件（也看一下垃圾邮件）。一直收不到就联系房东：admin@sam03.org。', { email: sentTo })}
              style={{ marginBottom: 16 }}
            />
          ) : null}

          <Form<ResetForm> form={form} layout="vertical" requiredMark={false} onFinish={(values) => (step === 'email' ? void send() : submit(values))}>
            {step === 'email' ? (
              <>
                <Form.Item name="email" label={t('邮箱')} rules={[{ required: true, whitespace: true, message: t('请输入邮箱') }, { type: 'email', message: t('邮箱格式不对') }]} extra={t('填注册时用的邮箱。')}>
                  <Input autoComplete="username" autoFocus maxLength={254} />
                </Form.Item>
                <Button type="primary" htmlType="submit" block loading={forgot.isPending}>
                  {t('发送验证码')}
                </Button>
                <Typography.Text type="secondary" style={{ display: 'block', marginTop: 10, fontSize: 12 }}>
                  {t('收不到邮件？联系房东：')}<a href="mailto:admin@sam03.org">admin@sam03.org</a>
                </Typography.Text>
              </>
            ) : (
              <>
                <div style={{ marginBottom: 16 }}>
                  {t('邮箱')} <span className="mshield-mono">{sentTo}</span>
                  <Button type="link" size="small" style={{ padding: 0, marginInlineStart: 8 }} onClick={() => setStep('email')}>
                    {t('换一个邮箱')}
                  </Button>
                </div>
                <Form.Item label={t('邮箱验证码')} required style={{ marginBottom: 24 }}>
                  <Space.Compact style={{ width: '100%' }}>
                    <Form.Item name="code" noStyle rules={[{ required: true, whitespace: true, message: t('请输入邮箱验证码') }, { min: 4, max: 12, message: t('验证码是 4 到 12 个字符') }]}>
                      <Input autoComplete="one-time-code" placeholder={t('邮件里的验证码')} autoFocus maxLength={12} />
                    </Form.Item>
                    <Button onClick={() => void resend()} loading={forgot.isPending} disabled={countdown.left > 0} style={{ width: 136 }}>
                      {countdown.left > 0 ? t('{n} 秒后重发', { n: countdown.left }) : t('重新发送')}
                    </Button>
                  </Space.Compact>
                </Form.Item>
                <Form.Item name="password" label={t('新密码')} hasFeedback rules={[{ required: true, message: t('请输入新密码') }, { min: 8, message: t('至少 8 位') }, { max: 200, message: t('最多 200 位') }]}>
                  <Input.Password autoComplete="new-password" maxLength={200} />
                </Form.Item>
                <Form.Item
                  name="confirm"
                  label={t('再输一次新密码')}
                  dependencies={['password']}
                  hasFeedback
                  rules={[
                    { required: true, message: t('请再输一次新密码') },
                    ({ getFieldValue }) => ({
                      validator: (_, value: string | undefined) => (!value || getFieldValue('password') === value ? Promise.resolve() : Promise.reject(new Error(t('两次输入的密码不一样')))),
                    }),
                  ]}
                >
                  <Input.Password autoComplete="new-password" maxLength={200} />
                </Form.Item>
                <Button type="primary" htmlType="submit" block loading={reset.isPending}>
                  {t('重置密码')}
                </Button>
              </>
            )}
          </Form>
          <div style={{ textAlign: 'center', marginTop: 12 }}>
            {t('想起密码了？')}{' '}
            <Button type="link" style={{ padding: 0 }} onClick={() => navigate('/login')}>
              {t('回登录页')}
            </Button>
          </div>
        </>
      )}
    </AuthCard>
  );
}
