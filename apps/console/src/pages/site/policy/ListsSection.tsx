import { App as AntdApp, Button, Collapse, Form, Input, Modal, Popconfirm, Radio, Select, Space, Table, Tag, Typography } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { useMemo, useState } from 'react';
import type { ColumnsType } from 'antd/es/table';
import type { ListAction, ListEntryDto, SelectorType } from '@mshield/protocol';
import { errorMessage } from '../../../api/client';
import { useCreateListEntry, useLists, useRevokeListEntry, type CreateListEntryInput } from '../../../api/queries';
import { fmtExpiry, fmtRelative } from '../../../components/fmt';
import { useT, type TFn } from '../../../i18n';

/** 有效期档位：label 是中文原文（翻译 key）。 */
const TTL_OPTIONS: { value: number | null; label: string }[] = [
  { value: 10, label: '10 分钟' },
  { value: 60, label: '1 小时' },
  { value: 1_440, label: '1 天' },
  { value: 10_080, label: '7 天' },
  { value: null, label: '永久' },
];

const TYPE_LABEL: Record<SelectorType, string> = { ip: '单个 IP', cidr: '网段', asn: 'ASN', ja3: 'TLS 指纹' };
const TYPE_PLACEHOLDER: Record<SelectorType, string> = { ip: '203.0.113.7', cidr: '203.0.113.0/24', asn: 'AS4134', ja3: '32 位十六进制，见事件详情' };

interface AddForm {
  action: ListAction;
  selectorType: SelectorType;
  selectorValue: string;
  ttl: number | null;
  note?: string;
}

/** 表格列要跟着语言变，所以写成函数。 */
function baseColumns(t: TFn): ColumnsType<ListEntryDto> {
  return [
    {
      title: t('动作'),
      dataIndex: 'action',
      width: 84,
      render: (a: ListAction) => (
        <Tag color={a === 'block' ? 'error' : 'success'} style={{ marginInlineEnd: 0 }}>
          {a === 'block' ? t('封禁') : t('加白')}
        </Tag>
      ),
    },
    { title: t('目标'), key: 'target', render: (_, e) => <span className="mshield-mono">{t(TYPE_LABEL[e.selectorType])}：{e.selectorValue}</span> },
    { title: t('备注'), dataIndex: 'note', render: (n: string | null) => n ?? <span style={{ opacity: 0.45 }}>—</span> },
    {
      title: t('到期'),
      dataIndex: 'expiresAt',
      width: 220,
      render: (iso: string | null) => (
        <Typography.Text type={fmtExpiry(iso).tone === 'danger' ? 'danger' : fmtExpiry(iso).tone === 'warning' ? 'warning' : 'secondary'}>{fmtExpiry(iso).text}</Typography.Text>
      ),
    },
    { title: t('创建'), key: 'created', width: 200, render: (_, e) => <Typography.Text type="secondary">{e.createdByEmail ?? t('未知')} · {fmtRelative(e.createdAt)}</Typography.Text> },
  ];
}

/** 黑白名单。封禁和加白是即时的运营动作，不进策略版本，但每一条都有审计记录。 */
export function ListsSection({ siteId }: { siteId: string }) {
  const t = useT();
  const lists = useLists(siteId);
  const create = useCreateListEntry(siteId);
  const revoke = useRevokeListEntry(siteId);
  const { message } = AntdApp.useApp();
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm<AddForm>();

  const activeColumns = useMemo<ColumnsType<ListEntryDto>>(
    () => [
      ...baseColumns(t),
      {
        title: '',
        key: 'revoke',
        width: 88,
        render: (_, e) => (
          <Popconfirm title={t('撤销这条？')} description={t('撤销后立即失效。')} okText={t('撤销')} okButtonProps={{ danger: true }} cancelText={t('取消')} onConfirm={() => revoke.mutate(e.id)}>
            <Button size="small" type="link" danger loading={revoke.isPending && revoke.variables === e.id}>
              {t('撤销')}
            </Button>
          </Popconfirm>
        ),
      },
    ],
    [revoke, t],
  );

  const historyColumns = useMemo<ColumnsType<ListEntryDto>>(
    () => [...baseColumns(t), { title: t('失效原因'), key: 'why', width: 110, render: (_, e) => (e.revokedAt ? t('手动撤销') : t('到期')) }],
    [t],
  );

  const submit = (values: AddForm) => {
    const input: CreateListEntryInput = {
      action: values.action,
      selectorType: values.selectorType,
      selectorValue: values.selectorValue.trim(),
      ttlMinutes: values.ttl,
      note: values.note?.trim() || undefined,
    };
    create.mutate(input, {
      onSuccess: (entry) => {
        message.success(entry.action === 'block' ? t('已封禁 {target}', { target: entry.selectorValue }) : t('已加白 {target}', { target: entry.selectorValue }));
        setOpen(false);
      },
      onError: (err) => message.error(errorMessage(err)),
    });
  };

  const active = lists.data?.active ?? [];
  const history = lists.data?.history ?? [];

  return (
    <>
      <Space style={{ marginBottom: 12 }} wrap>
        <Button type="primary" ghost icon={<PlusOutlined />} onClick={() => setOpen(true)}>
          {t('添加条目')}
        </Button>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('名单立即生效，不走版本历史。封禁用于明确的攻击来源；加白给合作方、探活和自己人。')}
        </Typography.Text>
      </Space>
      <Table<ListEntryDto> rowKey="id" size="small" columns={activeColumns} dataSource={active} loading={lists.isPending} pagination={false} scroll={{ x: 780 }} locale={{ emptyText: t('名单是空的。') }} />
      {history.length > 0 ? (
        <Collapse
          ghost
          style={{ marginTop: 8 }}
          items={[
            {
              key: 'history',
              label: <Typography.Text type="secondary">{t('已失效的条目（{n}）', { n: history.length })}</Typography.Text>,
              children: <Table<ListEntryDto> rowKey="id" size="small" columns={historyColumns} dataSource={history} pagination={false} scroll={{ x: 780 }} />,
            },
          ]}
        />
      ) : null}

      <Modal open={open} title={t('添加名单条目')} okText={t('添加')} cancelText={t('取消')} confirmLoading={create.isPending} onOk={() => form.submit()} onCancel={() => setOpen(false)} destroyOnClose>
        <Form<AddForm> form={form} layout="vertical" requiredMark={false} initialValues={{ action: 'block', selectorType: 'ip', ttl: 60 }} onFinish={submit}>
          <Form.Item name="action" label={t('动作')} rules={[{ required: true }]}>
            <Radio.Group
              optionType="button"
              options={[
                { value: 'block', label: t('封禁') },
                { value: 'allow', label: t('加白') },
              ]}
            />
          </Form.Item>
          <Space align="start" style={{ display: 'flex', gap: 12 }} styles={{ item: { flex: '0 0 130px' } }}>
            <Form.Item name="selectorType" label={t('类型')} rules={[{ required: true }]}>
              <Select
                options={(Object.keys(TYPE_LABEL) as SelectorType[]).map((k) => ({ value: k, label: t(TYPE_LABEL[k]) }))}
                onChange={() => form.setFieldValue('selectorValue', '')}
                aria-label={t('类型')}
              />
            </Form.Item>
            <Form.Item noStyle shouldUpdate={(prev, cur) => prev.selectorType !== cur.selectorType}>
              {({ getFieldValue }) => (
                <Form.Item name="selectorValue" label={t('目标')} rules={[{ required: true, whitespace: true, message: t('请填写目标') }]} style={{ flex: 1 }}>
                  <Input className="mshield-mono" placeholder={t(TYPE_PLACEHOLDER[getFieldValue('selectorType') as SelectorType] ?? '')} />
                </Form.Item>
              )}
            </Form.Item>
          </Space>
          <Form.Item name="ttl" label={t('有效期')} extra={t('到期后自动失效并进入历史。拿不准就选短一点，到期可以再加。')} rules={[{ required: true, message: t('请选择有效期') }]}>
            <Select options={TTL_OPTIONS.map((o) => ({ value: o.value, label: t(o.label) }))} aria-label={t('有效期')} />
          </Form.Item>
          <Form.Item name="note" label={t('备注')}>
            <Input maxLength={200} placeholder={t('为什么封它、为什么放行，写给自己和同事看')} />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
