/**
 * 「把提示词发给 AI」的提示词。
 *
 * 提示词里的代码一律调用 snippets.ts / origin/snippets.ts 里站长正在复制的那几个函数生成，
 * 不在这里另写一份：页面上的片段改了，提示词跟着变，不会出现两套说法。
 *
 * 提示词里绝不出现站点密钥和源站密钥。这一点不靠生成后过滤，靠类型：PromptFacts 里没有任何密钥字段，
 * 生成函数拿不到密钥，也就不可能把它写进去。
 */
import { expressSnippet, SIGNATURE_RULES } from '../origin/snippets';
import { captchaHtml, captchaJsRender, clearanceMiddlewareExpress, offlineVerifyNode, proxyUrl, shieldHtml, siteverifyNode, spaTokenJs } from './snippets';

/** 场景。顺序就是下拉里的顺序。 */
export type PromptScenario = 'shield-page' | 'shield-backend' | 'captcha-form' | 'proxy' | 'generic';

export const PROMPT_SCENARIOS: { value: PromptScenario; label: string; hint: string }[] = [
  { value: 'shield-page', label: '嵌入式防护盾 · 普通网页', hint: '只在网页里放一段脚本，不改后端' },
  { value: 'shield-backend', label: '嵌入式防护盾 · 后端校验凭证（正式接法）', hint: '脚本加上后端认 Cookie 里的通行令牌' },
  { value: 'captcha-form', label: '登录 / 注册 / 下单表单加人机验证组件', hint: '表单里放组件，后端校验令牌' },
  { value: 'proxy', label: '整站代理（我有源站服务器）', hint: '流量先经过防护盾，再到我的服务器' },
  { value: 'generic', label: '通用（让 AI 先判断该用哪种）', hint: '不确定该用哪种就选这个' },
];

/**
 * 生成提示词要用的站点信息，全部是公开信息：siteKey 和脚本地址本来就写在网页里，
 * 密钥编号会随每个回源请求发出去。没有源站时 originKeyId 为 null。
 * 脚本地址原样用接口给的（现在是「稳定版」地址，始终指向最新脚本），这里不自己拼。
 */
export interface PromptFacts {
  siteKey: string;
  slug: string;
  baseUrl: string;
  /** 脚本的版本号。只是告诉 AI 现在是哪一版，不拼进地址里。 */
  build: string;
  /** 通行令牌的 Cookie 名。 */
  cookieName: string;
  /** 嵌入式防护盾脚本的完整地址（接口给的，照抄）。 */
  shieldScript: string;
  /** 人机验证组件脚本的完整地址（接口给的，照抄）。 */
  captchaScript: string;
  /** 已配置源站时的签名密钥编号。它是公开的，不是密钥。 */
  originKeyId: string | null;
}

/** Markdown 代码块。 */
function fence(lang: string, code: string): string {
  return ['```' + lang, code, '```'].join('\n');
}

/**
 * 每个场景都要交代清楚的几条。secretEnv 是这个场景在后端读密钥用的环境变量名，和片段里写的一致。
 */
function rules(f: PromptFacts, secretEnv: string): string {
  return [
    '## 必须遵守',
    '1. 这是**人机验证**服务，不是统计脚本：它的作用是挡住脚本和机器人，让真人通过。',
    `2. 脚本地址和 data-sitekey 是控制台为我的站点生成的（脚本版本 ${f.build}；脚本地址是「稳定版」地址，始终指向最新脚本），一个字符都不能改，也不要换成别的地址、不要把脚本下载到自己站上。`,
    '3. 脚本要放在需要保护的页面上（整站都要保护就是每个页面都放），不能只放在首页。',
    `4. siteKey（下面以 sk_ 开头的那一串）是公开的，放在网页里没有问题。密钥（secret）不一样：它只能在网站后端（服务端）使用，从环境变量 ${secretEnv} 读取。不要把任何密钥写进前端代码、HTML 或浏览器端脚本，也不要提交进仓库；我不需要把密钥发给你，请不要向我要。`,
    '5. 做完不能只说「完成了」，要按最后一节真的验证，并把实际看到的结果告诉我。',
  ].join('\n');
}

/** 嵌入式防护盾：只在页面里放脚本，不改后端。 */
function shieldPage(f: PromptFacts): string {
  return [
    '我在用 M-Shield 给自己的网站加「防 CC + 人机验证」。请帮我完成下面的接入。',
    '我的情况（可以改成实际情况再发）：网页由我自己维护，能在页面模板里加代码；这次只放脚本，不改后端。',
    '',
    '【场景：嵌入式防护盾 · 普通网页】',
    '',
    '## 它是怎么工作的',
    '访客第一次访问时，脚本在后台完成验证（通常不到一秒，看不到任何界面），然后把通行令牌写进 Cookie。低风险时全程无感；风险高一点会显示一个短暂的等待层；再高才需要拖滑块。',
    '',
    rules(f, 'MSHIELD_SECRET'),
    '',
    '## 要做的事',
    '在每个页面的 </body> 前放上这一段（这是我这个站点的真实地址和标识）：',
    fence('html', shieldHtml(f.siteKey, f.shieldScript)),
    `我的项目如果有统一的布局（模板、根组件、_app / _document、base.html 这类），放在那里让每个页面都带上，不要在每个页面里重复贴。通行令牌的 Cookie 名是 ${f.cookieName}，脚本会自己写，不需要你写任何和 Cookie 有关的代码。`,
    '',
    '## 这种接法做到哪一步（请如实告诉我）',
    '它只让脚本在页面上运行并完成验证，网站后端不会因此拒绝任何请求。要让后端把没有凭证的请求挡回去，还得做「后端校验凭证」——那是控制台同一张卡片里另一个场景的提示词。',
    '',
    '## 做完之后请真的验证',
    '1. 把我的项目在本地跑起来，打开一个放了脚本的页面，打开浏览器开发者工具的 Network：对脚本地址的请求返回 200，Console 里没有和这个脚本有关的报错。',
    `2. 在 Application（应用）→ Cookies 里确认出现了名为 ${f.cookieName} 的 Cookie。没有的话，先检查脚本地址和 data-sitekey 是不是被改动过，再看 Console 里脚本的报错。`,
    '3. 告诉我：你改了哪些文件、每一处为什么这么放、验证时实际看到了什么。',
  ].join('\n');
}

/** 嵌入式防护盾：脚本加上后端中间件，正式接法。 */
function shieldBackend(f: PromptFacts): string {
  return [
    '我在用 M-Shield 给自己的网站加「防 CC + 人机验证」。请帮我完成下面的接入。',
    '我的情况（可以改成实际情况再发）：网站在自己服务器上，能改后端代码；要保护的是整站。',
    '',
    '【场景：嵌入式防护盾 · 后端校验凭证（正式接法）】',
    '',
    '## 它是怎么工作的',
    `访客第一次访问时，脚本在后台完成验证（通常不到一秒），通行令牌写进 Cookie ${f.cookieName}。网站后端只认这个 Cookie：有有效的令牌就正常处理；没有就返回一页「验证页」，验证通过后脚本会自动刷新页面。调接口（fetch / XHR）的请求没法显示验证页，后端返回 403 和固定的错误码，前端脚本会先完成验证再重试。`,
    '',
    rules(f, 'MSHIELD_SECRET'),
    '',
    '## 第一步：每个页面的 </body> 前放上脚本',
    fence('html', shieldHtml(f.siteKey, f.shieldScript)),
    '我的项目如果有统一的布局（模板、根组件），放在那里让每个页面都带上，不要在每个页面里重复贴。',
    '',
    '## 第二步：网站后端认 Cookie 里的通行令牌',
    `通行令牌是一个用站点密钥签名的 JWT（HS256）。校验时用密钥验签，再确认 iss、typ、sub 三项：iss 是 mshield，typ 是 clearance，sub 是我的 siteKey（${f.siteKey}）。`,
    '下面是 Express（Node.js）的参考写法，已经带上我的 siteKey 和脚本地址。我的项目是别的框架或语言的话，请按同样的规则实现，不要另创一套校验逻辑：',
    fence('js', clearanceMiddlewareExpress(f.siteKey, f.shieldScript)),
    '几点要求：',
    '- 中间件放在所有路由之前。密钥放在环境变量 MSHIELD_SECRET（我自己在服务器上配，不要写进代码，也不要向我要）。本地联调时也要先配上，否则所有人都会停在验证页。',
    '- 静态文件和防护盾自己的接口已经放行了。我的项目里还有不该被拦的路由（比如健康检查、支付回调），告诉我加在哪里。',
    '- 单页应用里不方便读 Cookie 的接口：前端把令牌放在请求头里，后端从 x-mshield-token 取出来，用同样的规则校验：',
    fence('js', spaTokenJs()),
    '',
    '## 做完之后请真的验证',
    '1. 打开一个需要保护的页面：第一次访问先看到验证页，自动通过后进入页面；刷新后直接进入。',
    '2. 用无痕窗口，或者用 curl 不带 Cookie 请求一个页面地址：应该返回 403 和验证页的 HTML，而不是正常内容。',
    '3. 同样不带 Cookie 请求一个接口：应该返回 403 和 {"error":"challenge_required"}。',
    '4. 如果你能改本地的环境变量：把 MSHIELD_SECRET 换成任意别的值再请求一次，令牌应该校验不过（说明后端真的在验签，而不是放行了所有人）。验证完改回来。',
    '5. 告诉我：改了哪些文件、每一步验证实际看到的结果、还有什么需要我自己在服务器上配置。',
  ].join('\n');
}

/** 人机验证组件：表单里放组件，后端校验令牌。 */
function captchaForm(f: PromptFacts): string {
  return [
    '我在用 M-Shield 给自己的网站加人机验证。请帮我完成下面的接入。',
    '我的情况（可以改成实际情况再发）：要加验证的是登录、注册这类表单。具体是哪几个页面，请你在项目里找，拿不准再问我。',
    '',
    '【场景：给登录 / 注册 / 下单这类表单加人机验证组件】',
    '',
    '## 它是怎么工作的',
    '表单里放一个小组件。用户点一下、拖个滑块或点几个字，通过后令牌自动写进名字为 mshield-captcha-response 的隐藏字段，随表单一起提交。网站后端收到后校验这个令牌：通过才处理。令牌 5 分钟有效、只能用一次。',
    '',
    rules(f, 'MSHIELD_SECRET'),
    '',
    '## 第一步：表单里放组件',
    '在提交按钮之前放上组件容器，脚本放在页面末尾（或者带 async defer 放在 head 里）：',
    fence('html', captchaHtml(f.siteKey, f.captchaScript)),
    '我的项目用的是 React、Vue 这类框架的话，组件容器要真实挂进 DOM 之后再加载脚本；也可以等脚本加载完后自己指定位置渲染：',
    fence('html', captchaJsRender(f.siteKey, f.captchaScript)),
    '',
    '## 第二步：后端校验令牌',
    '表单处理里拿到 mshield-captcha-response 字段后校验。密钥放在环境变量 MSHIELD_SECRET（我自己在服务器上配，不要写进代码，也不要向我要）。下面是调接口的写法（Node.js；别的语言照着做：POST 到同一个地址，JSON 里带 secret、response，可选 remoteip）：',
    fence('js', siteverifyNode(f.baseUrl)),
    '校验不过（success 不是 true）就拒绝这次提交，比如提示「请先完成验证」。不要当作验证通过，也不要因为校验接口超时就放行。',
    '',
    '## 第三步：处理过期',
    '用户在页面上停留超过 5 分钟再提交，令牌会过期，后端校验失败。收到失败时调 window.mshieldCaptcha.reset() 让组件复位、请用户重新验证，不要让用户刷新整个页面。',
    '',
    '## 做完之后请真的验证',
    '1. 打开有表单的页面：组件显示出来，能完成验证；验证通过后，表单里名字为 mshield-captcha-response 的隐藏字段有值。',
    '2. 用 curl 直接提交表单地址，不带令牌（或者带一串乱写的令牌）：后端应该拒绝，不会真的执行登录 / 注册 / 下单。',
    '3. 正常走一遍表单：提交成功。',
    '4. 告诉我：改了哪些文件、每一步验证实际看到的结果、还有什么需要我自己在服务器上配置。',
  ].join('\n');
}

/** 整站代理：流量先经过防护盾，再到源站。 */
function proxy(f: PromptFacts): string {
  const hasOrigin = f.originKeyId !== null;
  return [
    '我在用 M-Shield 给自己的网站加「防 CC + 人机验证」。请帮我完成下面的接入。',
    '我的情况（可以改成实际情况再发）：我有源站服务器，能改它的代码。',
    '',
    '【场景：整站代理（我有源站服务器）】',
    '',
    '## 它是怎么工作的',
    '访客通过防护盾的访问地址进入，防护盾先验证访客，通过的请求才转到我的源站（我的服务器）。请求在到达我的服务器之前就被验证和过滤，防 CC 的效果最好。',
    hasOrigin ? `我的访问地址：${proxyUrl(f.baseUrl, f.slug)}` : '我在控制台里还没有填源站地址，所以现在还没有可用的访问地址。我会到控制台「源站」页去填（只填协议、域名和端口）。',
    '',
    rules(f, 'MSHIELD_ORIGIN_SECRET'),
    '',
    '## 第一件事：源站校验防护盾的签名（防止有人绕过防护盾直连源站）',
    hasOrigin
      ? `防护盾回源时会带一个签名头 x-mshield-signature。请在我的源站加上校验，拒绝不带有效签名的请求。密钥编号是 ${f.originKeyId}；密钥放在环境变量 MSHIELD_ORIGIN_SECRET（我自己在服务器上配，不要写进代码，也不要向我要）。`
      : '防护盾回源时会带一个签名头 x-mshield-signature。请在我的源站加上校验，拒绝不带有效签名的请求。密钥编号在控制台「源站」页；密钥放在环境变量 MSHIELD_ORIGIN_SECRET（我自己在服务器上配，不要写进代码，也不要向我要）。',
    '下面是 Express（Node.js）的参考写法（Fastify 的写法在控制台「源站」页）：',
    fence('js', expressSnippet(f.originKeyId ?? '')),
    '我的源站是别的框架或语言的话，按这几条规则实现：',
    ...SIGNATURE_RULES.map((r) => `- ${r.title}：${r.body}`),
    '注意：直接访问源站（不经防护盾）的请求也会被拒绝，这是预期行为。开发环境可以用环境变量关掉这段校验，但生产环境必须开着。',
    '',
    '## 第二件事：页面里的资源地址用相对路径',
    'style.css、./app.js 这样写。以 / 开头的根相对路径会指到防护盾自己的根路径上去（除非我用自己的域名转发）。请检查我的模板和构建配置（publicPath、base 这一类）。',
    '',
    '## 第三件事：单页应用的接口请求',
    '站点里的接口（fetch、XHR）在没有通行令牌时会收到 403 和 {"error":{"code":"challenge_required"}}。在页面里放上嵌入式防护盾的脚本，发请求前用 window.mshield.ensure() 先拿令牌再重试：',
    fence('html', shieldHtml(f.siteKey, f.shieldScript)),
    fence('js', spaTokenJs()),
    '另外：这个入口不支持 WebSocket。我的项目用到的话，告诉我怎么处理。',
    '',
    '## 做完之后请真的验证',
    hasOrigin ? '1. 通过访问地址打开网站：第一次访问出现验证页，通过后进入；刷新后直接进入。' : '1. 等我在控制台填好源站地址之后，通过访问地址打开网站：第一次访问出现验证页，通过后进入；刷新后直接进入。',
    '2. 直接访问源站地址（不经防护盾、不带签名）：应该被拒绝（403）。',
    '3. 页面里的样式、脚本、图片都正常加载，没有因为路径不对而 404。',
    '4. 告诉我：改了哪些文件、每一步验证实际看到的结果、还有什么需要我自己在控制台或服务器上配置。',
  ].join('\n');
}

/** 通用：先让 AI 判断该用哪种，再接入。 */
function generic(f: PromptFacts): string {
  const hasOrigin = f.originKeyId !== null;
  return [
    '我在用 M-Shield 给自己的网站加「防 CC + 人机验证」，但我不确定该用哪种接法。请你先帮我判断，然后帮我接入。',
    '',
    '【场景：通用】',
    '',
    '## 三种接法',
    '1. 嵌入式防护盾：在自己服务器的网页里放一段脚本，访客在后台完成验证，通行令牌写进 Cookie，网站后端认这个 Cookie。适合必须用自己的域名、又不方便让流量先经过防护盾的网站。',
    '2. 整站代理：访客通过防护盾的访问地址进入，请求在到达我的服务器之前就被验证和过滤。防 CC 的效果最好，前提是我有源站服务器、能让流量先经过防护盾。',
    '3. 人机验证组件：登录、注册、下单这类表单里放一个小组件，后端校验令牌。它只管「这一步操作是不是真人」，可以和上面两种同时用。',
    '',
    '## 请先问我这几句，再决定',
    '- 网站部署在哪里？有自己的服务器、能改后端代码吗，还是静态托管？',
    '- 域名解析和转发层能改吗（能不能让流量先经过一个反向代理）？',
    '- 我想解决的是整站被刷（CC），还是只想保护登录、注册、下单这几个表单？',
    '',
    rules(f, 'MSHIELD_SECRET'),
    '',
    '## 我的站点信息（控制台生成的，不能改）',
    `- siteKey：${f.siteKey}`,
    `- 脚本版本：${f.build}`,
    `- 嵌入式防护盾脚本：${f.shieldScript}`,
    `- 人机验证组件脚本：${f.captchaScript}`,
    `- 通行令牌的 Cookie 名：${f.cookieName}`,
    hasOrigin ? `- 源站已配置。整站代理的访问地址：${proxyUrl(f.baseUrl, f.slug)}` : '- 源站还没有配置。要用整站代理的话，我先到控制台「源站」页配置。',
    '',
    '## 两种脚本的放法',
    '嵌入式防护盾（每个页面的 </body> 前）：',
    fence('html', shieldHtml(f.siteKey, f.shieldScript)),
    '人机验证组件（放进表单）：',
    fence('html', captchaHtml(f.siteKey, f.captchaScript)),
    '',
    '## 后端怎么校验凭证',
    `凭证是一个用站点密钥签名的 JWT（HS256）。用密钥验签，再确认 iss 是 mshield、sub 是我的 siteKey（${f.siteKey}）、typ 是 captcha（表单凭证）或 clearance（嵌入式防护盾的通行令牌）。密钥放在环境变量 MSHIELD_SECRET（我自己在服务器上配，不要写进代码，也不要向我要）。`,
    '调接口校验（能顺带确认凭证没有被重复使用）：',
    fence('js', siteverifyNode(f.baseUrl)),
    '离线校验（Node.js）。片段里的 sk_你的站点标识 换成上面的 siteKey：',
    fence('js', offlineVerifyNode()),
    '决定接法之后：嵌入式防护盾的完整后端中间件、整站代理的源站签名校验，代码在控制台同一张卡片里对应的场景下。请提醒我把那一段提示词也发给你。',
    '',
    '## 做完之后请真的验证',
    '- 放了脚本的页面：Network 里对脚本地址的请求返回 200，脚本确实执行了。',
    '- 涉及后端校验的：用 curl 不带凭证直接请求，后端会拒绝；正常带凭证的请求能通过。',
    '- 用整站代理的：绕过防护盾直接访问源站会被拒绝。',
    '把你选了哪种、为什么、改了哪些文件、每一步实际看到的结果告诉我。',
  ].join('\n');
}

/** 按场景生成提示词。 */
export function buildPrompt(scenario: PromptScenario, facts: PromptFacts): string {
  switch (scenario) {
    case 'shield-page':
      return shieldPage(facts);
    case 'shield-backend':
      return shieldBackend(facts);
    case 'captcha-form':
      return captchaForm(facts);
    case 'proxy':
      return proxy(facts);
    case 'generic':
      return generic(facts);
  }
}
