import { Alert, Button, Modal, Popconfirm, Space, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import type { ColumnsType } from 'antd/es/table';
import type { PolicyDocument, PolicyVersionDto } from '@mshield/protocol';
import { errorMessage } from '../../../api/client';
import { usePolicy, usePolicyVersions, useRollbackPolicy } from '../../../api/queries';
import { fmtFullDateTime } from '../../../components/fmt';
import { CenteredLoading } from '../../../components/Page';

const SECTION_LABELS: { key: keyof PolicyDocument; label: string }[] = [
  { key: 'mode', label: '处置模式' },
  { key: 'thresholds', label: '分级阈值' },
  { key: 'rateLimits', label: '速率限制' },
  { key: 'token', label: '令牌' },
  { key: 'pow', label: '工作量证明' },
  { key: 'challenge', label: '验证设置' },
  { key: 'searchEngineBots', label: '搜索引擎蜘蛛' },
  { key: 'pathRules', label: '路径规则' },
];

/** 两个策略文档有哪些部分不一样。返回中文名称列表。 */
export function changedSections(a: PolicyDocument, b: PolicyDocument): string[] {
  return SECTION_LABELS.filter(({ key }) => JSON.stringify(a[key]) !== JSON.stringify(b[key])).map(({ label }) => label);
}

/** 版本历史：谁在什么时候改了什么。任何历史版本都能回退，回退本身也会记成一个新版本。 */
export function VersionsSection({ siteId }: { siteId: string }) {
  const versions = usePolicyVersions(siteId);
  const policy = usePolicy(siteId);
  const rollback = useRollbackPolicy(siteId);
  const [viewing, setViewing] = useState<PolicyVersionDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const active = policy.data?.activeVersion;

  const columns: ColumnsType<PolicyVersionDto> = [
    {
      title: '版本',
      dataIndex: 'version',
      width: 190,
      render: (version: number, row) => (
        <Space size={4} wrap>
          <span className="mshield-mono">v{version}</span>
          {version === active ? (
            <Tag color="success" style={{ marginInlineEnd: 0 }}>
              当前生效
            </Tag>
          ) : null}
          {row.temporary ? (
            <Tag color="warning" style={{ marginInlineEnd: 0 }}>
              临时
            </Tag>
          ) : null}
        </Space>
      ),
    },
    { title: '说明', dataIndex: 'note', render: (n: string | null) => n ?? <span style={{ opacity: 0.45 }}>—</span> },
    { title: '操作人', dataIndex: 'createdByEmail', width: 170, render: (email: string | null) => email ?? '—' },
    { title: '时间', dataIndex: 'createdAt', width: 170, render: (iso: string) => <Typography.Text type="secondary">{fmtFullDateTime(iso)}</Typography.Text> },
    {
      title: '',
      key: 'actions',
      width: 150,
      render: (_, row) => (
        <Space size={0}>
          <Button type="link" size="small" style={{ padding: 0 }} onClick={() => setViewing(row)}>
            查看
          </Button>
          {row.version !== active ? (
            <Popconfirm
              title={`回退到 v${row.version}？`}
              description="会用这个版本的内容再存一个新版本，处置模式也会跟着回去。"
              okText="回退"
              cancelText="取消"
              onConfirm={() =>
                rollback.mutate(
                  { version: row.version },
                  {
                    onSuccess: () => {
                      setViewing(null);
                      setError(null);
                    },
                    onError: (err) => setError(errorMessage(err)),
                  },
                )
              }
            >
              <Button type="link" size="small" loading={rollback.isPending && rollback.variables?.version === row.version}>
                回退
              </Button>
            </Popconfirm>
          ) : null}
        </Space>
      ),
    },
  ];

  const changed = viewing && policy.data ? changedSections(viewing.document, policy.data.effective) : [];

  return (
    <>
      {error ? (
        <Alert type="error" showIcon closable style={{ marginBottom: 8 }} message={error} onClose={() => setError(null)} />
      ) : null}
      <Table<PolicyVersionDto>
        rowKey="version"
        size="small"
        columns={columns}
        dataSource={versions.data ?? []}
        loading={versions.isPending}
        pagination={{ pageSize: 8, hideOnSinglePage: true }}
        scroll={{ x: 780 }}
      />
      <Modal open={viewing !== null} title={viewing ? `策略 v${viewing.version}` : ''} footer={null} width={900} onCancel={() => setViewing(null)} destroyOnClose>
        {viewing && policy.data ? (
          <>
            {changed.length > 0 ? (
              <Typography.Paragraph>
                和当前生效的版本相比，不同之处在：<Typography.Text strong>{changed.join('、')}</Typography.Text>
              </Typography.Paragraph>
            ) : (
              <Typography.Paragraph type="secondary">内容和当前生效的版本完全一样。</Typography.Paragraph>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div>
                <Typography.Title level={5} style={{ marginTop: 0 }}>
                  v{viewing.version}
                </Typography.Title>
                <pre className="mshield-pre">{JSON.stringify(viewing.document, null, 2)}</pre>
              </div>
              <div>
                <Typography.Title level={5} style={{ marginTop: 0 }}>
                  当前生效 v{policy.data.activeVersion}
                </Typography.Title>
                <pre className="mshield-pre">{JSON.stringify(policy.data.effective, null, 2)}</pre>
              </div>
            </div>
          </>
        ) : (
          <CenteredLoading />
        )}
      </Modal>
    </>
  );
}
