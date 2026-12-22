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
  hostedChallengeUrl,
  offlineVerifyNode,
  offlineVerifyPython,
  proxyUrl,
  shieldHtml,
  siteverifyNode,
  spaTokenJs,
} from './setup/snippets';

/**
 * 接入指引：把三种接入方式的地址和代码片段直接给出来，能复制的都做成可复制的。
 * 页签按「嵌入式防护盾 → 人机验证组件 → 整站代理 → 亲自试一试」排：前两种只要把代码放进自己的网页就能用，
 * 整站代理对源站有要求，排在最后。密钥只显示一次：建站或轮换时返回的那一次。
 */
export function SetupPage() {
  const { site } = useOutletContext<SiteOutletContext>();
  const integration = useIntegration();
  const keys = useSiteKeys(site.id);

  if (integration.isPending || keys.isPending) return <CenteredLoading />;
  if (integration.error) return <ErrorState detail={errorMessage(integration.error)} onRetry={() => void integration.refetch()} />;
  if (keys.error) return <ErrorState detail={errorMessage(keys.error)} onRetry={() => void keys.refetch()} />;
  const info = integration.data!;
  const keyInfo = keys.data!;
  const proxied = proxyUrl(info.baseUrl, site.slug);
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
          message="这个站点现在是「关闭」模式"
          description="关闭时不做任何识别和拦截，防护盾会给任何请求直接发令牌。接入后记得到「策略」页把模式改成「观察」或「防护」。"
        />
      ) : null}

      <AiPromptCard facts={promptFacts} />

      <Descriptions size="small" column={{ xs: 1, md: 2 }} bordered styles={{ label: { width: 140 } }}>
        <Descriptions.Item label="站点标识 siteKey">
          <Typography.Text copyable code className="mshield-mono">
            {site.siteKey}
          </Typography.Text>
        </Descriptions.Item>
        <Descriptions.Item label="密钥编号">
          <span className="mshield-mono">{keyInfo.keyId}</span>
          <span style={{ opacity: 0.6, fontSize: 12, marginInlineStart: 8 }}>
            当前处置模式：{SITE_MODE_LABELS[site.mode]}
          </span>
        </Descriptions.Item>
      </Descriptions>

      <Tabs
        items={[
          {
            key: 'shield',
            label: '嵌入式防护盾',
            forceRender: true,
            children: <ShieldTab site={site} info={info} />,
          },
          {
            key: 'captcha',
            label: '人机验证组件',
            forceRender: true,
            children: <CaptchaTab site={site} info={info} />,
          },
          {
            key: 'proxy',
            label: '整站代理',
            forceRender: true,
            children: <ProxyTab site={site} baseUrl={info.baseUrl} proxied={proxied} scriptUrl={info.shieldScript} />,
          },
          {
            key: 'try',
            label: '亲自试一试',
            forceRender: true,
            children: <TryTab site={site} info={info} proxied={proxied} />,
          },
        ]}
      />

      <Card size="small" title="常见问题">
        <Collapse
          ghost
          size="small"
          items={SETUP_FAQ.map((f) => ({ key: f.q, label: f.q, children: f.a }))}
        />
      </Card>
    </Space>
  );
}

// ---------- 整站代理 ----------

function ProxyTab({ site, baseUrl, proxied, scriptUrl }: { site: SiteDto; baseUrl: string; proxied: string; scriptUrl: string }) {
  const navigate = useNavigate();
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {site.origin ? (
        <Card size="small" title="访问地址">
          <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
            让访客通过下面的地址访问你的网站。防护盾先验证访客，通过的请求才会转到源站。
          </Typography.Paragraph>
          <Typography.Text copyable code className="mshield-mono" style={{ fontSize: 14 }}>
            {proxied}
          </Typography.Text>
          <Space wrap style={{ marginTop: 12 }}>
            <Button type="primary" href={proxied} target="_blank" rel="noopener noreferrer">
              打开受保护的站点
            </Button>
            <Button onClick={() => navigate(sitePath(site.id, 'origin'))}>源站设置</Button>
          </Space>
        </Card>
      ) : (
        // 没配源站时访问地址指向不了任何地方，给出来只会让人点开一个错误页。直接说清楚缺什么、去哪儿配。
        <Alert
          type="info"
          showIcon
          message="还没有配置源站地址"
          description="整站代理需要先告诉防护盾你的网站在哪里。配好之后这里会给出访问地址。嵌入式防护盾和人机验证组件不需要源站，现在就能用。"
          action={
            <Button size="small" type="primary" onClick={() => navigate(sitePath(site.id, 'origin'))}>
              去「源站」页配置
            </Button>
          }
        />
      )}

      <Card size="small" title="接入步骤">
        <ol style={{ paddingInlineStart: 20, margin: 0, lineHeight: 1.9 }}>
          <li>
            在「源站」页填上网站真正的地址。部署在 trae-deploy 上的应用填它的 traesite 地址；自己服务器上的网站填对外的域名。
          </li>
          <li>
            在源站装上签名校验（「源站」页有现成代码）。这样有人绕过防护盾直连源站时，会被源站拒绝。
          </li>
          {/* 没配源站时上面没有「访问地址」卡片，不能让人去找一个不存在的东西。 */}
          <li>{site.origin ? '把上面的访问地址发给访客，或者把它配到你的转发层后面。' : '配好之后这一页最上面会给出访问地址。把它发给访客，或者把它配到你的转发层后面。'}</li>
          <li>用自己的域名时：把域名解析到你的转发层，转发层把请求转到访问地址，并把原始主机名放在 Host 头里传过来。</li>
        </ol>
      </Card>

      <Card size="small" title="要知道的几件事">
        <ul style={{ paddingInlineStart: 20, margin: 0, lineHeight: 1.9 }}>
          <li>
            页面里的资源地址要用<strong>相对路径</strong>（<span className="mshield-mono">style.css</span>、<span className="mshield-mono">./app.js</span>）。写成以 <span className="mshield-mono">/</span> 开头的根相对路径会指到防护盾自己的根路径上去，除非你用了自有域名。
          </li>
          <li>
            验证通过后，通行令牌保存在 Cookie <span className="mshield-mono">__mshield_clearance</span> 里，路径限定在这个站点的地址下。其它站点看不到它。
          </li>
          <li>
            站点里的接口（fetch、XHR）在没有令牌时会收到 <span className="mshield-mono">403</span> 和 <span className="mshield-mono">{"{\"error\":{\"code\":\"challenge_required\"}}"}</span>。单页应用可以引入嵌入式脚本，用 <span className="mshield-mono">window.mshield.ensure()</span> 先拿令牌再重试：
          </li>
        </ul>
        <Divider style={{ margin: '12px 0' }} />
        <CodeBlock code={shieldHtml(site.siteKey, scriptUrl)} />
        <div style={{ marginTop: 8 }} />
        <CodeBlock code={spaTokenJs()} />
      </Card>
    </Space>
  );
}

// ---------- 密钥面板（两种方式共用） ----------

function KeyPanel({ siteId, siteKey }: { siteId: string; siteKey: string }) {
  const rotate = useRotateSiteKey(siteId);
  const { message } = AntdApp.useApp();
  const [fresh, setFresh] = useState<{ keyId: string; secret: string } | null>(null);
  return (
    <Card size="small" title="密钥">
      <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
        密钥用来校验令牌，只能放在网站后端。它只在生成时显示一次，之后无法再查看。
      </Typography.Paragraph>
      {fresh ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="新的站点密钥：只显示这一次"
          description={
            <div>
              <div style={{ marginBottom: 6 }}>
                密钥编号：<span className="mshield-mono">{fresh.keyId}</span>
              </div>
              <Typography.Text copyable code className="mshield-mono">
                {fresh.secret}
              </Typography.Text>
              <div style={{ marginTop: 8, fontSize: 12, opacity: 0.75 }}>旧密钥已经作废，所有用它签发的令牌也都失效了。记得把网站后端的密钥换成这个。</div>
            </div>
          }
        />
      ) : null}
      <Space wrap align="center">
        <span>
          siteKey：<Typography.Text copyable code className="mshield-mono">{siteKey}</Typography.Text>
        </span>
        <Popconfirm
          title="轮换站点密钥？"
          description="旧密钥立刻作废，已经发给访客的令牌全部失效，网站后端要同步换成新密钥。"
          okText="轮换"
          okButtonProps={{ danger: true }}
          cancelText="取消"
          onConfirm={() =>
            rotate.mutate(undefined, {
              onSuccess: (r) => {
                setFresh({ keyId: r.keyId, secret: r.secret });
                message.success('密钥已轮换，请立即复制新的密钥');
              },
              onError: (err) => message.error(err instanceof ApiError ? err.message : errorMessage(err)),
            })
          }
        >
          <Button danger loading={rotate.isPending}>
            轮换密钥
          </Button>
        </Popconfirm>
      </Space>
    </Card>
  );
}

// ---------- 嵌入式防护盾 ----------

function ShieldTab({ site, info }: { site: SiteDto; info: NonNullable<ReturnType<typeof useIntegration>['data']> }) {
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small" title="它是怎么工作的">
        <Typography.Paragraph style={{ marginBottom: 8 }}>
          把一段脚本放进你的页面。访客第一次访问时，脚本在后台完成验证（通常不到一秒，看不到任何界面），然后把通行令牌写进 Cookie。你的网站后端只要认这个 Cookie：
          有令牌就正常处理，没有就返回一页「验证页」。
        </Typography.Paragraph>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
          低风险时全程无感；风险高一点会显示一个短暂的等待层；再高才需要拖滑块。它适合放在自己服务器上、又不方便让流量先经过防护盾的网站。
        </Typography.Paragraph>
      </Card>

      <Card size="small" title="第一步：把脚本放进每个页面">
        <CodeBlock code={shieldHtml(site.siteKey, info.shieldScript)} />
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
          这个脚本地址是「稳定版」（<span className="mshield-mono">/shield/cdn/stable/…</span>）：始终是最新脚本，浏览器只缓存 5 分钟，脚本更新后不用改网页里的代码。当前脚本版本{' '}
          <span className="mshield-mono">{info.build}</span>。
        </Typography.Paragraph>
      </Card>

      <Card size="small" title="第二步：网站后端认 Cookie 里的通行令牌">
        <Tabs
          size="small"
          items={[
            {
              key: 'express',
              label: 'Express 中间件',
              children: <CodeBlock code={clearanceMiddlewareExpress(site.siteKey, info.shieldScript)} />,
            },
            {
              key: 'page',
              label: '验证页单独存成文件',
              children: (
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                    中间件里的验证页是一整段 HTML 字符串，不好改样式。可以把它存成一个文件（比如 <span className="mshield-mono">views/challenge.html</span>），中间件改成读取这个文件返回。
                  </Typography.Paragraph>
                  <CodeBlock code={challengePageHtml(site.siteKey, info.shieldScript)} />
                </Space>
              ),
            },
            {
              key: 'offline',
              label: '离线校验的写法',
              children: (
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                    通行令牌是一个用站点密钥签名的 JWT（HS256）。校验时用密钥验签，再确认 <span className="mshield-mono">iss</span>、<span className="mshield-mono">typ</span>、<span className="mshield-mono">sub</span> 三项。也可以改成调 siteverify 接口（见「人机验证组件」页签，<span className="mshield-mono">typ</span> 换成 <span className="mshield-mono">clearance</span>）。
                  </Typography.Paragraph>
                  <CodeBlock code={offlineVerifyNode()} />
                  <CodeBlock code={offlineVerifyPython()} />
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <Card size="small" title="单页应用：把令牌放在请求头里">
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          不方便读 Cookie 的接口，可以让前端把令牌放在请求头里，后端从 <span className="mshield-mono">x-mshield-token</span> 取出来离线校验。
        </Typography.Paragraph>
        <CodeBlock code={spaTokenJs()} />
      </Card>

      <KeyPanel siteId={site.id} siteKey={site.siteKey} />
    </Space>
  );
}

// ---------- 人机验证组件 ----------

function CaptchaTab({ site, info }: { site: SiteDto; info: NonNullable<ReturnType<typeof useIntegration>['data']> }) {
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small" title="它是怎么工作的">
        <Typography.Paragraph style={{ marginBottom: 0 }}>
          放进表单里的一段小组件。用户点一下、拖个滑块或点几个字，通过后令牌自动写进隐藏字段 <span className="mshield-mono">mshield-captcha-response</span>，随表单一起提交。网站后端收到后校验令牌：通过才处理。
          令牌 5 分钟有效、只能用一次。
        </Typography.Paragraph>
      </Card>

      <Card size="small" title="前端：放进表单">
        <CodeBlock code={captchaHtml(site.siteKey, info.captchaScript)} />
        <Divider style={{ margin: '12px 0' }} />
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          也可以自己指定位置和回调：
        </Typography.Paragraph>
        <CodeBlock code={captchaJsRender(site.siteKey, info.captchaScript)} />
      </Card>

      <Card size="small" title="后端：校验令牌">
        <Tabs
          size="small"
          items={[
            { key: 'remote', label: '调接口', children: <CodeBlock code={siteverifyNode(info.baseUrl)} /> },
            { key: 'offline', label: '离线校验（Node）', children: <CodeBlock code={offlineVerifyNode()} /> },
            { key: 'py', label: '离线校验（Python）', children: <CodeBlock code={offlineVerifyPython()} /> },
          ]}
        />
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
          两种效果一样。调接口能顺带确认密钥是不是当前的（轮换后旧密钥立刻失效）；离线校验没有网络开销，适合请求量大的场景。
        </Typography.Paragraph>
      </Card>

      <KeyPanel siteId={site.id} siteKey={site.siteKey} />
    </Space>
  );
}

// ---------- 亲自试一试 ----------

function TryTab({ site, info, proxied }: { site: SiteDto; info: NonNullable<ReturnType<typeof useIntegration>['data']>; proxied: string }) {
  const navigate = useNavigate();
  const backUrl = site.hostnames[0] ? `https://${site.hostnames[0]}/` : null;
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small" title="人机验证组件（这就是访客看到的）">
        <LiveCaptcha siteKey={site.siteKey} scriptUrl={info.captchaScript} />
      </Card>
      <Card size="small" title="整站代理的验证页">
        <Space direction="vertical" size={8}>
          <Typography.Text type="secondary">用无痕窗口打开下面的地址，就能以新访客的身份走一遍验证。当前站点是「{SITE_MODE_LABELS[site.mode]}」模式。</Typography.Text>
          <Space wrap>
            <Button href={proxied} target="_blank" rel="noopener noreferrer" disabled={!site.origin}>
              打开受保护的站点
            </Button>
            {backUrl ? (
              <Button href={hostedChallengeUrl(info.baseUrl, site.siteKey, backUrl)} target="_blank" rel="noopener noreferrer">
                打开托管的挑战页
              </Button>
            ) : null}
          </Space>
          {!site.origin ? <Button onClick={() => navigate(sitePath(site.id, 'origin'))}>还没有配置源站，去「源站」页配置</Button> : null}
        </Space>
      </Card>
    </Space>
  );
}

/** 把真实的组件脚本加载进来渲染一个组件。访客看到什么，这里就是什么。 */
function LiveCaptcha({ siteKey, scriptUrl }: { siteKey: string; scriptUrl: string }) {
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
        callback: (t: string) => {
          try {
            const payload = JSON.parse(atob(t.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { lvl?: string; kind?: string; exp: number };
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
      s.onerror = () => setError('脚本加载失败，检查防护盾服务是否在运行');
      document.head.append(s);
    }
    return () => {
      cancelled = true;
    };
  }, [siteKey, scriptUrl]);

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <div ref={host} style={{ minHeight: 78, maxWidth: 400 }} />
      {state === 'passed' && token ? (
        <Alert
          type="success"
          showIcon
          message="验证通过"
          description={
            <span>
              这就是网站后端会收到的令牌内容：验证等级 <Tag color="purple">{token.level ?? '—'}</Tag>
              {token.kind ? (
                <>
                  ，题型 <Tag>{token.kind}</Tag>
                </>
              ) : null}
              ，{token.exp} 过期。把它交给 siteverify 或用密钥离线校验即可。
            </span>
          }
        />
      ) : null}
      {error ? <Alert type="error" showIcon message={error} /> : null}
      {state === 'loading' ? <Typography.Text type="secondary">正在加载组件脚本…</Typography.Text> : null}
    </Space>
  );
}
