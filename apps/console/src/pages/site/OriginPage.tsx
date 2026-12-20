import { Alert, App as AntdApp, Button, Card, Col, Descriptions, Input, Modal, Popconfirm, Row, Space, Switch, Tabs, Tag, Typography } from 'antd';
import { CheckCircleFilled, CloseCircleFilled, KeyOutlined, ReloadOutlined, SafetyOutlined } from '@ant-design/icons';
import { useEffect, useState, type ReactNode } from 'react';
import { useOutletContext } from 'react-router';
import type { OriginCheckResult, OriginProbeResult } from '@mshield/protocol';
import { errorMessage } from '../../api/client';
import { useOriginCheck, useRotateOriginKey, useUpdateOrigin } from '../../api/queries';
import { CenteredLoading } from '../../components/Page';
import { fmtFullDateTime, fmtMs } from '../../components/fmt';
import type { SiteOutletContext } from './SiteLayout';
import { SIGNATURE_RULES, expressSnippet, fastifySnippet } from './origin/snippets';

function ProbeCell({ r }: { r: OriginProbeResult }) {
  if (r.error) {
    return (
      <Space size={6} wrap>
        <CloseCircleFilled style={{ color: '#cf1322' }} />
        <span>连不上：{r.error}</span>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          耗时 {fmtMs(r.ms)}
        </Typography.Text>
      </Space>
    );
  }
  const good = r.ok || r.status === 401 || r.status === 403;
  return (
    <Space size={6} wrap>
      {r.ok ? <CheckCircleFilled style={{ color: '#389e0d' }} /> : <CloseCircleFilled style={{ color: r.status === 403 || r.status === 401 ? '#faad14' : '#cf1322' }} />}
      <span>
        HTTP {r.status}
        {r.status === 401 || r.status === 403 ? '（被拒绝）' : r.status !== null && r.status >= 300 && r.status < 400 ? '（跳转）' : ''}
      </span>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        耗时 {fmtMs(r.ms)}
      </Typography.Text>
    </Space>
  );
}

function CodeBlock({ code }: { code: string }) {
  return <Typography.Paragraph copyable={{ text: code }} style={{ marginBottom: 0 }}><pre className="mshield-pre">{code}</pre></Typography.Paragraph>;
}

/** 新密钥的展示：只在创建或轮换成功后弹一次。 */
function SecretModal({ secret, onClose }: { secret: { keyId: string; secret: string; what: string } | null; onClose: () => void }) {
  return (
    <Modal open={secret !== null} title={secret?.what ?? ''} onOk={onClose} onCancel={onClose} okText="我已保存" cancelButtonProps={{ style: { display: 'none' } }} destroyOnClose>
      {secret ? (
        <>
          <Alert type="warning" showIcon message="密钥只显示这一次" description="关掉这个窗口后就再也看不到了。丢了可以轮换，旧密钥会立即作废。" style={{ marginBottom: 16 }} />
          <Descriptions
            column={1}
            size="small"
            items={[
              { key: 'id', label: '密钥编号', children: <span className="mshield-mono">{secret.keyId}</span> },
              { key: 'secret', label: '密钥', children: <Typography.Text copyable code className="mshield-mono">{secret.secret}</Typography.Text> },
            ]}
          />
        </>
      ) : null}
    </Modal>
  );
}

export function OriginPage() {
  const { site } = useOutletContext<SiteOutletContext>();
  const origin = site.origin;
  const update = useUpdateOrigin(site.id);
  const rotate = useRotateOriginKey(site.id);
  const check = useOriginCheck(site.id);
  const { message } = AntdApp.useApp();

  const [url, setUrl] = useState(origin?.url ?? '');
  const [requireSignature, setRequireSignature] = useState(origin?.requireSignature ?? true);
  const [secret, setSecret] = useState<{ keyId: string; secret: string; what: string } | null>(null);

  useEffect(() => {
    setUrl(origin?.url ?? '');
    setRequireSignature(origin?.requireSignature ?? true);
  }, [origin?.url, origin?.requireSignature]);

  const trimmed = url.trim();
  const dirty = origin ? trimmed !== origin.url || requireSignature !== origin.requireSignature : trimmed !== '';

  const save = () => {
    update.mutate(
      { ...(trimmed ? { url: trimmed } : {}), requireSignature },
      {
        onSuccess: (res) => {
          message.success('源站已保存');
          if (res.originSecret) setSecret({ ...res.originSecret, what: '源站签名密钥' });
        },
        onError: (err) => message.error(errorMessage(err)),
      },
    );
  };

  const doRotate = () => {
    rotate.mutate(undefined, {
      onSuccess: (res) => setSecret({ ...res, what: '新的源站签名密钥' }),
      onError: (err) => message.error(errorMessage(err)),
    });
  };

  const tabItems = [
    { key: 'express', label: 'Node.js · Express', children: <CodeBlock code={expressSnippet(origin?.keyId ?? '')} /> },
    { key: 'fastify', label: 'Node.js · Fastify', children: <CodeBlock code={fastifySnippet(origin?.keyId ?? '')} /> },
    {
      key: 'rules',
      label: '其它语言：签名规则',
      children: (
        <Descriptions
          column={1}
          size="small"
          bordered
          items={SIGNATURE_RULES.map((r) => ({ key: r.title, label: r.title, children: <span className="mshield-mono" style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{r.body}</span> }))}
        />
      ),
    },
  ];

  const section = (title: ReactNode, children: ReactNode, extra?: ReactNode) => (
    <Card size="small" title={title} extra={extra} style={{ marginBottom: 16 }}>
      {children}
    </Card>
  );

  return (
    <>
      {section(
        <span>
          <SafetyOutlined /> 源站地址
        </span>,
        <Row gutter={[16, 16]} align="bottom">
          <Col xs={24} lg={14}>
            <div style={{ fontSize: 13, marginBottom: 4 }}>地址</div>
            <Input
              className="mshield-mono"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://origin.example.com"
              status={update.error ? 'error' : undefined}
              disabled={update.isPending}
              aria-label="源站地址"
            />
            <div style={{ fontSize: 12, opacity: 0.6, marginTop: 4 }}>
              {origin?.kind === 'traesite' ? '识别为 trae-deploy 上的应用，必须是 https。' : '只填协议、域名和端口。生产环境不允许指向内网或本机。'}
            </div>
          </Col>
          <Col xs={24} lg={7}>
            <Space align="start" size={8}>
              <Switch checked={requireSignature} onChange={setRequireSignature} disabled={update.isPending} aria-label="源站校验网关签名" />
              <span>
                源站校验网关签名
                <br />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  开启后，绕过网关直连源站的请求会被拒绝
                </Typography.Text>
              </span>
            </Space>
          </Col>
          <Col xs={24} lg={3}>
            <Button type="primary" block disabled={!dirty || !trimmed} loading={update.isPending} onClick={save}>
              保存
            </Button>
          </Col>
        </Row>,
      )}

      {origin ? (
        section(
          <span>
            <KeyOutlined /> 签名密钥
          </span>,
          origin.requireSignature ? (
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              <Descriptions
                column={1}
                size="small"
                items={[
                  { key: 'id', label: '当前密钥编号', children: <span className="mshield-mono">{origin.keyId}</span> },
                  { key: 'at', label: '启用时间', children: fmtFullDateTime(origin.keyCreatedAt) },
                ]}
              />
              <div>
                <Popconfirm
                  title="轮换密钥？"
                  description="旧密钥会立即作废。还没换上新密钥的源站，会开始拒绝网关的请求。"
                  okText="轮换"
                  okButtonProps={{ danger: true }}
                  cancelText="取消"
                  onConfirm={doRotate}
                >
                  <Button danger ghost icon={<ReloadOutlined />} loading={rotate.isPending}>
                    轮换密钥
                  </Button>
                </Popconfirm>
              </div>
              <Tabs size="small" items={tabItems} />
            </Space>
          ) : (
            <Typography.Text type="secondary">这个站点没有要求源站校验签名，所以用不到密钥。打开上面的开关后，这里会给出校验代码。</Typography.Text>
          ),
        )
      ) : (
        <Alert type="info" showIcon style={{ marginBottom: 16 }} message="还没有配置源站" description="填好地址并保存。如果打开了「校验网关签名」，保存后会给你密钥和校验代码。" />
      )}

      {origin ? (
        section(
          <span>连通性检测与绕过测试</span>,
          check.isPending ? (
            <CenteredLoading tip="正在访问源站…" />
          ) : check.data ? (
            <CheckResultView result={check.data} />
          ) : null,
          <Button icon={<ReloadOutlined />} onClick={() => check.mutate()} loading={check.isPending} disabled={dirty}>
            开始检测
          </Button>,
        )
      ) : null}

      <SecretModal secret={secret} onClose={() => setSecret(null)} />
    </>
  );
}

function CheckResultView({ result }: { result: OriginCheckResult }) {
  const tone = result.bypassProtected === false ? 'warning' : result.bypassProtected === true ? 'success' : result.signed.ok ? 'info' : 'error';
  return (
    <>
      <Alert type={tone} showIcon message={result.summary} style={{ marginBottom: 12 }} />
      <Descriptions
        column={1}
        size="small"
        bordered
        items={[
          { key: 'signed', label: '带网关签名访问源站', children: <ProbeCell r={result.signed} /> },
          { key: 'unsigned', label: '不带签名访问源站', children: result.unsigned ? <ProbeCell r={result.unsigned} /> : <Typography.Text type="secondary">未检测：站点没有要求源站校验签名</Typography.Text> },
          { key: 'at', label: '检测时间', children: fmtFullDateTime(result.checkedAt) },
        ]}
      />
      {result.bypassProtected === false ? (
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
          源站对不带签名的请求也放行，说明还没装校验代码。攻击者只要知道源站地址，就能绕过网关。
        </Typography.Paragraph>
      ) : null}
      {result.requireSignature && result.bypassProtected === null && !result.signed.error ? (
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
          带签名能通，但不带签名的结果不像「校验通过」也不像「拒绝」，无法判断防绕过是否生效。
        </Typography.Paragraph>
      ) : null}
    </>
  );
}
