import { Alert, Button, Card, Collapse, Descriptions, Divider, Popconfirm, Space, Tabs, Tag, Typography, App as AntdApp } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { useOutletContext } from 'react-router';
import { useNavigate } from 'react-router';
import type { SiteDto } from '@mshield/protocol';
import { SITE_MODE_LABELS } from '@mshield/protocol';
import { ApiError, errorMessage } from '../../api/client';
import { useIntegration, useRotateSiteKey, useSiteKeys } from '../../api/queries';
import { CodeBlock } from '../../components/CodeBlock';
import { CenteredLoading, ErrorState } from '../../components/Page';
import { useT } from '../../i18n';
import { sitePath } from '../../sites/siteNav';
import type { SiteOutletContext } from './SiteLayout';
import { AiPromptCard } from './setup/AiPromptCard';
import type { PromptFacts } from './setup/aiPrompts';
import {
  SETUP_FAQ,
  captchaHtml,
  captchaJsRender,
  challengePageHtml,
  clearanceMiddlewareExpress,
  offlineVerifyNode,
  offlineVerifyPython,
  shieldHtml,
  siteverifyNode,
  spaTokenJs,
} from './setup/snippets';

/**
 * 接入指引：把两种接入方式的地址和代码片段直接给出来，能复制的都做成可复制的。
 * 页签按「嵌入式防护盾 → 人机验证组件 → 亲自试一试」排：两种都是把代码放进自己的网页就能用。
 * 密钥只显示一次：建站或轮换时返回的那一次。
 *
 * 代码块（CodeBlock 里的内容）和 siteKey/脚本地址一律不翻译：那是「复制走就能用」的东西。
 */
export function SetupPage() {
  const t = useT();
  const { site } = useOutletContext<SiteOutletContext>();
  const integration = useIntegration();
  const keys = useSiteKeys(site.id);

  if (integration.isPending || keys.isPending) return <CenteredLoading />;
  if (integration.error) return <ErrorState detail={errorMessage(integration.error)} onRetry={() => void integration.refetch()} />;
  if (keys.error) return <ErrorState detail={errorMessage(keys.error)} onRetry={() => void keys.refetch()} />;
  const info = integration.data!;
  const keyInfo = keys.data!;
  // 给「把提示词发给 AI」用的站点信息。只有公开信息，密钥从来不进这里。
  const promptFacts: PromptFacts = {
    siteKey: site.siteKey,
    slug: site.slug,
    baseUrl: info.baseUrl,
    build: info.build,
    cookieName: info.cookieName,
    shieldScript: info.shieldScript,
    captchaScript: info.captchaScript,
    originKeyId: site.origin?.keyId ?? null,
  };

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {site.mode === 'off' ? (
        <Alert
          type="warning"
          showIcon
          message={t('这个站点现在是「关闭」模式')}
          description={t('关闭时不做任何识别和拦截，防护盾会给任何请求直接发令牌。接入后记得到「策略」页把模式改成「观察」或「防护」。')}
        />
      ) : null}

      <Descriptions size="small" column={{ xs: 1, md: 2 }} bordered styles={{ label: { width: 140 } }}>
        <Descriptions.Item label={t('站点标识 siteKey')}>
          <Typography.Text copyable code className="mshield-mono">
            {site.siteKey}
          </Typography.Text>
        </Descriptions.Item>
        <Descriptions.Item label={t('密钥编号')}>
          <span className="mshield-mono">{keyInfo.keyId}</span>
          <span style={{ opacity: 0.6, fontSize: 12, marginInlineStart: 8 }}>{t('当前处置模式：{mode}', { mode: t(SITE_MODE_LABELS[site.mode]) })}</span>
        </Descriptions.Item>
      </Descriptions>

      <Tabs
        items={[
          {
            key: 'shield',
            label: t('嵌入式防护盾'),
            forceRender: true,
            children: <ShieldTab site={site} info={info} />,
          },
          {
            key: 'captcha',
            label: t('人机验证组件'),
            forceRender: true,
            children: <CaptchaTab site={site} info={info} />,
          },
          {
            key: 'try',
            label: t('亲自试一试'),
            forceRender: true,
            children: <TryTab site={site} info={info} />,
          },
        ]}
      />

      {/* 提示词放到页签和代码片段后面：先看到接入方式，再决定要不要让 AI 帮忙。 */}
      <AiPromptCard facts={promptFacts} />

      <Card size="small" title={t('常见问题')}>
        <Collapse ghost size="small" items={SETUP_FAQ.map((f) => ({ key: f.q, label: t(f.q), children: t(f.a) }))} />
      </Card>
    </Space>
  );
}

// ---------- 密钥面板（两种方式共用） ----------

function KeyPanel({ siteId, siteKey }: { siteId: string; siteKey: string }) {
  const t = useT();
  const rotate = useRotateSiteKey(siteId);
  const { message } = AntdApp.useApp();
  const [fresh, setFresh] = useState<{ keyId: string; secret: string } | null>(null);
  return (
    <Card size="small" title={t('密钥')}>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
        {t('密钥用来校验令牌，只能放在网站后端。它只在生成时显示一次，之后无法再查看。')}
      </Typography.Paragraph>
      {fresh ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={t('新的站点密钥：只显示这一次')}
          description={
            <div>
              <div style={{ marginBottom: 6 }}>
                {t('密钥编号：')}
                <span className="mshield-mono">{fresh.keyId}</span>
              </div>
              <Typography.Text copyable code className="mshield-mono">
                {fresh.secret}
              </Typography.Text>
              <div style={{ marginTop: 8, fontSize: 12, opacity: 0.75 }}>
                {t('旧密钥已经作废，所有用它签发的令牌也都失效了。记得把网站后端的密钥换成这个。')}
              </div>
            </div>
          }
        />
      ) : null}
      <Space wrap align="center">
        <span>
          siteKey：<Typography.Text copyable code className="mshield-mono">{siteKey}</Typography.Text>
        </span>
        <Popconfirm
          title={t('轮换站点密钥？')}
          description={t('旧密钥立刻作废，已经发给访客的令牌全部失效，网站后端要同步换成新密钥。')}
          okText={t('轮换')}
          okButtonProps={{ danger: true }}
          cancelText={t('取消')}
          onConfirm={() =>
            rotate.mutate(undefined, {
              onSuccess: (r) => {
                setFresh({ keyId: r.keyId, secret: r.secret });
                message.success(t('密钥已轮换，请立即复制新的密钥'));
              },
              onError: (err) => message.error(err instanceof ApiError ? err.message : errorMessage(err)),
            })
          }
        >
          <Button danger loading={rotate.isPending}>
            {t('轮换密钥')}
          </Button>
        </Popconfirm>
      </Space>
    </Card>
  );
}

// ---------- 嵌入式防护盾 ----------

function ShieldTab({ site, info }: { site: SiteDto; info: NonNullable<ReturnType<typeof useIntegration>['data']> }) {
  const t = useT();
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small" title={t('它是怎么工作的')}>
        <Typography.Paragraph style={{ marginBottom: 8 }}>
          {t('把一段脚本放进你的页面。访客第一次访问时，脚本在后台完成验证（通常不到一秒，看不到任何界面），然后把通行令牌写进 Cookie。你的网站后端只要认这个 Cookie：有令牌就正常处理，没有就返回一页「验证页」。')}
        </Typography.Paragraph>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
          {t('低风险时全程无感；风险高一点会显示一个短暂的等待层；再高才需要拖滑块。它适合放在自己服务器上、又不方便让流量先经过防护盾的网站。')}
        </Typography.Paragraph>
      </Card>

      <Card size="small" title={t('第一步：把脚本放进每个页面')}>
        <CodeBlock code={shieldHtml(site.siteKey, info.shieldScript)} />
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
          {t('这个脚本地址是「稳定版」（')}
          <span className="mshield-mono">/shield/cdn/stable/…</span>
          {t('）：始终是最新脚本，浏览器只缓存 5 分钟，脚本更新后不用改网页里的代码。当前脚本版本 ')}
          <span className="mshield-mono">{info.build}</span>
          {t('。')}
        </Typography.Paragraph>
      </Card>

      <Card size="small" title={t('第二步：网站后端认 Cookie 里的通行令牌')}>
        <Tabs
          size="small"
          items={[
            {
              key: 'express',
              label: t('Express 中间件'),
              children: <CodeBlock code={clearanceMiddlewareExpress(site.siteKey, info.shieldScript)} />,
            },
            {
              key: 'page',
              label: t('验证页单独存成文件'),
              children: (
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                    {t('中间件里的验证页是一整段 HTML 字符串，不好改样式。可以把它存成一个文件（比如 ')}
                    <span className="mshield-mono">views/challenge.html</span>
                    {t('），中间件改成读取这个文件返回。')}
                  </Typography.Paragraph>
                  <CodeBlock code={challengePageHtml(site.siteKey, info.shieldScript)} />
                </Space>
              ),
            },
            {
              key: 'offline',
              label: t('离线校验的写法'),
              children: (
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                    {t('通行令牌是一个用站点密钥签名的 JWT（HS256）。校验时用密钥验签，再确认 ')}
                    <span className="mshield-mono">iss</span>、<span className="mshield-mono">typ</span>、<span className="mshield-mono">sub</span>
                    {t(' 三项。也可以改成调 siteverify 接口（见「人机验证组件」页签，')}
                    <span className="mshield-mono">typ</span>
                    {t(' 换成 ')}
                    <span className="mshield-mono">clearance</span>
                    {t('）。')}
                  </Typography.Paragraph>
                  <CodeBlock code={offlineVerifyNode()} />
                  <CodeBlock code={offlineVerifyPython()} />
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <Card size="small" title={t('单页应用：把令牌放在请求头里')}>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          {t('不方便读 Cookie 的接口，可以让前端把令牌放在请求头里，后端从 ')}
          <span className="mshield-mono">x-mshield-token</span>
          {t(' 取出来离线校验。')}
        </Typography.Paragraph>
        <CodeBlock code={spaTokenJs()} />
      </Card>

      <KeyPanel siteId={site.id} siteKey={site.siteKey} />
    </Space>
  );
}

// ---------- 人机验证组件 ----------

function CaptchaTab({ site, info }: { site: SiteDto; info: NonNullable<ReturnType<typeof useIntegration>['data']> }) {
  const t = useT();
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small" title={t('它是怎么工作的')}>
        <Typography.Paragraph style={{ marginBottom: 0 }}>
          {t('放进表单里的一段小组件。用户点一下、拖个滑块或点几个字，通过后令牌自动写进隐藏字段 ')}
          <span className="mshield-mono">mshield-captcha-response</span>
          {t('，随表单一起提交。网站后端收到后校验令牌：通过才处理。令牌 5 分钟有效、只能用一次。')}
        </Typography.Paragraph>
      </Card>

      <Card size="small" title={t('前端：放进表单')}>
        <CodeBlock code={captchaHtml(site.siteKey, info.captchaScript)} />
        <Divider style={{ margin: '12px 0' }} />
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          {t('也可以自己指定位置和回调：')}
        </Typography.Paragraph>
        <CodeBlock code={captchaJsRender(site.siteKey, info.captchaScript)} />
      </Card>

      <Card size="small" title={t('后端：校验令牌')}>
        <Tabs
          size="small"
          items={[
            { key: 'remote', label: t('调接口'), children: <CodeBlock code={siteverifyNode(info.baseUrl)} /> },
            { key: 'offline', label: t('离线校验（Node）'), children: <CodeBlock code={offlineVerifyNode()} /> },
            { key: 'py', label: t('离线校验（Python）'), children: <CodeBlock code={offlineVerifyPython()} /> },
          ]}
        />
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
          {t('两种效果一样。调接口能顺带确认密钥是不是当前的（轮换后旧密钥立刻失效）；离线校验没有网络开销，适合请求量大的场景。')}
        </Typography.Paragraph>
      </Card>

      <KeyPanel siteId={site.id} siteKey={site.siteKey} />
    </Space>
  );
}

// ---------- 亲自试一试 ----------

function TryTab({ site, info }: { site: SiteDto; info: NonNullable<ReturnType<typeof useIntegration>['data']> }) {
  const t = useT();
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small" title={t('人机验证组件（这就是访客看到的）')}>
        <LiveCaptcha siteKey={site.siteKey} scriptUrl={info.captchaScript} />
      </Card>
    </Space>
  );
}

/** 把真实的组件脚本加载进来渲染一个组件。访客看到什么，这里就是什么。 */
function LiveCaptcha({ siteKey, scriptUrl }: { siteKey: string; scriptUrl: string }) {
  const t = useT();
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'passed'>('loading');
  const [token, setToken] = useState<{ level?: string; kind?: string; exp: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const g = window as unknown as { mshieldCaptcha?: { render: (el: HTMLElement, opts: Record<string, unknown>) => string | null } };
    const mount = (): void => {
      if (cancelled || !host.current || !g.mshieldCaptcha) return;
      host.current.replaceChildren();
      g.mshieldCaptcha.render(host.current, {
        sitekey: siteKey,
        callback: (tk: string) => {
          try {
            const payload = JSON.parse(atob(tk.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { lvl?: string; kind?: string; exp: number };
            setToken({ level: payload.lvl, kind: payload.kind, exp: new Date(payload.exp * 1000).toLocaleTimeString() });
            setState('passed');
          } catch {
            setState('passed');
          }
        },
        'error-callback': (e: string) => setError(e),
      });
      setState('ready');
    };
    if (g.mshieldCaptcha) {
      mount();
    } else {
      const s = document.createElement('script');
      s.src = scriptUrl;
      s.async = true;
      s.onload = mount;
      s.onerror = () => setError(t('脚本加载失败，检查防护盾服务是否在运行'));
      document.head.append(s);
    }
    return () => {
      cancelled = true;
    };
    // t 只用于错误文案，不需要因为语言变化重新加载脚本。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siteKey, scriptUrl]);

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <div ref={host} style={{ minHeight: 78, maxWidth: 400 }} />
      {state === 'passed' && token ? (
        <Alert
          type="success"
          showIcon
          message={t('验证通过')}
          description={
            <span>
              {t('这就是网站后端会收到的令牌内容：验证等级')} <Tag color="purple">{token.level ?? '—'}</Tag>
              {token.kind ? (
                <>
                  {t('，题型')} <Tag>{token.kind}</Tag>
                </>
              ) : null}
              {t('，{at} 过期。把它交给 siteverify 或用密钥离线校验即可。', { at: token.exp })}
            </span>
          }
        />
      ) : null}
      {error ? <Alert type="error" showIcon message={error} /> : null}
      {state === 'loading' ? <Typography.Text type="secondary">{t('正在加载组件脚本…')}</Typography.Text> : null}
    </Space>
  );
}
