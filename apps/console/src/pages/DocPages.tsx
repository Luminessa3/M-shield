import { Card } from 'antd';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { BrandMark } from '../components/BrandMark';

/**
 * /privacy 和 /help：人机验证组件右下角「隐私 · 帮助」两个链接的落地页。
 * 点这两个链接来的多半是在别的网站上被拦下来的访客，既没登录、也未必是我们的用户，
 * 所以这两页不套控制台外壳、不要求登录，也不依赖任何登录态接口，打不开也不该影响验证流程。
 */

const linkStyle = { color: '#3b6cf6', textDecoration: 'none' } as const;

function H2({ children, first }: { children: ReactNode; first?: boolean }) {
  return <h2 style={{ margin: first ? '0 0 10px' : '26px 0 10px', fontSize: 16, fontWeight: 600, lineHeight: 1.5 }}>{children}</h2>;
}

function P({ children }: { children: ReactNode }) {
  return <p style={{ margin: '0 0 10px', fontSize: 14, lineHeight: 1.85 }}>{children}</p>;
}

function Ul({ children }: { children: ReactNode }) {
  return <ul style={{ margin: '0 0 12px', paddingLeft: 22, fontSize: 14, lineHeight: 1.9 }}>{children}</ul>;
}

function Code({ children }: { children: string }) {
  return (
    <code style={{ padding: '1px 5px', borderRadius: 4, background: 'rgba(127,127,127,0.14)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 12.5 }}>
      {children}
    </code>
  );
}

function DocPage({ title, desc, updated, children }: { title: string; desc: string; updated?: string; children: ReactNode }) {
  return (
    <div style={{ minHeight: '100vh', background: 'var(--page-bg)', padding: '24px 16px 64px' }}>
      <div style={{ maxWidth: 820, margin: '0 auto' }}>
        <header style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
          <Link to="/" style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'inherit', textDecoration: 'none' }}>
            <BrandMark size={28} />
            <span style={{ fontWeight: 700, fontSize: 15 }}>M-Shield</span>
          </Link>
          <span style={{ flex: 1 }} />
          <Link to="/privacy" style={{ ...linkStyle, fontSize: 13 }}>
            隐私
          </Link>
          <Link to="/help" style={{ ...linkStyle, fontSize: 13 }}>
            帮助
          </Link>
          <Link to="/" style={{ ...linkStyle, fontSize: 13 }}>
            控制台
          </Link>
        </header>
        <Card styles={{ body: { padding: '28px 32px 32px' } }}>
          <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, lineHeight: 1.4 }}>{title}</h1>
          <p style={{ margin: '8px 0 18px', fontSize: 13, opacity: 0.65, lineHeight: 1.7 }}>
            {desc}
            {updated ? ` · 最后更新 ${updated}` : null}
          </p>
          {children}
        </Card>
        <p style={{ margin: '16px 4px 0', fontSize: 12, opacity: 0.55, lineHeight: 1.8 }}>
          这份说明按线上实际配置写。想核对的话，原始事件保留天数、每站条数上限、聚合保留天数都在服务端配置里，控制台「使用说明」里有对应条目。
        </p>
      </div>
    </div>
  );
}

/** 隐私说明。每条都要对得上代码：事件的字段、保留期、Cookie 内容、删除账号时删了什么。 */
export function PrivacyPage() {
  return (
    <DocPage title="隐私说明" desc="M-Shield 在处理哪些数据、为什么处理、保留多久" updated="2026-12-23">
      <P>
        M-Shield 只提供两样东西：<strong>嵌入式防护盾</strong>（你在自己的网页里放一段脚本，网站后端校验通行令牌）和
        <strong>人机验证组件</strong>（登录、注册、下单这类表单里的滑块、点字、按住松手）。我们<strong>不代理你的网站流量</strong>
        ——请求永远直达你自己的服务器，所以我们看不到访客在你网站上提交的内容，也不需要你的源站地址。
      </P>

      <H2>访客访问装了防护盾的页面时，我们收到什么</H2>
      <Ul>
        <li>
          <strong>请求元信息</strong>：IP、网段前缀（IPv4 取 <Code>/24</Code>、IPv6 取 <Code>/64</Code>）、User-Agent、访问路径、方法、时间、HTTP 状态码、响应字节数。
        </li>
        <li>
          <strong>判定过程</strong>：风险分、命中的信号（例如 <Code>navigator.webdriver</Code> 为真、无头浏览器特征、页面加载到答题的时间过短）、最终动作（放行 / 需要交互验证 / 拒绝）。
        </li>
        <li>
          <strong>交互题过程</strong>：鼠标移动与拖动轨迹（坐标 + 时间戳）、点击位置（相对题目图片的像素坐标）、按住与松手的时刻、用时。点字题只记录「点在第几像素」和「什么时候点的」，不记录任何输入内容。
        </li>
        <li>
          <strong>国家与自治域（ASN）</strong>：只在托管平台于边缘透传对应请求头时才有；取不到就是空，不做本地 GeoIP 库。
        </li>
      </Ul>
      <P>
        <strong>不收集</strong>：页面内容、表单内容、请求体、你站点自己的 Cookie、Referer、屏幕截图、剪贴板、键盘输入的字符。
      </P>

      <H2>浏览器里的那枚 Cookie</H2>
      <P>
        验证通过后，我们的脚本会在<strong>你自己站点所在的域名下</strong>写一枚名为 <Code>__mshield_clearance</Code> 的 Cookie，
        内容是签过名的通行令牌：站点密钥、放行级别、签发与到期时间，以及访客网段和 UA 的哈希。它不含明文 IP、邮箱或任何账号信息，
        换个网络或换浏览器就失效。有效期由该站点在策略里设定（默认 30 分钟，上限受站点配置约束）。
      </P>

      <H2>保留多久</H2>
      <Ul>
        <li>
          <strong>原始事件</strong>（上表那些逐条记录）：<strong>10 天</strong>；每个站点最多保留 10 万条，超出从最旧的删起。用来给你看事件列表、排行和排查。
        </li>
        <li>
          <strong>分钟聚合</strong>：<strong>90 天</strong>。只有每个站点每分钟的请求数、各类动作计数和验证耗时直方图，<strong>不含</strong> IP、UA、路径。
        </li>
        <li>
          <strong>账号数据</strong>：邮箱、口令哈希（scrypt，不可逆）、站点与策略配置、会话（只存令牌哈希，不存明文）、操作审计。账号还在就一直留着。
        </li>
      </Ul>

      <H2>拿来做什么</H2>
      <Ul>
        <li>判断一个请求更可能是人还是自动化程序，据此放行、要求验证或拒绝。</li>
        <li>给站点所属账号看流量、事件、排行和攻击告警。</li>
        <li>发必要的账号邮件（验证码、找回密码）和攻击告警邮件。</li>
      </Ul>
      <P>
        我们不做广告画像，不把数据卖给或共享给第三方做营销，不在你的页面里插第三方统计或广告脚本。各站点的数据按站点隔开，只有站点所属账号和系统管理员能看；
        系统管理员能看到的是站点归属、用量和状态，排查问题时会看到事件内容。
      </P>

      <H2>存在哪、怎么保护</H2>
      <P>
        数据库是 Supabase 的 Postgres（东京区域，<Code>ap-northeast-1</Code>），全程 TLS，服务端内置该服务的根证书。控制台与接口同一站点部署。
        邮箱只用于收信地址与邮件内容，由第三方邮件服务发出。
      </P>

      <H2>怎么删</H2>
      <Ul>
        <li>
          <strong>站点运营者</strong>：控制台「账号设置」里可以删除账号。删除会一并删掉该账号名下的站点、站点的事件与聚合、会话和审计记录，不可恢复。
          单个站点也可以在站点设置里删除，事件随站点一起删。
        </li>
        <li>
          <strong>访客</strong>：我们只是代表站点运营者处理这些数据，数据的主体责任在站点运营者。想查询或删除某次访问的记录，请先联系该网站的运营者；
          需要技术配合时，让他通过下面的邮箱找我们。
        </li>
      </Ul>

      <H2>我们不做的事</H2>
      <Ul>
        <li>不做 L3/L4 的 DDoS 清洗，也不是 CDN——流量不经过我们。</li>
        <li>不接管你的 DNS、不签发你站点的证书、不改你的页面内容（脚本只读不写业务 DOM）。</li>
        <li>不提供「整站反向代理」这种接法。</li>
      </Ul>

      <H2>联系</H2>
      <P>
        隐私相关的问题、删除请求、发现我们哪里写错了，都可以发到 <Code>admin@sam03.org</Code>。这份说明有实质改动时会更新上面的日期。
      </P>
    </DocPage>
  );
}

/** 帮助页：按「访客被拦住了」和「站点运营者接不进去」两类问题写，答案必须是实际实现的行为。 */
export function HelpPage() {
  return (
    <DocPage title="帮助" desc="被验证拦住了，或者不知道怎么接进来" updated="2026-12-23">
      <H2 first>我在一个网站上看到「确认您是真人」的卡片，这是什么</H2>
      <P>
        那个网站用了 M-Shield 的人机验证组件。它出现在登录、注册、下单、评论这类表单里，作用是确认操作的是人而不是脚本。验证只在这个组件内进行，
        不会跳转到别的页面，也不会要求你用社交账号登录。
      </P>

      <H2>滑块拖过去却一直判失败</H2>
      <Ul>
        <li>拖动时手要自然：从按下到松手是一条有加减速的曲线。脚本把鼠标「瞬移」到终点、或者匀速直线拖过去，会被判为自动化。</li>
        <li>拼块看的是边缘纹理。如果你的屏幕太小、页面被缩放，缺口可能看不清，按浏览器缩放回到 100% 再试。</li>
        <li>连续失败到站点设定的次数（默认 3 次）后会被限流一段时间（默认 10 分钟）。等一会儿再来，或者换个网络。</li>
        <li>开着某些「自动化 / 按键精灵 / 自动填表」类插件时，页面会被标记为自动化环境，这一类请求大概率过不去——这是设计如此。</li>
      </Ul>

      <H2>点字题：字为什么每次都不一样</H2>
      <P>
        每个字在出题时都会重新变形（切条错位、轻微斜切、拉伸、笔画粗细变化），所以同一道题截图下来去搜也搜不到原图。按提示的顺序点那三个字，
        点要落在笔画上，点字框的空白角落不算中。看不清可以点「换一题」。
      </P>
      <P>整个组件支持键盘：<Code>Tab</Code> 聚焦、方向键移动、<Code>Enter</Code> 提交。</P>

      <H2>按住松手题</H2>
      <P>
        按住那个大按钮，指针会在一条轨道上来回移动，有一块高亮区。等指针进入高亮区时松开，连做三轮。松手要「提前一点点」——
        你的反应和网络延迟都算在内，所以看到指针快进高亮区时松手，往往正好。
      </P>

      <H2>通过之后多久要再验一次</H2>
      <P>
        由站点运营者在策略里设定，默认 30 分钟。换网络（比如从 Wi-Fi 切到移动数据）、换浏览器、清 Cookie、开无痕窗口，都会要求重新验证——
        通行令牌绑定的是网段和浏览器，不是账号。
      </P>

      <H2>为什么我在某些环境里几乎过不去</H2>
      <Ul>
        <li>浏览器被自动化工具驱动（Selenium、Playwright、Puppeteer 之类）时，页面能读到自动化标记。</li>
        <li>无头浏览器、被改过的 UA、禁用了 Cookie 或脚本的环境，信号本身就异常。</li>
        <li>浏览器插件主动伪造 UA 或注入脚本，也会改变页面环境。</li>
      </Ul>
      <P>如果你确实在用辅助技术（屏幕阅读器、键盘导航、超大字号），组件支持键盘操作；仍然过不去的话，请联系那个网站的运营者。</P>

      <H2>站点运营者：怎么接进来</H2>
      <Ul>
        <li>控制台「接入指引」里有两种接法的完整代码：<strong>嵌入式防护盾</strong>（页面放脚本 + 后端校验通行令牌）和<strong>人机验证组件</strong>（表单里放一个 div + 后端校验凭证）。</li>
        <li>后端校验有两种：调 <Code>POST /shield/api/v1/siteverify</Code>，或者用站点密钥离线验签（不产生网络请求）。</li>
        <li>脚本用稳定地址 <Code>/shield/cdn/stable/shield.js</Code>、<Code>/shield/cdn/stable/captcha.js</Code>，我们更新脚本不用你改页面。</li>
        <li>策略、限流、自定义规则、告警邮件的配置说明在控制台「使用说明」里，也可以让页面上的「把提示词发给 AI」卡片直接生成改动方案。</li>
      </Ul>

      <H2>还是解决不了</H2>
      <P>
        把「出现问题的网址、时间、浏览器和版本、看到的那句提示」发到 <Code>admin@sam03.org</Code>。提示文案里的原因码（比如「验证失败」「加载超时」）
        能直接对应到判定分支，有它排查快很多。
      </P>
    </DocPage>
  );
}
