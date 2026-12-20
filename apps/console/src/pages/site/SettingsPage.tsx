import { Alert, App as AntdApp, Button, Card, Descriptions, Form, Input, Popconfirm, Space, Typography } from 'antd';
import { useState } from 'react';
import { useNavigate, useOutletContext } from 'react-router';
import type { SiteDto } from '@mshield/protocol';
import { ApiError, api, errorDetailText, errorMessage } from '../../api/client';
import { eventQueryParams, useDeleteSite, useSiteKeys, useUpdateSite } from '../../api/queries';
import { CenteredLoading } from '../../components/Page';
import { parseHostnames } from '../sites/CreateSite';
import { sitePath } from '../../sites/siteNav';
import type { SiteOutletContext } from './SiteLayout';

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,30})?[a-z0-9]$/;
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

interface FormValues {
  name: string;
  slug: string;
  hostnamesText: string;
}

/** CSV 的一个字段：含逗号、引号、换行时用引号包起来，引号写两遍。 */
function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/**
 * 站点设置：改名、改路径短名、改主机名、导出事件、删除站点。
 * 改路径短名会让对外的访问地址跟着变，页面上要把这一点说清楚。
 */
export function SettingsPage() {
  const { site } = useOutletContext<SiteOutletContext>();
  const navigate = useNavigate();
  const { message } = AntdApp.useApp();
  const update = useUpdateSite(site.id);
  const remove = useDeleteSite();
  const keys = useSiteKeys(site.id);
  const [form] = Form.useForm<FormValues>();
  const [confirmName, setConfirmName] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const save = (values: FormValues) => {
    const hostnames = parseHostnames(values.hostnamesText);
    const body: Record<string, unknown> = {};
    if (values.name.trim() !== site.name) body.name = values.name.trim();
    if (values.slug.trim() !== site.slug) body.slug = values.slug.trim();
    if (JSON.stringify(hostnames) !== JSON.stringify(site.hostnames)) body.hostnames = hostnames;
    if (Object.keys(body).length === 0) {
      message.info('没有改动');
      return;
    }
    update.mutate(body, {
      onSuccess: () => {
        message.success('已保存');
        form.resetFields();
      },
      onError: (err) => message.error([errorMessage(err), err instanceof ApiError ? errorDetailText(err) : ''].filter(Boolean).join('：')),
    });
  };

  const exportCsv = async (): Promise<void> => {
    setExporting(true);
    setExportError(null);
    try {
      const from = new Date(Date.now() - 24 * 3600_000).toISOString();
      const rows: string[][] = [];
      let cursor: string | null | undefined;
      for (let page = 0; page < 100; page += 1) {
        const data = await api.get<{ items: Array<Record<string, unknown>>; nextCursor: string | null }>(`/sites/${site.id}/events`, eventQueryParams({}, from, cursor) as Record<string, string>);
        for (const e of data.items) {
          rows.push(['id', 'ts', 'kind', 'mode', 'action', 'wouldAction', 'reasons', 'score', 'ip', 'asn', 'country', 'method', 'path', 'status', 'ua', 'hasToken'].map((k) => String(e[k] ?? '')));
          const challenge = e.challenge as { type?: string; outcome?: string; ms?: number } | null | undefined;
          rows[rows.length - 1]!.push(challenge ? `${challenge.type ?? ''}/${challenge.outcome ?? ''}/${challenge.ms ?? ''}` : '');
        }
        if (!data.nextCursor) break;
        cursor = data.nextCursor;
      }
      const header = ['id', 'ts', 'kind', 'mode', 'action', 'wouldAction', 'reasons', 'score', 'ip', 'asn', 'country', 'method', 'path', 'status', 'ua', 'hasToken', 'challenge'];
      // reasons 在接口里是数组，上面被 String() 成了用逗号拼的串；换成分号拼，免得和 CSV 的逗号混在一起。
      const csv = [header, ...rows.map((r) => r.map((cell, i) => (i === 6 ? cell.replace(/,/g, ';') : cell)))]
        .map((r) => r.map(csvField).join(','))
        .join('\r\n');
      const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `mshield-${site.slug}-events-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
      message.success(`已导出 ${rows.length} 条事件`);
    } catch (err) {
      setExportError(errorMessage(err));
    } finally {
      setExporting(false);
    }
  };

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Form<FormValues> form={form} layout="vertical" requiredMark={false} initialValues={{ name: site.name, slug: site.slug, hostnamesText: site.hostnames.join('\n') }} onFinish={save}>
        <Card size="small" title="基本信息">
          <Form.Item name="name" label="站点名称" rules={[{ required: true, whitespace: true, message: '请填写站点名称' }, { max: 64, message: '最多 64 个字符' }]}>
            <Input maxLength={64} style={{ maxWidth: 360 }} />
          </Form.Item>
          <Form.Item
            name="slug"
            label="路径短名"
            extra={
              <>
                整站代理的访问地址是 <span className="mshield-mono">{`/s/<短名>/`}</span>。改了之后地址跟着变，3 到 32 个字符，只能用小写字母、数字和连字符。
              </>
            }
            rules={[{ required: true, message: '请填写路径短名' }, { pattern: SLUG_RE, message: '3 到 32 个字符，只能用小写字母、数字和连字符，两头不能是连字符' }]}
          >
            <Input className="mshield-mono" maxLength={32} style={{ maxWidth: 360 }} />
          </Form.Item>
          <Form.Item
            name="hostnamesText"
            label="主机名"
            extra="每行一个。用自有域名时，请求里的主机名要和这里的某一项一致。"
            rules={[
              {
                validator: (_, value: string | undefined) => {
                  const list = parseHostnames(value ?? '');
                  if (list.length === 0) return Promise.reject(new Error('至少填一个主机名'));
                  const bad = list.filter((h) => !HOSTNAME_RE.test(h));
                  return bad.length ? Promise.reject(new Error(`这几个不像域名：${bad.join('、')}`)) : Promise.resolve();
                },
              },
            ]}
          >
            <Input.TextArea rows={4} style={{ maxWidth: 480 }} />
          </Form.Item>
          <Button type="primary" htmlType="submit" loading={update.isPending}>
            保存
          </Button>
        </Card>
      </Form>

      <Card size="small" title="标识" loading={keys.isPending}>
        <Descriptions
          size="small"
          column={{ xs: 1, md: 2 }}
          items={[
            { key: 'id', label: '站点 ID', children: <span className="mshield-mono">{site.id}</span> },
            { key: 'key', label: 'siteKey', children: <Typography.Text copyable code className="mshield-mono">{site.siteKey}</Typography.Text> },
            { key: 'kid', label: '密钥编号', children: <span className="mshield-mono">{keys.data?.keyId ?? '—'}</span> },
            { key: 'created', label: '创建时间', children: new Date(site.createdAt).toLocaleString() },
          ]}
        />
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
          密钥的轮换在「<a href={sitePath(site.id, 'setup')}>接入指引</a>」里。
        </Typography.Paragraph>
      </Card>

      <Card size="small" title="导出">
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
          导出这个站点最近 24 小时的安全事件（CSV，最多 2 万条）。用 Excel 打开时中文不会乱码。
        </Typography.Paragraph>
        <Button loading={exporting} onClick={() => void exportCsv()}>
          导出最近 24 小时的事件
        </Button>
        {exportError ? <Alert type="error" showIcon style={{ marginTop: 12 }} message={exportError} /> : null}
      </Card>

      <Card size="small" title="删除站点" styles={{ header: { color: '#cf1322' } }}>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
          删除后：对外的访问地址立刻失效，策略、事件、密钥都不再可用，无法恢复。已经配在网站里的 siteKey 不会再指向任何站点。路径短名会被释放，别的站点可以用。
        </Typography.Paragraph>
        <Popconfirm
          title="删除站点"
          description={
            <div>
              <div style={{ marginBottom: 8 }}>输入站点名称 <span className="mshield-mono">{site.name}</span> 确认：</div>
              <Input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} placeholder={site.name} />
            </div>
          }
          okText="删除"
          okButtonProps={{ danger: true, disabled: confirmName !== site.name }}
          cancelText="取消"
          onConfirm={() =>
            remove.mutate(site.id, {
              onSuccess: () => {
                message.success('站点已删除');
                navigate('/sites');
              },
              onError: (err) => message.error(errorMessage(err)),
            })
          }
        >
          <Button danger loading={remove.isPending}>
            删除这个站点
          </Button>
        </Popconfirm>
      </Card>
    </Space>
  );
}

export type { SiteDto };
