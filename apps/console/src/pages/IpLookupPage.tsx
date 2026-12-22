import { Button, Card, Col, Descriptions, Input, Progress, Row, Space, Table, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { SearchOutlined } from '@ant-design/icons';
import { ApiError, errorMessage } from '../api/client';
import { useIpLookup, useSites } from '../api/queries';
import { CenteredLoading, PageHeader } from '../components/Page';
import { sitePath } from '../sites/siteNav';
import { fmtInt } from '../components/fmt';

/**
 * IP 查询：一个访客在当前账号所有站点里的信誉和最近 24 小时的行为。
 * 从安全事件、实时页的来源排行里点 IP，都是带着参数进来（?ip=…），落地就自动查询。
 */
export function IpLookupPage() {
  const [params, setParams] = useSearchParams();
  const initial = params.get('ip') ?? '';
  const [input, setInput] = useState(initial);
  const [target, setTarget] = useState(initial);
  const lookup = useIpLookup(target);
  const sites = useSites();
  const navigate = useNavigate();

  // 地址栏里的 ?ip= 变了就跟着查（比如在别的页面时用浏览器的前进后退切换）。
  // 只在挂载时读一次的话，这种情况下页面会停在旧结果上。
  useEffect(() => {
    const value = params.get('ip') ?? '';
    setInput(value);
    setTarget(value);
  }, [params]);

  const search = (): void => {
    const value = input.trim();
    setTarget(value);
    setParams(value ? { ip: value } : {});
  };

  const rep = lookup.data?.reputation ?? null;
  const notFound = lookup.error instanceof ApiError && lookup.error.status === 422;

  return (
    <div className="mshield-page">
      <PageHeader title="IP 查询" desc="查一个访客的信誉和最近 24 小时在你所有站点上的行为。" />
      <Card size="small">
        <Space.Compact style={{ width: '100%', maxWidth: 520 }}>
          <Input value={input} onChange={(e) => setInput(e.target.value)} onPressEnter={search} placeholder="IPv4 或 IPv6，例如 203.0.113.7" allowClear aria-label="IP 地址" />
          <Button type="primary" icon={<SearchOutlined />} onClick={search}>
            查询
          </Button>
        </Space.Compact>
      </Card>

      <div style={{ marginTop: 16 }}>
        {!target ? (
          <Card size="small">
            <Typography.Text type="secondary">输入一个 IP 开始查询。</Typography.Text>
          </Card>
        ) : lookup.isPending ? (
          <CenteredLoading />
        ) : lookup.error ? (
          <Card size="small">
            <Typography.Text type="danger">{notFound ? '这不是一个合法的 IP 地址。' : errorMessage(lookup.error)}</Typography.Text>
          </Card>
        ) : lookup.data ? (
          <Row gutter={[16, 16]}>
            <Col xs={24} xl={10}>
              <Card size="small" title={<span className="mshield-mono">{lookup.data.ip}</span>}>
                <Descriptions
                  size="small"
                  column={1}
                  items={[
                    { key: 'prefix', label: '所属网段', children: <span className="mshield-mono">{lookup.data.prefix ?? '—'}</span> },
                    {
                      key: 'rep',
                      label: '信誉分',
                      children: rep ? (
                        <Space direction="vertical" size={4} style={{ width: '100%' }}>
                          <Progress percent={rep.score} size="small" status={rep.score < 30 ? 'exception' : rep.score > 70 ? 'success' : 'normal'} format={(p) => `${p}`} />
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            通过 {fmtInt(rep.passed)} · 失败 {fmtInt(rep.failed)} · 被拒 {fmtInt(rep.blocked)}，更新于 {new Date(rep.updatedAt).toLocaleString()}
                          </Typography.Text>
                        </Space>
                      ) : (
                        <Typography.Text type="secondary">还没有记录。通过验证会加分，验证失败和被拒绝会扣分。</Typography.Text>
                      ),
                    },
                    { key: '24h', label: '最近 24 小时', children: `${fmtInt(lookup.data.events24h)} 个请求，其中 ${fmtInt(lookup.data.blocked24h)} 个被拒绝` },
                  ]}
                />
              </Card>
            </Col>
            <Col xs={24} xl={14}>
              <Card size="small" title="在各站点的安全事件里查看" extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>最近 24 小时</Typography.Text>}>
                <Table<ServiceRow>
                  size="small"
                  rowKey="id"
                  pagination={false}
                  dataSource={(sites.data ?? []).map((s) => ({ id: s.id, name: s.name, mode: s.mode }))}
                  columns={[
                    { title: '站点', dataIndex: 'name' },
                    { title: '处置模式', dataIndex: 'mode', width: 100, render: (m: string) => <Tag style={{ marginInlineEnd: 0 }}>{({ observe: '观察', protect: '防护', emergency: '紧急', off: '关闭' } as Record<string, string>)[m] ?? m}</Tag> },
                    {
                      title: '',
                      width: 120,
                      render: (_, row) => (
                        <a onClick={() => navigate(`${sitePath(row.id, 'events')}?range=24h&ip=${encodeURIComponent(lookup.data!.ip)}`)}>看事件</a>
                      ),
                    },
                  ]}
                />
              </Card>
            </Col>
          </Row>
        ) : null}
      </div>
    </div>
  );
}

interface ServiceRow {
  id: string;
  name: string;
  mode: string;
}
