import { Alert, Button, Card, Form, Input, Radio, Result, Space, Steps, Tag, Typography } from 'antd';
import { useNavigate } from 'react-router';
import { useMemo, useState } from 'react';
import type { CreateSiteResult, SiteMode } from '@mshield/protocol';
import { SITE_MODE_HINTS, SITE_MODE_LABELS } from '@mshield/protocol';
import { ApiError, errorDetailText, errorMessage } from '../../api/client';
import { useCreateSite } from '../../api/queries';
import { useLocale, useT } from '../../i18n';
import { sitePath } from '../../sites/siteNav';

interface FormValues {
  name: string;
  hostnamesText: string;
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
 * 新建站点的向导：基本信息 → 初始策略 → 完成。
 * 最后一步按「嵌入式防护盾 → 人机验证组件」的顺序交代接入要做的事。密钥只显示这一次。
 */
export function CreateSiteWizard({ onDone }: { onDone: () => void }) {
  const t = useT();
  const { locale } = useLocale();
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
    try {
      // 不带源站建站：接口允许，嵌入式防护盾和人机验证组件都用不到它。
      const created = await create.mutateAsync({
        name: all.name.trim(),
        hostnames: parseHostnames(all.hostnamesText ?? ''),
        initialMode: all.initialMode,
      });
      setResult(created);
      setStep(2);
    } catch (err) {
      // 站名或主机名的冲突（409）、格式问题（400、422）都出在第一步，退回去改，并把原因说清楚。
      if (err instanceof ApiError) {
        setFailure([err.message, errorDetailText(err)].filter(Boolean).join('：'));
        if (err.status === 409 || err.status === 400 || err.status === 422) setStep(0);
      } else {
        // 不是接口报的错也要让人看见，不能悄悄吞掉。
        setFailure(errorMessage(err));
      }
    }
  };

  return (
    <>
      <Card size="small" style={{ marginBottom: 16, position: 'sticky', top: 56, zIndex: 6 }}>
        <Steps size="small" current={step} items={[{ title: t('基本信息') }, { title: t('初始策略') }, { title: t('完成') }]} />
      </Card>

      <Card>
        <Form<FormValues>
          form={form}
          layout="vertical"
          requiredMark={false}
          initialValues={{ name: '', hostnamesText: '', initialMode: 'observe' }}
          onFinish={() => void submit()}
        >
          {step === 0 ? (
            <>
              <Form.Item
                name="name"
                label={t('站点名称')}
                rules={[{ required: true, whitespace: true, message: t('请给站点起个名字') }, { max: 64, message: t('最多 64 个字符') }]}
                extra={t('只在控制台里显示，方便你认出来就行。')}
              >
                <Input placeholder={t('例如：官网、商城后台')} maxLength={64} autoFocus />
              </Form.Item>
              <Form.Item
                name="hostnamesText"
                label={t('主机名')}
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
                extra={t('每行一个。防护网关按请求里的主机名找到对应的站点。')}
              >
                <Input.TextArea rows={4} placeholder={'www.example.com\napi.example.com'} />
              </Form.Item>
              {traesite ? (
                <Alert
                  type="info"
                  showIcon
                  style={{ marginBottom: 16 }}
                  message={t('检测到 trae-deploy 上的应用')}
                  description={t('主机名以 .traesite.cn 结尾。防护盾按这个主机名识别站点，接入时脚本里的 siteKey 用这个站点自己的。')}
                />
              ) : null}
            </>
          ) : null}

          {step === 1 ? (
            <Form.Item name="initialMode" label={t('初始处置模式')}>
              <Radio.Group style={{ display: 'grid', gap: 10 }}>
                {MODES.map((mode) => (
                  <Radio key={mode} value={mode}>
                    <Space direction="vertical" size={0}>
                      <span style={{ fontWeight: 600 }}>
                        {t(SITE_MODE_LABELS[mode])}
                        {mode === 'observe' ? (
                          <Tag color="processing" style={{ marginInlineStart: 8 }}>
                            {t('推荐')}
                          </Tag>
                        ) : null}
                      </span>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {t(SITE_MODE_HINTS[mode])}
                      </Typography.Text>
                    </Space>
                  </Radio>
                ))}
              </Radio.Group>
            </Form.Item>
          ) : null}

          {step === 2 && result ? (
            <Result
              status="success"
              title={t('站点已创建')}
              subTitle={`${result.site.name} · ${new Intl.ListFormat(locale, { type: 'conjunction' }).format(result.site.hostnames)}`}
              style={{ paddingBottom: 8 }}
              extra={
                <Space direction="vertical" size={12} style={{ width: '100%' }} styles={{ item: { width: '100%' } }}>
                  <ol style={{ paddingInlineStart: 20, lineHeight: 1.9, textAlign: 'left', marginBottom: 0 }}>
                    <li>
                      <strong>{t('嵌入式防护盾')}</strong>
                      {t('：在自己的网页里放一段脚本，访客在后台完成验证，网站后端认 Cookie 里的通行令牌。适合放在自己服务器上、又不方便让流量先经过防护盾的网站。')}
                    </li>
                    <li>
                      <strong>{t('人机验证组件')}</strong>
                      {t('：登录、注册、下单这类表单里放一个组件，后端校验令牌。可以和嵌入式防护盾同时用。')}
                    </li>
                  </ol>
                  <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                    {t('两种方式的地址和代码都在「接入指引」页；自己不会做的话，那一页顶部有「把提示词发给 AI」。')}
                    <br />
                    {t('站点现在是「{mode}」模式', { mode: t(SITE_MODE_LABELS[result.site.mode]) })}
                    {result.site.mode === 'observe' ? t('。建议先跑几天，到「策略」页看影响预览，再决定是否开启防护。') : t('。')}
                  </Typography.Paragraph>
                  {result.secret ? (
                    <Alert
                      type="warning"
                      showIcon
                      message={t('站点密钥：只显示这一次')}
                      description={
                        <div>
                          <div style={{ marginBottom: 6 }}>
                            {t('密钥编号：')}
                            <span className="mshield-mono">{result.secret.keyId}</span>
                          </div>
                          <Typography.Text copyable code className="mshield-mono">
                            {result.secret.secret}
                          </Typography.Text>
                          <div style={{ marginTop: 8, fontSize: 12, opacity: 0.75 }}>
                            {t('网站后端用它校验人机验证的凭证和防护盾的通行令牌。丢了可以在「接入指引」里轮换，旧密钥会立即作废。')}
                          </div>
                        </div>
                      }
                    />
                  ) : null}

                  <Space wrap>
                    <Button type="primary" onClick={() => navigate(sitePath(result.site.id, 'setup'))}>
                      {t('去接入指引')}
                    </Button>
                    <Button onClick={() => navigate(sitePath(result.site.id))}>{t('进入站点')}</Button>
                    <Button onClick={reset}>{t('再建一个')}</Button>
                    <Button type="text" onClick={onDone}>
                      {t('关闭')}
                    </Button>
                  </Space>
                </Space>
              }
            />
          ) : null}
        </Form>

        {step < 2 ? (
          <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 12, marginTop: 8 }}>
            <Button onClick={step === 0 ? onDone : () => setStep((s) => s - 1)}>{step === 0 ? t('取消') : t('上一步')}</Button>
            {failure ? (
              <Typography.Text type="danger" role="alert">
                {failure}
              </Typography.Text>
            ) : null}
            {step < 1 ? (
              <Button type="primary" onClick={() => void next(step === 0 ? ['name', 'hostnamesText'] : [])}>
                {t('下一步')}
              </Button>
            ) : (
              <Button type="primary" loading={create.isPending} onClick={() => void submit()}>
                {t('创建站点')}
              </Button>
            )}
          </div>
        ) : null}
      </Card>
    </>
  );
}
