import { Alert, App as AntdApp, Button, Card, Empty, Input, Popconfirm, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useState } from 'react';
import { SITE_MODE_LABELS, type AdminSiteDto, type SiteMode } from '@mshield/protocol';
import { useAdminPauseSite, useAdminSites, type AdminListQuery } from '../../api/queries';
import { ModeTag } from '../../components/tags';
import { fmtFullDateTime } from '../../components/fmt';
import { useT } from '../../i18n';
import { authErrorText } from '../auth/authErrors';

const PAGE_SIZE = 20;

const isSiteMode = (value: string): value is SiteMode => value in SITE_MODE_LABELS;

/** 系统管理 → 站点：全平台的站点，能暂停和恢复。这里看不到任何密钥。 */
export function AdminSitesTab() {
  const t = useT();
  const { message } = AntdApp.useApp();
  const [query, setQuery] = useState<AdminListQuery>({ query: '', page: 1, pageSize: PAGE_SIZE });
  const sites = useAdminSites(query);
  const pause = useAdminPauseSite();

  const search = (text: string) => setQuery((prev) => ({ ...prev, query: text.trim(), page: 1 }));

  const columns: ColumnsType<AdminSiteDto> = [
    {
      title: t('名称'),
      dataIndex: 'name',
      render: (name: string, row) => (
        <Space direction="vertical" size={0}>
          <span>{name}</span>
          <Typography.Text type="secondary" className="mshield-mono" style={{ fontSize: 12 }}>
            {row.slug}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: t('域名'),
      dataIndex: 'hostnames',
      render: (hostnames: string[]) => (
        <Space wrap size={[4, 4]}>
          {hostnames.map((h) => (
            <span key={h} className="mshield-mono" style={{ fontSize: 12 }}>
              {h}
            </span>
          ))}
        </Space>
      ),
    },
    { title: t('模式'), dataIndex: 'mode', width: 96, render: (mode: string) => (isSiteMode(mode) ? <ModeTag mode={mode} /> : mode) },
    {
      title: t('主人'),
      dataIndex: 'ownerEmail',
      width: 210,
      render: (email: string) => (
        <span className="mshield-mono" style={{ fontSize: 12 }}>
          {email}
        </span>
      ),
    },
    { title: t('创建时间'), dataIndex: 'createdAt', width: 160, render: (v: string) => <Typography.Text type="secondary">{fmtFullDateTime(v)}</Typography.Text> },
    {
      title: t('状态'),
      dataIndex: 'paused',
      width: 96,
      render: (paused: boolean) =>
        paused ? (
          <Tag color="warning" style={{ marginInlineEnd: 0 }}>
            {t('已暂停')}
          </Tag>
        ) : (
          <Tag color="success" style={{ marginInlineEnd: 0 }}>
            {t('正常')}
          </Tag>
        ),
    },
    {
      title: t('操作'),
      key: 'actions',
      width: 96,
      render: (_, row) => (
        <Popconfirm
          title={row.paused ? t('恢复这个站点？') : t('暂停这个站点？')}
          description={row.paused ? t('恢复后重新按它的策略做防护。') : t('暂停后这个站点的防护接口一律按「站点没有开启防护」处理，访客不再被验证和拦截。')}
          okText={row.paused ? t('恢复') : t('暂停')}
          okButtonProps={{ danger: !row.paused }}
          cancelText={t('取消')}
          onConfirm={() =>
            pause.mutate(
              { id: row.id, body: { paused: !row.paused } },
              {
                onSuccess: () => message.success(row.paused ? t('已恢复 {name}', { name: row.name }) : t('已暂停 {name}', { name: row.name })),
                onError: (err) => message.error(authErrorText(err, t)),
              },
            )
          }
        >
          <Button type="link" size="small" danger={!row.paused} loading={pause.isPending && pause.variables?.id === row.id}>
            {row.paused ? t('恢复') : t('暂停')}
          </Button>
        </Popconfirm>
      ),
    },
  ];

  return (
    <Card size="small" title={t('站点')}>
      <Input.Search allowClear placeholder={t('搜索名称、域名或主人邮箱')} aria-label={t('搜索站点')} style={{ maxWidth: 340, marginBottom: 12 }} defaultValue={query.query} onSearch={search} />
      {sites.error ? (
        <Alert
          type="error"
          showIcon
          message={t('站点列表加载失败')}
          description={authErrorText(sites.error, t)}
          action={
            <Button size="small" onClick={() => void sites.refetch()}>
              {t('重试')}
            </Button>
          }
        />
      ) : (
        <Table<AdminSiteDto>
          rowKey="id"
          size="small"
          columns={columns}
          dataSource={sites.data?.items ?? []}
          loading={sites.isPending}
          pagination={{
            current: query.page,
            pageSize: query.pageSize,
            total: sites.data?.total ?? 0,
            showSizeChanger: false,
            showTotal: (total) => t('共 {n} 个站点', { n: total }),
            onChange: (page) => setQuery((prev) => ({ ...prev, page })),
          }}
          scroll={{ x: 980 }}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query.query ? t('没有匹配「{q}」的站点', { q: query.query }) : t('还没有站点')} /> }}
        />
      )}
    </Card>
  );
}
