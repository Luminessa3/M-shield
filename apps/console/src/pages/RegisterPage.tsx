import { Alert, App as AntdApp, Button, Form, Input, Result, Space, Typography } from 'antd';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { RegisterBody } from '@mshield/protocol';
import { ApiError } from '../api/client';
import { useAuthSettings, useRegister, useRequestEmailCode } from '../api/queries';
import { CenteredLoading } from '../components/Page';
import { SelfCaptcha } from '../components/SelfCaptcha';
import { useCountdown } from '../hooks/useCountdown';
import { useT } from '../i18n';
import { AuthCard } from './auth/AuthCard';
import { authErrorText } from './auth/authErrors';
import { useLeaveIfLoggedIn } from './auth/useLeaveIfLoggedIn';

interface RegisterForm {
  email: string;
  accountName?: string;
  password: string;
  confirm: string;
  inviteCode?: string;
  code?: string;
}

/** 服务端没说多久能重发时，按 60 秒算。 */
const DEFAULT_RESEND_SECONDS = 60;

/**
 * 注册。要不要邀请码、要不要邮箱验证码，都由 /auth/settings 说了算；服务端没开放注册时这里不放表单，直接说明情况。
 * 接口的每一种报错都翻译成一句人话，不让人对着错误码发呆。
 */
export function RegisterPage() {
  const t = useT();
  const navigate = useNavigate();
  const session = useLeaveIfLoggedIn();
  const settings = useAuthSettings();
  const register = useRegister();
  const sendCode = useRequestEmailCode();
  const countdown = useCountdown();
  const { message } = AntdApp.useApp();
  const [form] = Form.useForm<RegisterForm>();
  const [formError, setFormError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  /** 已经发过一次：按钮文案从「发送验证码」变成「重新发送」。 */
  const [codeSent, setCodeSent] = useState(false);
  /** 发验证码的接口说这个服务不需要邮箱验证码时（邮件服务中途被关掉了），验证码就不用填了。 */
  const [codeOptional, setCodeOptional] = useState(false);
  // 控制台配置了人机验证时，注册页一进来就展示组件（和登录页同一套门槛）。
  const selfCaptcha = settings.data?.selfCaptcha ?? null;
  const [captchaToken, setCaptchaToken] = useState('');
  /** 每加一就清掉组件里的勾（服务端说凭证不能用时用）。 */
  const [captchaReset, setCaptchaReset] = useState(0);

  const inviteRequired = settings.data?.inviteRequired === true;
  const showCodeField = settings.data?.emailConfigured === true && !codeOptional;
  const settingsMissing = settings.error instanceof ApiError && settings.error.status === 404;

  const sendEmailCode = async (): Promise<void> => {
    setCodeError(null);
    try {
      // 先验邀请码再发信，和服务端一个顺序：没资格注册的人不给发。所以要求邀请码时，它没填就不发。
      const values = await form.validateFields(inviteRequired ? ['email', 'inviteCode'] : ['email']);
      const email = values.email.trim();
      const res = await sendCode.mutateAsync({ email, purpose: 'register', ...(inviteRequired ? { inviteCode: (values.inviteCode ?? '').trim() } : {}) });
      countdown.start(res.resendAfterSec > 0 ? res.resendAfterSec : DEFAULT_RESEND_SECONDS);
      setCodeSent(true);
      setCodeOptional(!res.emailRequired);
      message.success(res.emailRequired ? t('验证码已发送到 {email}', { email }) : t('这个服务不需要邮箱验证码，直接注册即可'));
    } catch (err) {
      // 表单没填好时字段下面已经标红了，这里只管接口报的错。
      if (err instanceof ApiError) setCodeError(authErrorText(err, t));
    }
  };

  const submit = (values: RegisterForm) => {
    setFormError(null);
    // 只传这个服务真正要的字段：不要邀请码就不带邀请码，不发邮件就不带验证码。
    const accountName = values.accountName?.trim();
    const body: RegisterBody & { captcha?: string } = {
      email: values.email.trim(),
      password: values.password,
      ...(accountName ? { accountName } : {}),
      ...(inviteRequired ? { inviteCode: (values.inviteCode ?? '').trim() } : {}),
      ...(showCodeField ? { code: (values.code ?? '').trim() } : {}),
      ...(captchaToken ? { captcha: captchaToken } : {}),
    };
    register.mutate(body, {
      onSuccess: () => {
        message.success(t('注册成功'));
        navigate('/', { replace: true });
      },
      onError: (err) => {
        const code = err instanceof ApiError ? err.code : undefined;
        // 凭证被服务端拒了（没带、过期、已经用过）：清掉重来，这次提交的失败原因照常显示在表单上方。
        if (code === 'CAPTCHA_REQUIRED' || code === 'CAPTCHA_INVALID') {
          setCaptchaToken('');
          setCaptchaReset((n) => n + 1);
        }
        setFormError(authErrorText(err, t));
      },
    });
  };

  return (
    <AuthCard width={440}>
      {session.isPending || settings.isPending ? (
        <CenteredLoading />
      ) : settings.error || !settings.data ? (
        <Result
          status="warning"
          title={t('暂时不能注册')}
          subTitle={settingsMissing ? t('这个控制面没有开放注册功能。') : authErrorText(settings.error, t)}
          extra={
            <Space>
              {settingsMissing ? null : <Button onClick={() => void settings.refetch()}>{t('重试')}</Button>}
              <Button type="primary" onClick={() => navigate('/login')}>
                {t('回登录页')}
              </Button>
            </Space>
          }
        />
      ) : !settings.data.registrationOpen ? (
        <Result
          status="info"
          title={t('现在没有开放注册')}
          subTitle={t('请用已有的账号登录。需要新账号的话，请联系系统管理员。')}
          extra={
            <Button type="primary" onClick={() => navigate('/login')}>
              {t('回登录页')}
            </Button>
          }
        />
      ) : (
        <>
          <Typography.Title level={5} style={{ marginTop: 0, marginBottom: 16 }}>
            {t('注册')}
          </Typography.Title>
          {formError ? (
            <Alert type="error" showIcon message={formError} style={{ marginBottom: 16 }} role="alert" />
          ) : null}
          <Form<RegisterForm> form={form} layout="vertical" requiredMark={false} onFinish={submit}>
            <Form.Item name="email" label={t('邮箱')} rules={[{ required: true, whitespace: true, message: t('请输入邮箱') }, { type: 'email', message: t('邮箱格式不对') }]} extra={t('用来登录，也是找回密码的凭据。')}>
              <Input autoComplete="username" autoFocus maxLength={254} />
            </Form.Item>
            <Form.Item name="accountName" label={t('账号名（可选）')} rules={[{ max: 64, message: t('最多 64 个字符') }]} extra={t('一个账号就是一个工作区，站点都建在它下面。不填就用邮箱 @ 前面的部分。')}>
              <Input autoComplete="organization" maxLength={64} />
            </Form.Item>
            <Form.Item name="password" label={t('密码')} hasFeedback rules={[{ required: true, message: t('请输入密码') }, { min: 8, message: t('至少 8 位') }, { max: 200, message: t('最多 200 位') }]}>
              <Input.Password autoComplete="new-password" maxLength={200} />
            </Form.Item>
            <Form.Item
              name="confirm"
              label={t('再输一次密码')}
              dependencies={['password']}
              hasFeedback
              rules={[
                { required: true, message: t('请再输一次密码') },
                ({ getFieldValue }) => ({
                  validator: (_, value: string | undefined) => (!value || getFieldValue('password') === value ? Promise.resolve() : Promise.reject(new Error(t('两次输入的密码不一样')))),
                }),
              ]}
            >
              <Input.Password autoComplete="new-password" maxLength={200} />
            </Form.Item>
            {inviteRequired ? (
              <Form.Item name="inviteCode" label={t('邀请码')} rules={[{ required: true, whitespace: true, message: t('请输入邀请码') }]}>
                <Input autoComplete="off" maxLength={64} />
              </Form.Item>
            ) : null}
            {showCodeField ? (
              // 输入框和「发送验证码」并排。里面那一项是 noStyle 的，它的校验提示和接口报错都显示在这一项下面。
              <Form.Item label={t('邮箱验证码')} required validateStatus={codeError ? 'error' : undefined} help={codeError ?? undefined} style={{ marginBottom: 24 }}>
                <Space.Compact style={{ width: '100%' }}>
                  <Form.Item name="code" noStyle rules={[{ required: true, whitespace: true, message: t('请输入邮箱验证码') }, { min: 4, max: 12, message: t('验证码是 4 到 12 个字符') }]}>
                    <Input autoComplete="one-time-code" placeholder={t('邮件里的验证码')} maxLength={12} />
                  </Form.Item>
                  <Button onClick={() => void sendEmailCode()} loading={sendCode.isPending} disabled={countdown.left > 0} style={{ width: 136 }}>
                    {countdown.left > 0 ? t('{n} 秒后重发', { n: countdown.left }) : codeSent ? t('重新发送') : t('发送验证码')}
                  </Button>
                </Space.Compact>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {t('收不到邮件？联系房东：')}<a href="mailto:admin@sam03.org">admin@sam03.org</a>
                </Typography.Text>
              </Form.Item>
            ) : null}
            {selfCaptcha ? (
              <Form.Item label={t('人机验证')} style={{ marginBottom: 24 }}>
                <SelfCaptcha config={selfCaptcha} resetKey={captchaReset} onToken={setCaptchaToken} />
              </Form.Item>
            ) : null}
            <Button type="primary" htmlType="submit" block loading={register.isPending} style={{ marginTop: showCodeField ? 0 : 4 }}>
              {t('注册')}
            </Button>
          </Form>
          <div style={{ textAlign: 'center', marginTop: 12 }}>
            {t('已经有账号？')}{' '}
            <Button type="link" style={{ padding: 0 }} onClick={() => navigate('/login')}>
              {t('去登录')}
            </Button>
          </div>
        </>
      )}
    </AuthCard>
  );
}
