import { Alert, App as AntdApp, Button, Card, Empty, Form, Input, InputNumber, Modal, Popconfirm, Space, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { PlusOutlined } from '@ant-design/icons';
import { useState, type ReactNode } from 'react';
import type { AdminCreateUserBody, AdminCreateUserDto, AdminUpdateUserBody, AdminUserDto } from '@mshield/protocol';
import { ApiError, errorDetailText } from '../../api/client';
import { useAdminCreateUser, useAdminDeleteUser, useAdminResetPassword, useAdminUpdateUser, useAdminUsers, type AdminListQuery } from '../../api/queries';
import { useSessionValue } from '../../auth/SessionContext';
import { fmtFullDateTime } from '../../components/fmt';
import { useT } from '../../i18n';
import { authErrorText } from '../auth/authErrors';

const PAGE_SIZE = 20;
const CREATE_FORM_ID = 'admin-create-user';

interface TempPassword {
  title: string;
  email: string;
  password: string;
}

/** 对自己不能做的操作：按钮置灰，悬停说明原因。置灰的按钮点不动，所以不套确认框。 */
function LockedButton({ children, reason, danger = false }: { children: ReactNode; reason: string; danger?: boolean }) {
  return (
    <Tooltip title={reason}>
      <Button type="link" size="small" danger={danger} disabled>
        {children}
      </Button>
    </Tooltip>
  );
}

/** 临时密码的展示：新建用户和重置密码之后弹一次。关掉就没了，服务端不会再给。 */
function TempPasswordModal({ info, onClose }: { info: TempPassword | null; onClose: () => void }) {
  const t = useT();
  return (
    <Modal open={info !== null} title={info?.title ?? ''} onOk={onClose} onCancel={onClose} okText={t('我已保存')} cancelButtonProps={{ style: { display: 'none' } }} destroyOnClose>
      {info ? (
        <>
          <Alert type="warning" showIcon message={t('临时密码只显示这一次')} description={t('关掉这个窗口后就再也看不到了。请现在就交给用户；丢了可以再重置一次。')} style={{ marginBottom: 16 }} />
          <div style={{ marginBottom: 8 }}>
            {t('账号：')}
            <span className="mshield-mono">{info.email}</span>
          </div>
          <Space wrap>
            <span>{t('临时密码：')}</span>
            <Typography.Text copyable code className="mshield-mono">
              {info.password}
            </Typography.Text>
          </Space>
        </>
      ) : null}
    </Modal>
  );
}

interface CreateForm {
  email: string;
  password?: string;
  siteLimit?: number | null;
}

function CreateUserModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (result: AdminCreateUserDto) => void }) {
  const t = useT();
  const create = useAdminCreateUser();
  const [form] = Form.useForm<CreateForm>();
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    form.resetFields();
    setError(null);
    onClose();
  };

  const submit = (values: CreateForm) => {
    setError(null);
    // 密码和站点上限都是可选的：不填就不传，由服务端生成临时密码、用平台的默认上限。
    const body: AdminCreateUserBody = {
      email: values.email.trim(),
      ...(values.password ? { password: values.password } : {}),
      ...(values.siteLimit != null ? { siteLimit: values.siteLimit } : {}),
    };
    create.mutate(body, {
      onSuccess: (result) => {
        form.resetFields();
        onCreated(result);
      },
      onError: (err) => setError([authErrorText(err, t), err instanceof ApiError ? errorDetailText(err) : ''].filter(Boolean).join('：')),
    });
  };

  return (
    // 确定按钮挂到表单上（form 属性），点了等于提交表单，校验没过时不会真的去调接口。
    <Modal open={open} title={t('新建用户')} okText={t('创建')} cancelText={t('取消')} confirmLoading={create.isPending} okButtonProps={{ htmlType: 'submit', form: CREATE_FORM_ID }} onCancel={close} destroyOnClose>
      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} role="alert" /> : null}
      <Form<CreateForm> id={CREATE_FORM_ID} form={form} layout="vertical" requiredMark={false} onFinish={submit}>
        <Form.Item name="email" label={t('邮箱')} rules={[{ required: true, whitespace: true, message: t('请输入邮箱') }, { type: 'email', message: t('邮箱格式不对') }]} extra={t('用户用它登录。')}>
          <Input autoComplete="off" maxLength={254} />
        </Form.Item>
        <Form.Item name="password" label={t('密码（可选）')} rules={[{ min: 8, message: t('至少 8 位') }, { max: 200, message: t('最多 200 位') }]} extra={t('不填就由系统生成一个临时密码，创建后显示一次。')}>
          <Input.Password autoComplete="new-password" maxLength={200} />
        </Form.Item>
        <Form.Item name="siteLimit" label={t('站点上限')} rules={[{ type: 'integer', min: 0, max: 1000, message: t('0 到 1000 的整数') }]} extra={t('这个用户最多能建多少个站点。不填用平台的默认值。')}>
          <InputNumber min={0} max={1000} precision={0} style={{ width: '100%' }} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

/** 系统管理 → 用户：全部用户的列表和账号操作。 */
export function AdminUsersTab() {
  const t = useT();
  const session = useSessionValue();
  const { message } = AntdApp.useApp();
  const [query, setQuery] = useState<AdminListQuery>({ query: '', page: 1, pageSize: PAGE_SIZE });
  const users = useAdminUsers(query);
  const update = useAdminUpdateUser();
  const resetPassword = useAdminResetPassword();
  const remove = useAdminDeleteUser();
  const [createOpen, setCreateOpen] = useState(false);
  const [tempPassword, setTempPassword] = useState<TempPassword | null>(null);
  const [deleting, setDeleting] = useState<AdminUserDto | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const search = (text: string) => setQuery((prev) => ({ ...prev, query: text.trim(), page: 1 }));

  const busyWith = (id: string): boolean => update.isPending && update.variables?.id === id;

  const patch = (row: AdminUserDto, body: AdminUpdateUserBody, done: string) =>
    update.mutate(
      { id: row.id, body },
      {
        onSuccess: () => message.success(done),
        onError: (err) => message.error(authErrorText(err, t)),
      },
    );

  const openDelete = (row: AdminUserDto) => {
    setDeleteConfirm('');
    setDeleteError(null);
    setDeleting(row);
  };

  const closeDelete = () => {
    if (remove.isPending) return;
    setDeleting(null);
  };

  const doDelete = () => {
    if (!deleting) return;
    const target = deleting;
    remove.mutate(target.id, {
      onSuccess: () => {
        message.success(t('已删除 {email}', { email: target.email }));
        setDeleting(null);
      },
      onError: (err) => setDeleteError(authErrorText(err, t)),
    });
  };

  const columns: ColumnsType<AdminUserDto> = [
    {
      title: t('邮箱'),
      dataIndex: 'email',
      render: (email: string, row) => (
        <Space size={6} wrap>
          <span className="mshield-mono">{email}</span>
          {row.id === session.user.id ? <Tag style={{ marginInlineEnd: 0 }}>{t('我')}</Tag> : null}
        </Space>
      ),
    },
    {
      title: t('角色'),
      key: 'role',
      width: 110,
      render: (_, row) =>
        row.systemRole === 'admin' ? (
          <Tag color="gold" style={{ marginInlineEnd: 0 }}>
            {t('系统管理员')}
          </Tag>
        ) : (
          <Typography.Text type="secondary">{t('普通用户')}</Typography.Text>
        ),
    },
    {
      title: t('站点'),
      key: 'sites',
      width: 100,
      render: (_, row) => (
        <Tooltip title={row.systemRole === 'admin' ? t('已建 {n} 个，系统管理员不限', { n: row.siteCount }) : t('已建 {n} 个，上限 {limit} 个', { n: row.siteCount, limit: row.siteLimit })}>
          <span className="mshield-mono">
            {row.siteCount} / {row.systemRole === 'admin' ? t('不限') : row.siteLimit}
          </span>
        </Tooltip>
      ),
    },
    {
      title: t('状态'),
      key: 'status',
      width: 96,
      render: (_, row) =>
        row.disabledAt ? (
          <Tooltip title={t('停用于 {at}', { at: fmtFullDateTime(row.disabledAt) })}>
            <Tag color="error" style={{ marginInlineEnd: 0 }}>
              {t('已停用')}
            </Tag>
          </Tooltip>
        ) : (
          <Tag color="success" style={{ marginInlineEnd: 0 }}>
            {t('正常')}
          </Tag>
        ),
    },
    { title: t('创建时间'), dataIndex: 'createdAt', width: 160, render: (v: string) => <Typography.Text type="secondary">{fmtFullDateTime(v)}</Typography.Text> },
    {
      title: t('最近登录'),
      dataIndex: 'lastLoginAt',
      width: 160,
      render: (v: string | null) =>
        v ? <Typography.Text type="secondary">{fmtFullDateTime(v)}</Typography.Text> : <Typography.Text type="secondary">{t('从未登录')}</Typography.Text>,
    },
    {
      title: t('操作'),
      key: 'actions',
      width: 330,
      render: (_, row) => {
        const self = row.id === session.user.id;
        const isAdmin = row.systemRole === 'admin';
        const disabled = row.disabledAt !== null;
        return (
          <Space size={0} wrap>
            {isAdmin ? (
              self ? (
                <LockedButton danger reason={t('不能取消自己的管理员权限')}>
                  {t('取消管理员')}
                </LockedButton>
              ) : (
                <Popconfirm
                  title={t('取消系统管理员？')}
                  description={t('{email} 将不能再进入系统管理。', { email: row.email })}
                  okText={t('取消其管理员权限')}
                  okButtonProps={{ danger: true }}
                  cancelText={t('算了')}
                  onConfirm={() => patch(row, { systemRole: null }, t('{email} 已不是系统管理员', { email: row.email }))}
                >
                  <Button type="link" size="small" danger loading={busyWith(row.id)}>
                    {t('取消管理员')}
                  </Button>
                </Popconfirm>
              )
            ) : (
              <Popconfirm
                title={t('设为系统管理员？')}
                description={t('可以看到并管理全部用户和站点。')}
                okText={t('设为管理员')}
                cancelText={t('算了')}
                onConfirm={() => patch(row, { systemRole: 'admin' }, t('{email} 已设为系统管理员', { email: row.email }))}
              >
                <Button type="link" size="small" loading={busyWith(row.id)}>
                  {t('设为管理员')}
                </Button>
              </Popconfirm>
            )}
            {disabled ? (
              <Popconfirm
                title={t('启用这个用户？')}
                description={t('{email} 可以重新登录。', { email: row.email })}
                okText={t('启用')}
                cancelText={t('算了')}
                onConfirm={() => patch(row, { disabled: false }, t('{email} 已启用', { email: row.email }))}
              >
                <Button type="link" size="small" loading={busyWith(row.id)}>
                  {t('启用')}
                </Button>
              </Popconfirm>
            ) : self ? (
              <LockedButton danger reason={t('不能停用自己')}>
                {t('停用')}
              </LockedButton>
            ) : (
              <Popconfirm
                title={t('停用这个用户？')}
                description={t('{email} 将不能登录，站点和数据保留。', { email: row.email })}
                okText={t('停用')}
                okButtonProps={{ danger: true }}
                cancelText={t('算了')}
                onConfirm={() => patch(row, { disabled: true }, t('{email} 已停用', { email: row.email }))}
              >
                <Button type="link" size="small" danger loading={busyWith(row.id)}>
                  {t('停用')}
                </Button>
              </Popconfirm>
            )}
            <Popconfirm
              title={t('重置密码？')}
              description={t('会生成一个新的临时密码，只显示这一次。用户原来的密码立刻失效。')}
              okText={t('重置')}
              okButtonProps={{ danger: true }}
              cancelText={t('算了')}
              onConfirm={() =>
                resetPassword.mutate(row.id, {
                  onSuccess: (res) => setTempPassword({ title: t('重置后的临时密码'), email: row.email, password: res.temporaryPassword }),
                  onError: (err) => message.error(authErrorText(err, t)),
                })
              }
            >
              <Button type="link" size="small" loading={resetPassword.isPending && resetPassword.variables === row.id}>
                {t('重置密码')}
              </Button>
            </Popconfirm>
            {self ? (
              <LockedButton danger reason={t('不能删除自己')}>
                {t('删除')}
              </LockedButton>
            ) : (
              <Button type="link" size="small" danger onClick={() => openDelete(row)}>
                {t('删除')}
              </Button>
            )}
          </Space>
        );
      },
    },
  ];

  return (
    <Card
      size="small"
      title={t('用户')}
      extra={
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
          {t('新建用户')}
        </Button>
      }
    >
      <Input.Search allowClear placeholder={t('搜索邮箱')} aria-label={t('搜索用户')} style={{ maxWidth: 320, marginBottom: 12 }} defaultValue={query.query} onSearch={search} />
      {users.error ? (
        <Alert
          type="error"
          showIcon
          message={t('用户列表加载失败')}
          description={authErrorText(users.error, t)}
          action={
            <Button size="small" onClick={() => void users.refetch()}>
              {t('重试')}
            </Button>
          }
        />
      ) : (
        <Table<AdminUserDto>
          rowKey="id"
          size="small"
          columns={columns}
          dataSource={users.data?.items ?? []}
          loading={users.isPending}
          pagination={{
            current: query.page,
            pageSize: query.pageSize,
            total: users.data?.total ?? 0,
            showSizeChanger: false,
            showTotal: (total) => t('共 {n} 人', { n: total }),
            onChange: (page) => setQuery((prev) => ({ ...prev, page })),
          }}
          scroll={{ x: 1040 }}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query.query ? t('没有邮箱包含「{q}」的用户', { q: query.query }) : t('还没有用户')} /> }}
        />
      )}

      <CreateUserModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(result) => {
          setCreateOpen(false);
          message.success(t('已创建 {email}', { email: result.user.email }));
          if (result.temporaryPassword) setTempPassword({ title: t('新用户的临时密码'), email: result.user.email, password: result.temporaryPassword });
        }}
      />
      <TempPasswordModal info={tempPassword} onClose={() => setTempPassword(null)} />

      <Modal
        open={deleting !== null}
        title={t('删除用户')}
        okText={t('删除')}
        okButtonProps={{ danger: true, disabled: deleting === null || deleteConfirm.trim() !== deleting.email }}
        confirmLoading={remove.isPending}
        cancelText={t('取消')}
        onCancel={closeDelete}
        onOk={doDelete}
        destroyOnClose
      >
        <Alert
          type="error"
          showIcon
          message={t('删除后 {email} 不能再登录，无法恢复', { email: deleting?.email ?? '' })}
          description={t('删除前请确认它名下的站点已经不再需要。')}
          style={{ marginBottom: 16 }}
        />
        {deleteError ? <Alert type="error" showIcon message={deleteError} style={{ marginBottom: 16 }} /> : null}
        <div>
          {t('输入邮箱')} <span className="mshield-mono">{deleting?.email}</span> {t('确认：')}
        </div>
        <Input value={deleteConfirm} onChange={(e) => setDeleteConfirm(e.target.value)} placeholder={deleting?.email} autoComplete="off" aria-label={t('输入邮箱确认删除')} style={{ marginTop: 8 }} />
      </Modal>
    </Card>
  );
}
