import { Alert, App as AntdApp, Button, Card, Descriptions, Empty, Form, Input, Modal, Popconfirm, Space, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import type { SessionItemDto, UserRole } from '@mshield/protocol';
import { useSessionValue } from '../auth/SessionContext';
import { ApiError } from '../api/client';
import { useAccountSessions, useChangePassword, useDeleteAccount, useLogoutOthers, useRevokeSession, useUpdateAccount, useUpdateAvatar } from '../api/queries';
import { PageHeader } from '../components/Page';
import { PRESET_AVATARS, UserAvatar } from '../components/UserAvatar';
import { fmtFullDateTime, fmtRelative } from '../components/fmt';
import { useT, type TFn } from '../i18n';
import { authErrorText } from './auth/authErrors';

/** 把选中的图片居中裁成方形、缩到 size×size，再转成 data URL：原图几 MB，直接传上去会把会话响应撑大。 */
async function shrinkImage(file: File, size: number): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas-unsupported');
  const side = Math.min(bitmap.width, bitmap.height);
  ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  bitmap.close();
  return canvas.toDataURL('image/webp', 0.85);
}

/** 角色名：中文原文（翻译 key）。 */
const ROLE_LABEL: Record<UserRole, string> = { owner: '所有者', admin: '管理员', member: '成员' };

interface PasswordForm {
  currentPassword: string;
  newPassword: string;
  confirm: string;
}

/** 两次密码要一致的校验。 */
const sameAs =
  (other: string, t: TFn) =>
  ({ getFieldValue }: { getFieldValue: (name: string) => unknown }): { validator: (_: unknown, value: string | undefined) => Promise<void> } => ({
    validator: (_, value) => (!value || getFieldValue(other) === value ? Promise.resolve() : Promise.reject(new Error(t('两次输入的密码不一样')))),
  });

/** 从 User-Agent 里认出浏览器和系统。够用就行：只是为了让人认出这是自己的哪台设备。 */
export function describeDevice(ua: string | null, t?: TFn): string {
  const unknown = t ? t('未知设备') : '未知设备';
  if (!ua) return unknown;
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
  const browser = name.startsWith('MicroMessenger') ? 'WeChat' : name.startsWith('Edg') ? 'Edge' : name.startsWith('Firefox') ? 'Firefox' : name.startsWith('Chrome') ? 'Chrome' : name ? 'Safari' : '';
  const major = engine?.[1]?.split('.')[0];
  return [browser ? `${browser}${major ? ` ${major}` : ''}` : '', os].filter(Boolean).join(' · ') || unknown;
}

/** 头像：选预设 emoji，或上传一张图（会先在浏览器里缩成 128×128 再传）。 */
function AvatarCard() {
  const t = useT();
  const session = useSessionValue();
  const update = useUpdateAvatar();
  const { message } = AntdApp.useApp();
  const fileInput = useRef<HTMLInputElement | null>(null);

  const save = (avatar: string | null) =>
    update.mutate(avatar, {
      onSuccess: () => message.success(avatar === null ? t('头像已清除') : t('头像已更新')),
      onError: (err) => message.error(authErrorText(err, t)),
    });

  const onFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
      message.error(t('请选择 PNG、JPEG 或 WebP 图片'));
      return;
    }
    try {
      save(await shrinkImage(file, 128));
    } catch {
      message.error(t('这张图片读不出来，换一张试试'));
    } finally {
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  return (
    <Card size="small" title={t('头像')} loading={update.isPending}>
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Space align="center" size={16}>
          <UserAvatar avatar={session.user.avatar} size={64} />
          <Space direction="vertical" size={6}>
            <Space wrap size={6}>
              {PRESET_AVATARS.map((emoji) => (
                <Button key={emoji} size="small" onClick={() => save(`preset:${emoji}`)} aria-label={t('用 {emoji} 做头像', { emoji })}>
                  {emoji}
                </Button>
              ))}
            </Space>
            <Space size={8}>
              <Button size="small" onClick={() => fileInput.current?.click()}>
                {t('上传图片')}
              </Button>
              <Button size="small" onClick={() => save(null)} disabled={!session.user.avatar}>
                {t('清除头像')}
              </Button>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {t('上传的图片会缩成 128×128 再保存，最大 150KB。')}
              </Typography.Text>
            </Space>
          </Space>
        </Space>
        <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp" style={{ display: 'none' }} onChange={(e) => void onFile(e.target.files?.[0])} />
      </Space>
    </Card>
  );
}

function ProfileCard() {
  const t = useT();
  const session = useSessionValue();
  const update = useUpdateAccount();
  const { message } = AntdApp.useApp();
  const [form] = Form.useForm<{ name: string }>();

  const submit = ({ name }: { name: string }) => {
    const next = name.trim();
    if (next === session.account.name) {
      message.info(t('名称没有改动'));
      return;
    }
    update.mutate(
      { name: next },
      {
        onSuccess: () => message.success(t('账号名称已更新')),
        onError: (err) => message.error(authErrorText(err, t)),
      },
    );
  };

  return (
    <Card size="small" title={t('账号')}>
      <Descriptions
        size="small"
        column={{ xs: 1, md: 2 }}
        items={[
          { key: 'email', label: t('邮箱'), children: session.user.email },
          { key: 'role', label: t('角色'), children: ROLE_LABEL[session.user.role] ? t(ROLE_LABEL[session.user.role]) : session.user.role },
          {
            key: 'system',
            label: t('系统角色'),
            children:
              session.user.systemRole === 'admin' ? (
                <Tag color="gold" style={{ marginInlineEnd: 0 }}>
                  {t('系统管理员')}
                </Tag>
              ) : (
                t('普通用户')
              ),
          },
          { key: 'created', label: t('创建时间'), children: fmtFullDateTime(session.user.createdAt) },
        ]}
      />
      <Form form={form} layout="vertical" requiredMark={false} initialValues={{ name: session.account.name }} onFinish={submit} style={{ marginTop: 16, maxWidth: 420 }}>
        <Form.Item name="name" label={t('账号名称')} rules={[{ required: true, whitespace: true, message: t('请填写账号名称') }, { max: 64, message: t('最多 64 个字符') }]} extra={t('一个账号就是一个工作区，站点都建在它下面。')}>
          <Input maxLength={64} />
        </Form.Item>
        <Space>
          <Button type="primary" htmlType="submit" loading={update.isPending}>
            {t('保存')}
          </Button>
          <Button onClick={() => form.resetFields()}>{t('还原')}</Button>
        </Space>
      </Form>
    </Card>
  );
}

function PasswordCard() {
  const t = useT();
  const change = useChangePassword();
  const { message } = AntdApp.useApp();
  const [form] = Form.useForm<PasswordForm>();

  const submit = (values: PasswordForm) => {
    change.mutate(
      { currentPassword: values.currentPassword, newPassword: values.newPassword },
      {
        onSuccess: () => {
          message.success(t('密码已修改。其它设备已退出，当前这个浏览器保持登录。'));
          form.resetFields();
        },
        onError: (err) => {
          // 当前密码不对时服务端回的是 401（错误码 WRONG_PASSWORD）。这不是会话失效（api/client.ts 里单独放过），
          // 所以人还留在这一页：把三个密码框清空让他重输。
          if (err instanceof ApiError && err.code === 'WRONG_PASSWORD') form.resetFields(['currentPassword', 'newPassword', 'confirm']);
          message.error(authErrorText(err, t));
        },
      },
    );
  };

  return (
    <Card size="small" title={t('修改密码')}>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
        {t('改完后其它设备上要重新登录，当前这个浏览器保持登录。')}
      </Typography.Paragraph>
      <Form<PasswordForm> form={form} layout="vertical" requiredMark={false} onFinish={submit} style={{ maxWidth: 420 }}>
        <Form.Item name="currentPassword" label={t('当前密码')} rules={[{ required: true, message: t('请输入当前密码') }]}>
          <Input.Password autoComplete="current-password" maxLength={200} />
        </Form.Item>
        <Form.Item name="newPassword" label={t('新密码')} hasFeedback rules={[{ required: true, message: t('请输入新密码') }, { min: 8, message: t('至少 8 位') }, { max: 200, message: t('最多 200 位') }]}>
          <Input.Password autoComplete="new-password" maxLength={200} />
        </Form.Item>
        <Form.Item name="confirm" label={t('再输一次新密码')} dependencies={['newPassword']} hasFeedback rules={[{ required: true, message: t('请再输一次新密码') }, sameAs('newPassword', t)]}>
          <Input.Password autoComplete="new-password" maxLength={200} />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={change.isPending}>
          {t('修改密码')}
        </Button>
      </Form>
    </Card>
  );
}

function SessionsCard() {
  const t = useT();
  const sessions = useAccountSessions();
  const revoke = useRevokeSession();
  const logoutOthers = useLogoutOthers();
  const { message } = AntdApp.useApp();

  const items = sessions.data ?? [];
  const others = items.filter((s) => !s.current).length;

  const columns: ColumnsType<SessionItemDto> = [
    {
      title: t('设备'),
      key: 'device',
      render: (_, s) => (
        <Space size={6} wrap>
          <span>{describeDevice(s.userAgent, t)}</span>
          {s.current ? (
            <Tag color="blue" style={{ marginInlineEnd: 0 }}>
              {t('当前')}
            </Tag>
          ) : null}
        </Space>
      ),
    },
    { title: 'IP', dataIndex: 'ip', width: 160, render: (ip: string | null) => (ip ? <span className="mshield-mono">{ip}</span> : <span style={{ opacity: 0.45 }}>—</span>) },
    {
      title: t('登录时间'),
      dataIndex: 'createdAt',
      width: 150,
      render: (v: string) => (
        <Tooltip title={fmtFullDateTime(v)}>
          <span>{fmtRelative(v)}</span>
        </Tooltip>
      ),
    },
    {
      title: t('最近活动'),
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
            {t('正在使用')}
          </Typography.Text>
        ) : (
          <Popconfirm
            title={t('让这台设备退出？')}
            description={t('它需要重新登录才能继续使用。')}
            okText={t('下线')}
            okButtonProps={{ danger: true }}
            cancelText={t('取消')}
            onConfirm={() =>
              revoke.mutate(s.id, {
                onSuccess: () => message.success(t('这台设备已退出')),
                onError: (err) => message.error(authErrorText(err, t)),
              })
            }
          >
            <Button size="small" danger loading={revoke.isPending && revoke.variables === s.id}>
              {t('下线')}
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
          {t('登录设备')}
          <Typography.Text type="secondary" style={{ fontSize: 13, fontWeight: 400, marginInlineStart: 8 }}>
            {sessions.data ? t('共 {n} 台', { n: items.length }) : ''}
          </Typography.Text>
        </span>
      }
      extra={
        sessions.data && others > 0 ? (
          <Popconfirm
            title={t('退出其它设备？')}
            description={t('除了当前这个浏览器，另外 {n} 台设备都要重新登录。', { n: others })}
            okText={t('退出其它设备')}
            okButtonProps={{ danger: true }}
            cancelText={t('取消')}
            onConfirm={() =>
              logoutOthers.mutate(undefined, {
                onSuccess: (res) => message.success(res.revoked > 0 ? t('已让 {n} 台设备退出', { n: res.revoked }) : t('没有别的设备在登录')),
                onError: (err) => message.error(authErrorText(err, t)),
              })
            }
          >
            <Button danger loading={logoutOthers.isPending}>
              {t('退出其它设备')}
            </Button>
          </Popconfirm>
        ) : null
      }
    >
      {sessions.error ? (
        <Alert
          type="error"
          showIcon
          message={t('登录设备加载失败')}
          description={authErrorText(sessions.error, t)}
          action={
            <Button size="small" onClick={() => void sessions.refetch()}>
              {t('重试')}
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
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('还没有登录记录')} /> }}
        />
      )}
    </Card>
  );
}

function DeleteAccountCard() {
  const t = useT();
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
          message.success(t('账号已注销'));
          navigate('/login', { replace: true });
        },
        onError: (err) => message.error(authErrorText(err, t)),
      },
    );

  return (
    <Card size="small" title={t('注销账号')} styles={{ header: { color: '#cf1322' } }}>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
        {t('会删除全部站点和数据，不可恢复。已经配在网站里的 siteKey 会立刻失效，正在受保护的网站会失去防护。')}
      </Typography.Paragraph>
      {locked ? (
        <>
          <Tooltip title={t('系统管理员不能注销自己。要删除这个账号，请让另一个系统管理员来操作。')}>
            <Button danger disabled>
              {t('注销账号')}
            </Button>
          </Tooltip>
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
            {t('系统管理员不能注销自己：注销了就没有人能进「系统管理」了。要删除这个账号，请让另一个系统管理员在「系统管理 → 用户」里操作。')}
          </Typography.Paragraph>
        </>
      ) : (
        <Button
          danger
          onClick={() => {
            setConfirmEmail('');
            setOpen(true);
          }}
        >
          {t('注销账号')}
        </Button>
      )}
      <Modal
        open={open}
        title={t('注销账号')}
        okText={t('确认注销')}
        okButtonProps={{ danger: true, disabled: confirmEmail.trim() !== email }}
        confirmLoading={remove.isPending}
        cancelText={t('取消')}
        onCancel={() => setOpen(false)}
        onOk={doDelete}
        destroyOnClose
      >
        <Alert type="error" showIcon message={t('会删除全部站点和数据，不可恢复')} description={t('这个账号下的所有站点、策略、安全事件、密钥都会被删除。删掉之后找不回来。')} style={{ marginBottom: 16 }} />
        <div>
          {t('输入账号邮箱')} <span className="mshield-mono">{email}</span> {t('确认：')}
        </div>
        <Input value={confirmEmail} onChange={(e) => setConfirmEmail(e.target.value)} placeholder={email} autoComplete="off" aria-label={t('输入账号邮箱确认')} style={{ marginTop: 8 }} />
      </Modal>
    </Card>
  );
}

/** 账号设置：账号名称、密码、登录过的设备、注销。 */
export function AccountPage() {
  const t = useT();
  return (
    <div className="mshield-page" style={{ maxWidth: 960 }}>
      <PageHeader title={t('账号设置')} desc={t('头像、账号名称、密码、登录过的设备。')} />
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <AvatarCard />
        <ProfileCard />
        <PasswordCard />
        <SessionsCard />
        <DeleteAccountCard />
      </Space>
    </div>
  );
}
