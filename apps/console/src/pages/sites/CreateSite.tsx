import { Alert, Button, Card, Form, Input, Radio, Result, Space, Steps, Switch, Tag, Typography } from 'antd';
import { useNavigate } from 'react-router';
import { useMemo, useState } from 'react';
import type { CreateSiteResult, SiteMode } from '@mshield/protocol';
import { SITE_MODE_HINTS, SITE_MODE_LABELS } from '@mshield/protocol';
import { ApiError, errorDetailText, errorMessage } from '../../api/client';
import { useCreateSite } from '../../api/queries';
import { sitePath } from '../../sites/siteNav';

interface FormValues {
  name: string;
  hostnamesText: string;
  originUrl?: string;
  requireSignature: boolean;
  initialMode: SiteMode;
}

const MODES: SiteMode[] = ['observe', 'protect', 'off'];
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** 解析主机名输入：每行一个，也接受逗号和空格分隔。统一转小写并去重。 */
export function parseHostnames(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n|[,，\s]+/)) {
    const h = raw.trim().toLowerCase();
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

/**
 * 新建站点的向导：基本信息 → 源站 → 初始策略 → 完成。
 * 最后一步把接入要做的事、和只显示一次的源站密钥交代清楚。
 */
export function CreateSiteWizard({ onDone }: { onDone: () => void }) {
  const navigate = useNavigate();
  const [form] = Form.useForm<FormValues>();
  const create = useCreateSite();
  const [step, setStep] = useState(0);
  const [result, setResult] = useState<CreateSiteResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const hostnamesText = Form.useWatch('hostnamesText', form) ?? '';
  const hostnames = useMemo(() => parseHostnames(hostnamesText), [hostnamesText]);
  const traesite = hostnames.some((h) => h.endsWith('.traesite.cn'));

  const reset = () => {
    setStep(0);
    setResult(null);
    setFailure(null);
    create.reset();
    form.resetFields();
  };

  const next = async (fields: (keyof FormValues)[]) => {
    try {
      await form.validateFields(fields);
      setFailure(null);
      setStep((s) => s + 1);
    } catch {
      // 校验没过时表单自己会标红，停在这一步。
    }
  };

  const submit = async () => {
    // 参数必须是 true：前两步的表单项到这一步已经卸载，不带参数只会拿到当前挂载的字段（也就是只有 initialMode）。
    const all = form.getFieldsValue(true) as FormValues;
    const originUrl = (all.originUrl ?? '').trim();
    try {
      const created = await create.mutateAsync({
        name: all.name.trim(),
        hostnames: parseHostnames(all.hostnamesText ?? ''),
        origin: originUrl ? { url: originUrl, requireSignature: all.requireSignature } : null,
        initialMode: all.initialMode,
      });
      setResult(created);
      setStep(3);
    } catch (err) {
      // 站名或主机名的冲突（409）、格式问题（400）出在第一步；源站地址的规则（422）出在第二步。退回去改，并把原因说清楚。
      if (err instanceof ApiError) {
        setFailure([err.message, errorDetailText(err)].filter(Boolean).join('：'));
        if (err.status === 409 || err.status === 400) setStep(0);
        else if (err.status === 422) setStep(1);
      } else {
        // 不是接口报的错也要让人看见，不能悄悄吞掉。
        setFailure(errorMessage(err));
      }
    }
  };

  return (
    <>
      <Card size="small" style={{ marginBottom: 16, position: 'sticky', top: 56, zIndex: 6 }}>
        <Steps size="small" current={step} items={[{ title: '基本信息' }, { title: '源站' }, { title: '初始策略' }, { title: '完成' }]} />
      </Card>

      <Card>
        <Form<FormValues>
          form={form}
          layout="vertical"
          requiredMark={false}
          initialValues={{ name: '', hostnamesText: '', originUrl: '', requireSignature: true, initialMode: 'observe' }}
          onFinish={() => void submit()}
        >
          {step === 0 ? (
            <>
              <Form.Item
                name="name"
                label="站点名称"
                rules={[{ required: true, whitespace: true, message: '请给站点起个名字' }, { max: 64, message: '最多 64 个字符' }]}
                extra="只在控制台里显示，方便你认出来就行。"
              >
                <Input placeholder="例如：官网、商城后台" maxLength={64} autoFocus />
              </Form.Item>
              <Form.Item
                name="hostnamesText"
                label="主机名"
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
                extra="每行一个。防护网关按请求里的主机名找到对应的站点。"
              >
                <Input.TextArea rows={4} placeholder={'www.example.com\napi.example.com'} />
              </Form.Item>
              {traesite ? (
                <Alert type="info" showIcon style={{ marginBottom: 16 }} message="检测到 trae-deploy 上的应用" description="以 .traesite.cn 结尾的主机名，源站地址请填同一个应用的 traesite 地址。" />
              ) : null}
            </>
          ) : null}

          {step === 1 ? (
            <>
              <Form.Item
                name="originUrl"
                label="源站地址"
                rules={[{ type: 'url', message: '请填完整的地址，以 http:// 或 https:// 开头' }, { max: 2048, message: '地址太长' }]}
                extra="真正的网站所在的位置。只填协议、域名和端口。现在不填也行，之后可以在「源站」页配置。"
              >
                <Input placeholder="https://origin.example.com" />
              </Form.Item>
              <Form.Item name="requireSignature" label="源站校验网关签名" valuePropName="checked" extra="推荐开启。开启后要在源站装一小段校验代码，绕过网关直连源站的请求会被拒绝。创建后在「源站」页能拿到代码。" initialValue={true}>
                <Switch />
              </Form.Item>
            </>
          ) : null}

          {step === 2 ? (
            <Form.Item name="initialMode" label="初始处置模式">
              <Radio.Group style={{ display: 'grid', gap: 10 }}>
                {MODES.map((mode) => (
                  <Radio key={mode} value={mode}>
                    <Space direction="vertical" size={0}>
                      <span style={{ fontWeight: 600 }}>
                        {SITE_MODE_LABELS[mode]}
                        {mode === 'observe' ? (
                          <Tag color="processing" style={{ marginInlineStart: 8 }}>
                            推荐
                          </Tag>
                        ) : null}
                      </span>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {SITE_MODE_HINTS[mode]}
                      </Typography.Text>
                    </Space>
                  </Radio>
                ))}
              </Radio.Group>
            </Form.Item>
          ) : null}

          {step === 3 && result ? (
            <Result
              status="success"
              title="站点已创建"
              subTitle={`${result.site.name} · ${result.site.hostnames.join('、')}`}
              style={{ paddingBottom: 8 }}
              extra={
                <Space direction="vertical" size={12} style={{ width: '100%' }} styles={{ item: { width: '100%' } }}>
                  <ol style={{ paddingInlineStart: 20, lineHeight: 1.9, textAlign: 'left', marginBottom: 0 }}>
                    <li>到「接入指引」页拿到访问地址和代码片段。整站代理、嵌入式防护盾、人机验证组件三种方式都在那里。</li>
                    <li>{result.site.origin?.requireSignature ? '在源站装上签名校验，防止有人绕过防护盾直连源站。' : '到「源站」页配置源站地址。'}</li>
                    <li>
                      站点现在是「{SITE_MODE_LABELS[result.site.mode]}」模式
                      {result.site.mode === 'observe' ? '。跑几天，到「策略」页看影响预览，再决定是否开启防护。' : '。'}
                    </li>
                  </ol>
                  {result.secret ? (
                    <Alert
                      type="warning"
                      showIcon
                      message="站点密钥：只显示这一次"
                      description={
                        <div>
                          <div style={{ marginBottom: 6 }}>
                            密钥编号：<span className="mshield-mono">{result.secret.keyId}</span>
                          </div>
                          <Typography.Text copyable code className="mshield-mono">
                            {result.secret.secret}
                          </Typography.Text>
                          <div style={{ marginTop: 8, fontSize: 12, opacity: 0.75 }}>网站后端用它校验人机验证的凭证和防护盾的通行令牌。丢了可以在「接入指引」里轮换，旧密钥会立即作废。</div>
                        </div>
                      }
                    />
                  ) : null}
                  {result.originSecret ? (
                    <Alert
                      type="warning"
                      showIcon
                      message="源站签名密钥：只显示这一次"
                      description={
                        <div>
                          <div style={{ marginBottom: 6 }}>
                            密钥编号：<span className="mshield-mono">{result.originSecret.keyId}</span>
                          </div>
                          <Typography.Text copyable code className="mshield-mono">
                            {result.originSecret.secret}
                          </Typography.Text>
                          <div style={{ marginTop: 8, fontSize: 12, opacity: 0.75 }}>填进源站的校验代码。丢了可以到「源站」页轮换，旧密钥会立即作废。</div>
                        </div>
                      }
                    />
                  ) : null}
                  <Space wrap>
                    <Button type="primary" onClick={() => navigate(sitePath(result.site.id, 'setup'))}>
                      去接入指引
                    </Button>
                    <Button onClick={() => navigate(sitePath(result.site.id))}>进入站点</Button>
                    <Button onClick={reset}>再建一个</Button>
                    <Button type="text" onClick={onDone}>
                      关闭
                    </Button>
                  </Space>
                </Space>
              }
            />
          ) : null}
        </Form>

        {step < 3 ? (
          <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 12, marginTop: 8 }}>
            <Button onClick={step === 0 ? onDone : () => setStep((s) => s - 1)}>{step === 0 ? '取消' : '上一步'}</Button>
            {failure ? (
              <Typography.Text type="danger" role="alert">
                {failure}
              </Typography.Text>
            ) : null}
            {step < 2 ? (
              <Button type="primary" onClick={() => void next(step === 0 ? ['name', 'hostnamesText'] : ['originUrl'])}>
                下一步
              </Button>
            ) : (
              <Button type="primary" loading={create.isPending} onClick={() => void submit()}>
                创建站点
              </Button>
            )}
          </div>
        ) : null}
      </Card>
    </>
  );
}
