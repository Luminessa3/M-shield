import { App as AntdApp, Button, Card, Form, InputNumber, Popconfirm, Space, Switch, Typography } from 'antd';
import { EyeInvisibleOutlined, EyeOutlined, ReloadOutlined } from '@ant-design/icons';
import { useState } from 'react';
import type { AdminSettingsDto } from '@mshield/protocol';
import { useAdminSettings, useAdminUpdateSettings } from '../../api/queries';
import { CenteredLoading, ErrorState } from '../../components/Page';
import { useT } from '../../i18n';
import { authErrorText } from '../auth/authErrors';

interface SettingsFormValues {
  registrationOpen: boolean;
  inviteRequired: boolean;
  defaultSiteLimit: number;
}

/** 邀请码默认遮住，旁边有按钮可以显示。它不是密钥，但也不该让旁边的人顺手抄走。 */
function SettingsForm({ initial }: { initial: AdminSettingsDto }) {
  const t = useT();
  const save = useAdminUpdateSettings();
  const { message } = AntdApp.useApp();
  const [form] = Form.useForm<SettingsFormValues>();
  const [showCode, setShowCode] = useState(false);
  const code = initial.inviteCode;

  const submit = (values: SettingsFormValues) => {
    save.mutate(
      { registrationOpen: values.registrationOpen, inviteRequired: values.inviteRequired, defaultSiteLimit: values.defaultSiteLimit },
      {
        onSuccess: () => message.success(t('已保存')),
        onError: (err) => message.error(authErrorText(err, t)),
      },
    );
  };

  /** 重新生成要连同三项设置一起提交（接口要求带全），所以先把表单里现在的值取出来。表单没填好时校验信息会自己标红。 */
  const rotate = () => {
    form
      .validateFields(['registrationOpen', 'inviteRequired', 'defaultSiteLimit'])
      .then((values) =>
        save.mutate(
          { registrationOpen: values.registrationOpen, inviteRequired: values.inviteRequired, defaultSiteLimit: values.defaultSiteLimit, rotateInviteCode: true },
          {
            onSuccess: () => message.success(code ? t('已生成新的邀请码，旧的立即作废') : t('已生成邀请码')),
            onError: (err) => message.error(authErrorText(err, t)),
          },
        ),
      )
      .catch(() => undefined);
  };

  return (
    <Form<SettingsFormValues>
      form={form}
      layout="vertical"
      requiredMark={false}
      initialValues={{ registrationOpen: initial.registrationOpen, inviteRequired: initial.inviteRequired, defaultSiteLimit: initial.defaultSiteLimit }}
      onFinish={submit}
      style={{ maxWidth: 520 }}
    >
      <Form.Item name="registrationOpen" label={t('开放注册')} valuePropName="checked" extra={t('关闭后不能自己注册，账号由系统管理员在「用户」里新建。')}>
        <Switch aria-label={t('开放注册')} />
      </Form.Item>
      <Form.Item name="inviteRequired" label={t('注册需要邀请码')} valuePropName="checked" extra={t('打开后，注册时要填邀请码。')}>
        <Switch aria-label={t('注册需要邀请码')} />
      </Form.Item>
      <Form.Item label={t('邀请码')} extra={t('用户注册时填这一串。重新生成后旧的立即作废。')}>
        <Space wrap>
          {code ? (
            <>
              <Typography.Text code className="mshield-mono" aria-label={showCode ? t('邀请码') : t('邀请码（已隐藏）')}>
                {showCode ? code : '•'.repeat(code.length)}
              </Typography.Text>
              <Button icon={showCode ? <EyeInvisibleOutlined /> : <EyeOutlined />} onClick={() => setShowCode((v) => !v)} aria-label={showCode ? t('隐藏邀请码') : t('显示邀请码')} />
              <Typography.Text copyable={{ text: code }} />
            </>
          ) : (
            <Typography.Text type="secondary">{t('还没有邀请码')}</Typography.Text>
          )}
          <Popconfirm
            title={code ? t('重新生成邀请码？') : t('生成邀请码？')}
            description={t('旧的邀请码（如果有）立即作废，已经发出去的都不能再用。会连同上面的设置一起保存。')}
            okText={t('生成')}
            okButtonProps={{ danger: true }}
            cancelText={t('取消')}
            onConfirm={rotate}
          >
            <Button icon={<ReloadOutlined />}>{code ? t('重新生成') : t('生成邀请码')}</Button>
          </Popconfirm>
        </Space>
      </Form.Item>
      <Form.Item
        name="defaultSiteLimit"
        label={t('默认站点上限')}
        rules={[{ required: true, message: t('请填写默认站点上限') }, { type: 'integer', min: 1, max: 1000, message: t('1 到 1000 的整数') }]}
        extra={t('默认给每个用户的站点上限（1 到 1000）。')}
      >
        <InputNumber min={1} max={1000} precision={0} style={{ width: 200 }} aria-label={t('默认站点上限')} />
      </Form.Item>
      <Button type="primary" htmlType="submit" loading={save.isPending}>
        {t('保存')}
      </Button>
    </Form>
  );
}

/** 系统管理 → 平台设置：开放注册、邀请码、默认站点上限。 */
export function AdminSettingsTab() {
  const t = useT();
  const settings = useAdminSettings();

  if (settings.isPending) {
    return (
      <Card size="small" title={t('平台设置')}>
        <CenteredLoading />
      </Card>
    );
  }
  if (settings.error || !settings.data) {
    return (
      <Card size="small" title={t('平台设置')}>
        <ErrorState title={t('平台设置加载失败')} detail={authErrorText(settings.error, t)} onRetry={() => void settings.refetch()} />
      </Card>
    );
  }

  // 每次重新拉回数据（保存之后）都按最新的值重建表单：未保存的修改不会和服务器上的值混在一起。
  return (
    <Card size="small" title={t('平台设置')}>
      <SettingsForm key={settings.dataUpdatedAt} initial={settings.data} />
    </Card>
  );
}
