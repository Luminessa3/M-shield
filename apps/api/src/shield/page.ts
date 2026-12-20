import type { ChallengeAppearance, PolicyDocument, ShieldStep } from '@mshield/protocol';

/**
 * 挑战页（拦截式验证页）的 HTML。整站代理和托管挑战页共用这一份：
 * 服务端把初始的下一步直接写进页面，脚本一加载就能开工，不用再多一次往返。
 * 页面本身不带任何业务逻辑，逻辑都在 shield-page.js 里。
 */

export type PageMode = 'proxy' | 'hosted';

export interface PageConfig {
  sitekey: string;
  step: ShieldStep;
  appearance: ChallengeAppearance;
  mode: PageMode;
  /** 接口前缀。 */
  api: string;
  /** 托管挑战页验证通过后跳回的地址。 */
  return?: string;
  /** 跳回时令牌放哪里：query 放查询串（网站后端能读到），hash 放 # 后面（只有页面脚本读得到）。 */
  returnMode: 'query' | 'hash';
  build: string;
  /** true：只显示一条说明，不带脚本。给「站点不存在」这类没有后续动作的页面用。 */
  plain?: boolean;
  /** 拒绝页的大标题。不填是「暂时无法访问」。 */
  heading?: string;
}

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

/** 放进 <script type="application/json"> 的 JSON：把 < 转义掉，杜绝 </script> 提前结束标签。 */
function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; worker-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function pageHeaders(): Record<string, string> {
  return {
    'cache-control': 'no-store, max-age=0',
    pragma: 'no-cache',
    'x-robots-tag': 'noindex, nofollow',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-security-policy': PAGE_CSP,
  };
}

export function renderChallengePage(config: PageConfig): string {
  const { appearance, step } = config;
  const blocked = step.status === 'blocked';
  const color = /^#[0-9a-fA-F]{6}$/.test(appearance.brandColor) ? appearance.brandColor : '#3b6cf6';
  const script = `/shield/cdn/v/${encodeURIComponent(config.build)}/shield-page.js`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex,nofollow">
<meta name="color-scheme" content="light dark">
<title>${esc(blocked ? '访问被限制' : appearance.title)}</title>
<style>
:root{--brand:${color};--fg:#1a1d23;--muted:#6b7280;--bg:#f4f6fa;--card:#fff;--line:#e5e7eb;--ok:#16a34a;--bad:#dc2626}
@media (prefers-color-scheme:dark){:root{--fg:#e5e7eb;--muted:#9ca3af;--bg:#0f1115;--card:#171a21;--line:#2a2f3a}}
*{box-sizing:border-box}
html,body{margin:0;min-height:100%}
body{background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center;padding:24px 16px;min-height:100vh}
.ms-card{width:100%;max-width:420px;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:28px 24px 20px;box-shadow:0 10px 30px rgba(0,0,0,.06)}
.ms-brand{display:flex;align-items:center;gap:8px;font-weight:600;font-size:13px;color:var(--muted);letter-spacing:.02em;margin-bottom:18px}
.ms-logo{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:7px;background:var(--brand);color:#fff;font-size:13px;font-weight:700}
.ms-card h1{font-size:20px;line-height:1.3;margin:0 0 8px;font-weight:600}
.ms-card p{margin:0;color:var(--muted);font-size:14px}
.ms-status{display:flex;align-items:center;gap:10px;margin:22px 0 4px;font-size:14px}
.ms-spinner{width:18px;height:18px;border-radius:50%;border:2px solid var(--line);border-top-color:var(--brand);animation:ms-rot .8s linear infinite;flex:none}
@keyframes ms-rot{to{transform:rotate(360deg)}}
.ms-puzzle{margin-top:16px}
.ms-puzzle[hidden],.ms-error[hidden],.ms-status[hidden]{display:none}
.ms-error{margin-top:18px;padding:12px 14px;border-radius:10px;background:rgba(220,38,38,.08);color:var(--bad);font-size:14px}
.ms-error.is-info{background:rgba(22,163,74,.08);color:var(--ok)}
.ms-foot{margin-top:22px;font-size:12px;color:var(--muted)}
.ms-foot a{color:inherit}
.ms-noscript{position:fixed;inset:auto 16px 16px;padding:12px 16px;border-radius:10px;background:#dc2626;color:#fff;text-align:center}
</style>
</head>
<body>
<main class="ms-card" id="ms-root">
  <div class="ms-brand"><span class="ms-logo">M</span><span>M-Shield</span></div>
  <h1 id="ms-title">${esc(blocked ? (config.heading ?? '暂时无法访问') : appearance.title)}</h1>
  <p id="ms-desc">${esc(blocked ? '' : appearance.description)}</p>
  <div class="ms-status" id="ms-status"><span class="ms-spinner"></span><span id="ms-status-text">${blocked ? '' : '正在验证您的浏览器…'}</span></div>
  <div id="ms-puzzle" class="ms-puzzle" hidden></div>
  <div id="ms-error" class="ms-error" ${blocked ? '' : 'hidden'}>${blocked ? esc(step.message) : ''}</div>
  <p class="ms-foot">由 M-Shield 提供安全防护 · <a href="/shield/info" target="_blank" rel="noopener">为什么会出现这个页面？</a></p>
</main>
<noscript><div class="ms-noscript">需要启用 JavaScript 才能通过验证。</div></noscript>
${config.plain ? '' : `<script type="application/json" id="mshield-config">${jsonForScript(config)}</script>
<script src="${script}" defer></script>`}
</body>
</html>`;
}

/** 「为什么会出现这个页面」的说明页。 */
export function renderInfoPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>为什么会出现验证页面？</title>
<style>
body{margin:0;background:#f4f6fa;color:#1a1d23;font:15px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",Roboto,sans-serif}
main{max-width:640px;margin:0 auto;padding:40px 20px 60px}
h1{font-size:24px;margin:0 0 16px}h2{font-size:17px;margin:28px 0 8px}p,li{color:#4b5563}
code{background:#eef1f6;padding:2px 6px;border-radius:4px;font-size:13px}
</style>
</head>
<body><main>
<h1>为什么会出现验证页面？</h1>
<p>这个网站使用了 M-Shield 的安全防护。当防护盾暂时无法确认一次访问来自真人浏览器时，会先显示一个短暂的验证页面，确认无误后自动进入网站。整个过程通常只需要几秒钟。</p>
<h2>验证做了什么</h2>
<ul>
<li><strong>无感验证</strong>：浏览器在后台完成一小段计算，您看不到任何额外内容。</li>
<li><strong>轻量挑战</strong>：显示一个等待页面，通常 1 到 3 秒后自动进入。</li>
<li><strong>交互验证</strong>：需要您拖动滑块或按提示点击文字。</li>
</ul>
<h2>如果您一直无法通过</h2>
<ul>
<li>确认浏览器已启用 JavaScript 和 Cookie。</li>
<li>关闭可能会拦截脚本的浏览器扩展后再试。</li>
<li>网络切换（例如从 Wi-Fi 切到移动数据）后请刷新页面。</li>
<li>仍然不行时，请联系这个网站的管理员。</li>
</ul>
<h2>隐私说明</h2>
<p>验证过程只读取浏览器环境的基础信息（例如是否启用自动化工具、窗口尺寸、语言设置），这些信息只用于判断访问是否来自真人，不用于广告或跨站追踪。详细的处理说明以网站运营方的隐私政策为准。</p>
</main></body></html>`;
}

export function defaultAppearance(policy: PolicyDocument): ChallengeAppearance {
  return policy.challenge.appearance;
}
