import { Alert, App as AntdApp, Button, Card, Descriptions, Form, Input, Popconfirm, Space, Typography } from 'antd';
import { useState } from 'react';
import { useNavigate, useOutletContext } from 'react-router';
import type { SiteDto } from '@mshield/protocol';
import { ApiError, api, errorDetailText, errorMessage } from '../../api/client';
import { eventQueryParams, useDeleteSite, useSiteKeys, useUpdateSite, useUpdateSiteAlertEmail } from '../../api/queries';
import { fmtFullDateTime } from '../../components/fmt';
import { CenteredLoading } from '../../components/Page';
import { useT } from '../../i18n';
import { parseHostnames } from '../sites/CreateSite';
import { sitePath } from '../../sites/siteNav';
import type { SiteOutletContext } from './SiteLayout';

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,30})?[a-z0-9]$/;
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** 告警邮箱：只做最基本的形状检查，能不能收信由服务端发信时才知道。 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
  const t = useT();
  const { site } = useOutletContext<SiteOutletContext>();
  const navigate = useNavigate();
  const { message } = AntdApp.useApp();
  const update = useUpdateSite(site.id);
  const remove = useDeleteSite();
  const keys = useSiteKeys(site.id);
  const alertUpdate = useUpdateSiteAlertEmail(site.id);
  const [form] = Form.useForm<FormValues>();
  const [confirmName, setConfirmName] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  // 告警邮箱是就地编辑的：null 表示还没改过，用站点上的值。
  const [alertDraft, setAlertDraft] = useState<string | null>(null);
  const savedAlertEmail = ((site as SiteDto & { alertEmail?: string | null }).alertEmail ?? '').trim();
  const alertEmail = alertDraft ?? savedAlertEmail;
  const alertError = alertEmail.trim() !== '' && !EMAIL_RE.test(alertEmail.trim()) ? t('这不像一个邮箱地址') : null;

  const saveAlertEmail = () => {
    const value = alertEmail.trim();
    if (value === savedAlertEmail) {
      message.info(t('没有改动'));
      return;
    }
    alertUpdate.mutate(value, {
      onSuccess: () => {
        // 保存成功后把草稿固定在刚存下的值上：站点的缓存还要重新拉一次，留给它去追，输入框先别跳回旧值。
        setAlertDraft(value);
        message.success(value ? t('告警邮箱已保存') : t('已清空告警邮箱，不再发信'));
      },
      onError: (err) => message.error([errorMessage(err), err instanceof ApiError ? errorDetailText(err) : ''].filter(Boolean).join('：')),
    });
  };

  const save = (values: FormValues) => {
    const hostnames = parseHostnames(values.hostnamesText);
    const body: Record<string, unknown> = {};
    if (values.name.trim() !== site.name) body.name = values.name.trim();
    if (values.slug.trim() !== site.slug) body.slug = values.slug.trim();
    if (JSON.stringify(hostnames) !== JSON.stringify(site.hostnames)) body.hostnames = hostnames;
    if (Object.keys(body).length === 0) {
      message.info(t('没有改动'));
      return;
    }
    update.mutate(body, {
      onSuccess: () => {
        message.success(t('已保存'));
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
      // CSV 的表头是给 Excel/脚本读的字段名，不翻译：换了名字，别人写好的透视表就断了。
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
      message.success(t('已导出 {n} 条事件', { n: rows.length }));
    } catch (err) {
      setExportError(errorMessage(err));
    } finally {
      setExporting(false);
    }
  };

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Form<FormValues> form={form} layout="vertical" requiredMark={false} initialValues={{ name: site.name, slug: site.slug, hostnamesText: site.hostnames.join('\n') }} onFinish={save}>
        <Card size="small" title={t('基本信息')}>
          <Form.Item name="name" label={t('站点名称')} rules={[{ required: true, whitespace: true, message: t('请填写站点名称') }, { max: 64, message: t('最多 64 个字符') }]}>
            <Input maxLength={64} style={{ maxWidth: 360 }} />
          </Form.Item>
          <Form.Item
            name="slug"
            label={t('路径短名')}
            extra={
              <>
                {t('站点的短标识（')}
                <span className="mshield-mono">{`/s/<短名>/`}</span>
                {t(' 这种地址里用的就是它），3 到 32 个字符，只能用小写字母、数字和连字符。它是全局唯一的，改了不影响已经嵌在网页里的 siteKey。')}
              </>
            }
            rules={[{ required: true, message: t('请填写路径短名') }, { pattern: SLUG_RE, message: t('3 到 32 个字符，只能用小写字母、数字和连字符，两头不能是连字符') }]}
          >
            <Input className="mshield-mono" maxLength={32} style={{ maxWidth: 360 }} />
          </Form.Item>
          <Form.Item
            name="hostnamesText"
            label={t('主机名')}
            extra={t('每行一个。用自有域名时，请求里的主机名要和这里的某一项一致。')}
            rules={[
              {
                validator: (_, value: string | undefined) => {
                  const list = parseHostnames(value ?? '');
                  if (list.length === 0) return Promise.reject(new Error(t('至少填一个主机名')));
                  const bad = list.filter((h) => !HOSTNAME_RE.test(h));
                  return bad.length ? Promise.reject(new Error(t('这几个不像域名：{list}', { list: bad.join('、') }))) : Promise.resolve();
                },
              },
            ]}
          >
            <Input.TextArea rows={4} style={{ maxWidth: 480 }} />
          </Form.Item>
          <Button type="primary" htmlType="submit" loading={update.isPending}>
            {t('保存')}
          </Button>
        </Card>
      </Form>

      <Card size="small" title={t('告警接收邮箱')}>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
          {t('攻击迹象达到阈值时，给这个邮箱发一封信，说明被攻击的站点、时间和最近的处置情况。')}
          <br />
          {t('同一个站点 30 分钟内最多一封；只在最近 5 分钟里被拒绝的请求占比过半、而且数量不少的时候才发，避免正常波动也来骚扰你。')}
        </Typography.Paragraph>
        <Space wrap align="start">
          <Input
            value={alertEmail}
            onChange={(e) => setAlertDraft(e.target.value)}
            placeholder={t('security@example.com（留空表示不发）')}
            status={alertError ? 'error' : undefined}
            style={{ width: 320 }}
            maxLength={254}
            aria-label={t('告警接收邮箱')}
            type="email"
            autoComplete="email"
          />
          <Button type="primary" loading={alertUpdate.isPending} disabled={alertError !== null} onClick={saveAlertEmail}>
            {t('保存')}
          </Button>
          {savedAlertEmail && alertEmail !== '' ? (
            <Button
              disabled={alertUpdate.isPending}
              onClick={() => {
                setAlertDraft('');
                alertUpdate.mutate('', { onSuccess: () => message.success(t('已清空告警邮箱，不再发信')) });
              }}
            >
              {t('清空')}
            </Button>
          ) : null}
        </Space>
        {alertError ? (
          <Alert type="error" showIcon style={{ marginTop: 12 }} message={alertError} />
        ) : (
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
            {savedAlertEmail ? t('当前：{email}。留空保存就是关掉告警邮件。', { email: savedAlertEmail }) : t('现在是空的：达到阈值也不发信。')}
          </Typography.Paragraph>
        )}
      </Card>

      <Card size="small" title={t('标识')} loading={keys.isPending}>
        <Descriptions
          size="small"
          column={{ xs: 1, md: 2 }}
          items={[
            { key: 'id', label: t('站点 ID'), children: <span className="mshield-mono">{site.id}</span> },
            { key: 'key', label: 'siteKey', children: <Typography.Text copyable code className="mshield-mono">{site.siteKey}</Typography.Text> },
            { key: 'kid', label: t('密钥编号'), children: <span className="mshield-mono">{keys.data?.keyId ?? '—'}</span> },
            { key: 'created', label: t('创建时间'), children: fmtFullDateTime(site.createdAt) },
          ]}
        />
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
          {t('密钥的轮换在「')}
          <a href={sitePath(site.id, 'setup')}>{t('接入指引')}</a>
          {t('」里。')}
        </Typography.Paragraph>
      </Card>

      <Card size="small" title={t('导出')}>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
          {t('导出这个站点最近 24 小时的安全事件（CSV，最多 2 万条）。用 Excel 打开时中文不会乱码。')}
        </Typography.Paragraph>
        <Button loading={exporting} onClick={() => void exportCsv()}>
          {t('导出最近 24 小时的事件')}
        </Button>
        {exportError ? <Alert type="error" showIcon style={{ marginTop: 12 }} message={exportError} /> : null}
      </Card>

      <Card size="small" title={t('删除站点')} styles={{ header: { color: '#cf1322' } }}>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
          {t('删除后：策略、事件、密钥都不再可用，无法恢复。已经配在网站里的 siteKey 不会再指向任何站点。路径短名会被释放，别的站点可以用。')}
        </Typography.Paragraph>
        <Popconfirm
          title={t('删除站点')}
          description={
            <div>
              <div style={{ marginBottom: 8 }}>
                {t('输入站点名称')} <span className="mshield-mono">{site.name}</span> {t('确认：')}
              </div>
              <Input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} placeholder={site.name} />
            </div>
          }
          okText={t('删除')}
          okButtonProps={{ danger: true, disabled: confirmName !== site.name }}
          cancelText={t('取消')}
          onConfirm={() =>
            remove.mutate(site.id, {
              onSuccess: () => {
                message.success(t('站点已删除'));
                navigate('/sites');
              },
              onError: (err) => message.error(errorMessage(err)),
            })
          }
        >
          <Button danger loading={remove.isPending}>
            {t('删除这个站点')}
          </Button>
        </Popconfirm>
      </Card>
    </Space>
  );
}

export type { SiteDto };
