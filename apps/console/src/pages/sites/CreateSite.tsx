import { Alert, Button, Card, Form, Input, Radio, Result, Space, Steps, Switch, Tag, Typography } from 'antd';
import { CodeOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router';
import { useMemo, useState } from 'react';
import type { CreateSiteResult, OriginDto, SiteMode } from '@mshield/protocol';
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

/** 完成页里「整站代理」那一步怎么说，取决于建站时有没有配源站、有没有要求校验签名。 */
function proxyStep(origin: OriginDto | null): string {
  if (!origin) return '还没有配置源站地址，暂时用不了。以后想用的话，到「源站」页填上网站真正的地址，访客就能通过一个访问地址进入，请求在到达你的服务器之前就被验证和过滤。';
  const how = '访客通过「接入指引」里的访问地址进入，请求在到达你的服务器之前就被验证和过滤。';
  return origin.requireSignature ? `${how}下一步在源站装上签名校验，防止有人绕过防护盾直连源站。` : `${how}建议到「源站」页打开「校验网关签名」，防止有人绕过防护盾直连源站。`;
}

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
 * 新建站点的向导：基本信息 → 源站（可以跳过）→ 初始策略 → 完成。
 * 最后一步按「嵌入式防护盾 → 人机验证组件 → 整站代理」的顺序交代接入要做的事，并显示只出现一次的源站密钥。
 * 整站代理排在最后，因为它对源站有要求；前两种只要把代码放进自己的网页就能用。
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
      // 没填源站就传 null：接口允许不带源站建站，嵌入式防护盾和人机验证组件都用不到它。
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

  /** 跳过源站：清掉可能已经填了一半的地址，直接去选初始策略。 */
  const skipOrigin = () => {
    form.setFieldsValue({ originUrl: '' });
    void next(['originUrl']);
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
              {/* 很多人没有自己的源站服务器，或者只想在网页里嵌组件。以前只能靠「下一步」留空来跳过，没人看得出来，所以单独给一个明说的入口。 */}
              <div style={{ marginTop: 4, padding: '14px 16px', borderRadius: 10, border: '1px dashed #3b6cf6', background: 'rgba(59, 108, 246, 0.06)' }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>没有源站服务器，或者只想在自己写的网页里加防护？</div>
                <Typography.Text type="secondary" style={{ display: 'block', fontSize: 13, marginBottom: 12 }}>
                  不配源站也能用嵌入式防护盾和人机验证组件，以后在「源站」页随时可以配。
                </Typography.Text>
                <Button size="large" icon={<CodeOutlined />} onClick={skipOrigin}>
                  先跳过，我把代码嵌进自己的网页
                </Button>
              </div>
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
                    <li>
                      <strong>嵌入式防护盾</strong>：在自己的网页里放一段脚本，访客在后台完成验证，网站后端认 Cookie 里的通行令牌。适合放在自己服务器上、又不方便让流量先经过防护盾的网站。
                    </li>
                    <li>
                      <strong>人机验证组件</strong>：登录、注册、下单这类表单里放一个组件，后端校验令牌。可以和另外两种同时用。
                    </li>
                    <li>
                      <strong>整站代理</strong>：{proxyStep(result.site.origin)}
                    </li>
                  </ol>
                  <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                    三种方式的地址和代码都在「接入指引」页；自己不会做的话，那一页顶部有「把提示词发给 AI」。
                    <br />
                    站点现在是「{SITE_MODE_LABELS[result.site.mode]}」模式
                    {result.site.mode === 'observe' ? '。建议先跑几天，到「策略」页看影响预览，再决定是否开启防护。' : '。'}
                  </Typography.Paragraph>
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
