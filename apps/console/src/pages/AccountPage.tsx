import { Alert, App as AntdApp, Button, Card, Descriptions, Empty, Form, Input, Modal, Popconfirm, Space, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { SessionItemDto, UserRole } from '@mshield/protocol';
import { useSessionValue } from '../auth/SessionContext';
import { ApiError } from '../api/client';
import { useAccountSessions, useChangePassword, useDeleteAccount, useLogoutOthers, useRevokeSession, useUpdateAccount } from '../api/queries';
import { PageHeader } from '../components/Page';
import { fmtFullDateTime, fmtRelative } from '../components/fmt';
import { authErrorText } from './auth/authErrors';

const ROLE_LABEL: Record<UserRole, string> = { owner: '所有者', admin: '管理员', member: '成员' };

interface PasswordForm {
  currentPassword: string;
  newPassword: string;
  confirm: string;
}

/** 两次密码要一致的校验。 */
const sameAs =
  (other: string) =>
  ({ getFieldValue }: { getFieldValue: (name: string) => unknown }): { validator: (_: unknown, value: string | undefined) => Promise<void> } => ({
    validator: (_, value) => (!value || getFieldValue(other) === value ? Promise.resolve() : Promise.reject(new Error('两次输入的密码不一样'))),
  });

/** 从 User-Agent 里认出浏览器和系统。够用就行：只是为了让人认出这是自己的哪台设备。 */
export function describeDevice(ua: string | null): string {
  if (!ua) return '未知设备';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /iPhone|iPad|iPod/.test(ua)
      ? 'iOS'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : '';
  // 微信、Edge 都带着 Chrome 的字样，所以要先认它们。
  const engine = /MicroMessenger\/([\d.]+)/.exec(ua) ?? /Edg(?:e|A|iOS)?\/([\d.]+)/.exec(ua) ?? /Firefox\/([\d.]+)/.exec(ua) ?? /Chrome\/([\d.]+)/.exec(ua) ?? /Version\/([\d.]+).*Safari/.exec(ua);
  const name = engine?.[0] ?? '';
  const browser = name.startsWith('MicroMessenger') ? '微信' : name.startsWith('Edg') ? 'Edge' : name.startsWith('Firefox') ? 'Firefox' : name.startsWith('Chrome') ? 'Chrome' : name ? 'Safari' : '';
  const major = engine?.[1]?.split('.')[0];
  return [browser ? `${browser}${major ? ` ${major}` : ''}` : '', os].filter(Boolean).join(' · ') || '未知设备';
}

function ProfileCard() {
  const session = useSessionValue();
  const update = useUpdateAccount();
  const { message } = AntdApp.useApp();
  const [form] = Form.useForm<{ name: string }>();

  const submit = ({ name }: { name: string }) => {
    const next = name.trim();
    if (next === session.account.name) {
      message.info('名称没有改动');
      return;
    }
    update.mutate(
      { name: next },
      {
        onSuccess: () => message.success('账号名称已更新'),
        onError: (err) => message.error(authErrorText(err)),
      },
    );
  };

  return (
    <Card size="small" title="账号">
      <Descriptions
        size="small"
        column={{ xs: 1, md: 2 }}
        items={[
          { key: 'email', label: '邮箱', children: session.user.email },
          { key: 'role', label: '角色', children: ROLE_LABEL[session.user.role] ?? session.user.role },
          { key: 'system', label: '系统角色', children: session.user.systemRole === 'admin' ? <Tag color="gold" style={{ marginInlineEnd: 0 }}>系统管理员</Tag> : '普通用户' },
          { key: 'created', label: '创建时间', children: fmtFullDateTime(session.user.createdAt) },
        ]}
      />
      <Form form={form} layout="vertical" requiredMark={false} initialValues={{ name: session.account.name }} onFinish={submit} style={{ marginTop: 16, maxWidth: 420 }}>
        <Form.Item name="name" label="账号名称" rules={[{ required: true, whitespace: true, message: '请填写账号名称' }, { max: 64, message: '最多 64 个字符' }]} extra="一个账号就是一个工作区，站点都建在它下面。">
          <Input maxLength={64} />
        </Form.Item>
        <Space>
          <Button type="primary" htmlType="submit" loading={update.isPending}>
            保存
          </Button>
          <Button onClick={() => form.resetFields()}>还原</Button>
        </Space>
      </Form>
    </Card>
  );
}

function PasswordCard() {
  const change = useChangePassword();
  const { message } = AntdApp.useApp();
  const [form] = Form.useForm<PasswordForm>();

  const submit = (values: PasswordForm) => {
    change.mutate(
      { currentPassword: values.currentPassword, newPassword: values.newPassword },
      {
        onSuccess: () => {
          message.success('密码已修改。其它设备已退出，当前这个浏览器保持登录。');
          form.resetFields();
        },
        onError: (err) => {
          // 当前密码不对时服务端回的是 401（错误码 WRONG_PASSWORD）。这不是会话失效（api/client.ts 里单独放过），
          // 所以人还留在这一页：把三个密码框清空让他重输。
          if (err instanceof ApiError && err.code === 'WRONG_PASSWORD') form.resetFields(['currentPassword', 'newPassword', 'confirm']);
          message.error(authErrorText(err));
        },
      },
    );
  };

  return (
    <Card size="small" title="修改密码">
      <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
        改完后其它设备上要重新登录，当前这个浏览器保持登录。
      </Typography.Paragraph>
      <Form<PasswordForm> form={form} layout="vertical" requiredMark={false} onFinish={submit} style={{ maxWidth: 420 }}>
        <Form.Item name="currentPassword" label="当前密码" rules={[{ required: true, message: '请输入当前密码' }]}>
          <Input.Password autoComplete="current-password" maxLength={200} />
        </Form.Item>
        <Form.Item name="newPassword" label="新密码" hasFeedback rules={[{ required: true, message: '请输入新密码' }, { min: 8, message: '至少 8 位' }, { max: 200, message: '最多 200 位' }]}>
          <Input.Password autoComplete="new-password" maxLength={200} />
        </Form.Item>
        <Form.Item name="confirm" label="再输一次新密码" dependencies={['newPassword']} hasFeedback rules={[{ required: true, message: '请再输一次新密码' }, sameAs('newPassword')]}>
          <Input.Password autoComplete="new-password" maxLength={200} />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={change.isPending}>
          修改密码
        </Button>
      </Form>
    </Card>
  );
}

function SessionsCard() {
  const sessions = useAccountSessions();
  const revoke = useRevokeSession();
  const logoutOthers = useLogoutOthers();
  const { message } = AntdApp.useApp();

  const items = sessions.data ?? [];
  const others = items.filter((s) => !s.current).length;

  const columns: ColumnsType<SessionItemDto> = [
    {
      title: '设备',
      key: 'device',
      render: (_, s) => (
        <Space size={6} wrap>
          <span>{describeDevice(s.userAgent)}</span>
          {s.current ? <Tag color="blue" style={{ marginInlineEnd: 0 }}>当前</Tag> : null}
        </Space>
      ),
    },
    { title: 'IP', dataIndex: 'ip', width: 160, render: (ip: string | null) => (ip ? <span className="mshield-mono">{ip}</span> : <span style={{ opacity: 0.45 }}>—</span>) },
    {
      title: '登录时间',
      dataIndex: 'createdAt',
      width: 150,
      render: (v: string) => (
        <Tooltip title={fmtFullDateTime(v)}>
          <span>{fmtRelative(v)}</span>
        </Tooltip>
      ),
    },
    {
      title: '最近活动',
      dataIndex: 'lastSeenAt',
      width: 150,
      render: (v: string | null) =>
        v ? (
          <Tooltip title={fmtFullDateTime(v)}>
            <span>{fmtRelative(v)}</span>
          </Tooltip>
        ) : (
          <span style={{ opacity: 0.45 }}>—</span>
        ),
    },
    {
      title: '',
      key: 'actions',
      width: 96,
      render: (_, s) =>
        s.current ? (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            正在使用
          </Typography.Text>
        ) : (
          <Popconfirm
            title="让这台设备退出？"
            description="它需要重新登录才能继续使用。"
            okText="下线"
            okButtonProps={{ danger: true }}
            cancelText="取消"
            onConfirm={() =>
              revoke.mutate(s.id, {
                onSuccess: () => message.success('这台设备已退出'),
                onError: (err) => message.error(authErrorText(err)),
              })
            }
          >
            <Button size="small" danger loading={revoke.isPending && revoke.variables === s.id}>
              下线
            </Button>
          </Popconfirm>
        ),
    },
  ];

  return (
    <Card
      size="small"
      title={
        <span>
          登录设备<Typography.Text type="secondary" style={{ fontSize: 13, fontWeight: 400, marginInlineStart: 8 }}>
            {sessions.data ? `共 ${items.length} 台` : ''}
          </Typography.Text>
        </span>
      }
      extra={
        sessions.data && others > 0 ? (
          <Popconfirm
            title="退出其它设备？"
            description={`除了当前这个浏览器，另外 ${others} 台设备都要重新登录。`}
            okText="退出其它设备"
            okButtonProps={{ danger: true }}
            cancelText="取消"
            onConfirm={() =>
              logoutOthers.mutate(undefined, {
                onSuccess: (res) => message.success(res.revoked > 0 ? `已让 ${res.revoked} 台设备退出` : '没有别的设备在登录'),
                onError: (err) => message.error(authErrorText(err)),
              })
            }
          >
            <Button danger loading={logoutOthers.isPending}>
              退出其它设备
            </Button>
          </Popconfirm>
        ) : null
      }
    >
      {sessions.error ? (
        <Alert
          type="error"
          showIcon
          message="登录设备加载失败"
          description={authErrorText(sessions.error)}
          action={
            <Button size="small" onClick={() => void sessions.refetch()}>
              重试
            </Button>
          }
        />
      ) : (
        <Table<SessionItemDto>
          rowKey="id"
          size="small"
          columns={columns}
          dataSource={items}
          pagination={false}
          loading={sessions.isPending}
          scroll={{ x: 720 }}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有登录记录" /> }}
        />
      )}
    </Card>
  );
}

function DeleteAccountCard() {
  const session = useSessionValue();
  const remove = useDeleteAccount();
  const navigate = useNavigate();
  const { message } = AntdApp.useApp();
  const [open, setOpen] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState('');

  const email = session.user.email;
  // 服务端不许系统管理员注销自己（注销了就没有人能进系统管理了）。按钮置灰并把原因说出来，别让人填完邮箱才被拒绝。
  const locked = session.user.systemRole === 'admin';
  const doDelete = () =>
    remove.mutate(
      { confirmEmail: confirmEmail.trim() },
      {
        onSuccess: () => {
          setOpen(false);
          message.success('账号已注销');
          navigate('/login', { replace: true });
        },
        onError: (err) => message.error(authErrorText(err)),
      },
    );

  return (
    <Card size="small" title="注销账号" styles={{ header: { color: '#cf1322' } }}>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
        会删除全部站点和数据，不可恢复。已经配在网站里的 siteKey 会立刻失效，正在受保护的网站会失去防护。
      </Typography.Paragraph>
      {locked ? (
        <>
          <Tooltip title="系统管理员不能注销自己。要删除这个账号，请让另一个系统管理员来操作。">
            <Button danger disabled>
              注销账号
            </Button>
          </Tooltip>
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
            系统管理员不能注销自己：注销了就没有人能进「系统管理」了。要删除这个账号，请让另一个系统管理员在「系统管理 → 用户」里操作。
          </Typography.Paragraph>
        </>
      ) : (
        <Button danger onClick={() => { setConfirmEmail(''); setOpen(true); }}>
          注销账号
        </Button>
      )}
      <Modal
        open={open}
        title="注销账号"
        okText="确认注销"
        okButtonProps={{ danger: true, disabled: confirmEmail.trim() !== email }}
        confirmLoading={remove.isPending}
        cancelText="取消"
        onCancel={() => setOpen(false)}
        onOk={doDelete}
        destroyOnClose
      >
        <Alert
          type="error"
          showIcon
          message="会删除全部站点和数据，不可恢复"
          description="这个账号下的所有站点、策略、安全事件、密钥都会被删除。删掉之后找不回来。"
          style={{ marginBottom: 16 }}
        />
        <div>
          输入账号邮箱 <span className="mshield-mono">{email}</span> 确认：
        </div>
        <Input value={confirmEmail} onChange={(e) => setConfirmEmail(e.target.value)} placeholder={email} autoComplete="off" aria-label="输入账号邮箱确认" style={{ marginTop: 8 }} />
      </Modal>
    </Card>
  );
}

/** 账号设置：账号名称、密码、登录过的设备、注销。 */
export function AccountPage() {
  return (
    <div className="mshield-page" style={{ maxWidth: 960 }}>
      <PageHeader title="账号设置" desc="账号名称、密码、登录过的设备。" />
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <ProfileCard />
        <PasswordCard />
        <SessionsCard />
        <DeleteAccountCard />
      </Space>
    </div>
  );
}
