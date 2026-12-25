/**
 * 控制台的冒烟测试：用本机的 Edge 或 Chrome（无头）真正打开页面，登录，逐页走一遍。
 * 检查的是 DOM 和控制台错误，不是截图。截图只存下来供人复核。
 *
 * 前置：控制面已启动（默认 127.0.0.1:4787，冒烟测试直接访问 SMOKE_BASE_URL 下的 /api 和 /shield），
 * 控制台已构建（apps/console/dist），且已经用 seed 脚本灌过数（「最近 15 分钟」要有数据）。见仓库 README 的「本地开发」。
 *
 *   pnpm smoke
 * 环境变量：SMOKE_BASE_URL、SEED_EMAIL、SEED_PASSWORD、SMOKE_SHOTS_DIR、SMOKE_ACCOUNT、SMOKE_MAIL_URL
 *   SMOKE_ACCOUNT=1 时额外检查注册、找回密码、账号设置、系统管理（要新版本的控制面；默认跳过）。
 *   其中要邮箱验证码的步骤（注册、找回密码）要从 SMOKE_MAIL_URL 指的收信服务里取验证码
 *   （_fake-mail-sink.mjs，控制面的 MESHIELD_EMAIL_API_URL 也指向它）；没设就跳过这几步。
 *
 * 账号相关的两组检查（accountChecks、accountFlowChecks）导出给临时脚本 _account-pages.mjs 用。
 * 直接运行本文件时才会跑 main()。
 */

import { existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const BASE = (process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:4173').replace(/\/$/, '');
const EMAIL = process.env.SEED_EMAIL ?? 'dev@mshield.local';
const PASSWORD = process.env.SEED_PASSWORD ?? 'mshield-dev-password';
const SHOTS = process.env.SMOKE_SHOTS_DIR ?? join(tmpdir(), 'opencode', 'mshield-shots');
/** 新页面（账号体系、系统管理）和新卡片的截图单独放一个子目录，不和站点页面的混在一起。 */
const PAGE_SHOTS = join(SHOTS, 'console');
/** 设了 SMOKE_ACCOUNT=1 才检查注册、找回密码、账号设置、系统管理这几个页面。 */
const ACCOUNT = process.env.SMOKE_ACCOUNT === '1';
/** 收信服务的地址（_fake-mail-sink.mjs）。设了才能取到验证码、跑注册和找回密码的完整流程。 */
const MAIL_URL = (process.env.SMOKE_MAIL_URL ?? '').replace(/\/$/, '');

const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
];

/** 「把提示词发给 AI」的四个场景，顺序和下拉里一样。整站代理已经从产品里去掉，不再有它。 */
const PROMPT_SCENARIOS = [
  '嵌入式防护盾 · 只在网页里放脚本',
  '嵌入式防护盾 · 再加一层后端校验（推荐）',
  '登录 / 注册 / 下单表单加人机验证组件',
  '通用（让 AI 先判断该用哪种）',
];

const results = [];
const pageErrors = [];
const consoleErrors = [];
/**
 * 需要后端配套、后端还没到位时跳过的检查。控制台已经按约定写好了，接口一上线这些检查就会真的跑；
 * 在那之前记成「跳过」而不是失败，免得控制台的进度被后端任务卡住，也不会假装通过。
 */
const pending = [];
/** 账号流程里故意触发的接口失败（密码不对的 401、验证码不对的 400 等）。单独记下来给人看，不算问题。 */
const expectedFailures = [];
/** 三份错误记录，导出给临时脚本 _account-pages.mjs 汇总用（它复用这里的检查，检查里用的是这里的 watch）。 */
export const smokeErrors = { pageErrors, consoleErrors, expectedFailures };

function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

/** 后端还没支持某个新字段时，这条检查记成「跳过」（不算通过，也不算失败），并在结尾单独列出来。 */
function checkPending(name, detail = '') {
  pending.push({ name, detail });
  console.log(`skip ${name}${detail ? ` — ${detail}` : ''}`);
}

/** 账号流程里会故意触发的接口失败：这些接口回 4xx 是测试要的结果。 */
const EXPECTED_ACCOUNT_FAILURE = /\/api\/v1\/(?:auth\/(?:register|login|email-code|forgot-password|reset-password)|account(?:\/password)?)$/;

function watch(page, label) {
  page.on('pageerror', (err) => pageErrors.push(`${label}: ${String(err)}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    // 未登录时查询会话会得到 401，浏览器把它记成一条资源加载错误。这是预期行为，不算问题。
    if (/Failed to load resource.*401/.test(msg.text())) return;
    // 登录页会问一句「开放注册了吗」。旧版本的控制面没有这个接口（404），这时不显示注册入口，页面照常可用，同样不算问题。
    if (/Failed to load resource.*404/.test(msg.text()) && /\/api\/v1\/auth\/settings/.test(msg.location()?.url ?? '')) return;
    const url = msg.location()?.url ?? '';
    // 账号流程里故意触发的接口失败（密码不对的 401、验证码不对的 400、停用账号的 403…）。单独记下来，不算问题。
    if (/Failed to load resource.*4\d\d/.test(msg.text()) && EXPECTED_ACCOUNT_FAILURE.test(url)) {
      expectedFailures.push(`${label}: ${msg.text()} [${url.replace(BASE, '')}]`);
      return;
    }
    consoleErrors.push(`${label}: ${msg.text()}`);
  });
}

const pathOf = (url) => new URL(url).pathname;
/** 解析 JSON，解不开返回 null。 */
const safeJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** antd 会在恰好两个汉字的按钮中间插一个空格（「登 录」），所以按正则匹配。 */
const LOGIN_BUTTON = { name: /登\s*录/ };
const NEXT_BUTTON = { name: /下\s*一\s*步/ };

/**
 * 表单的提交按钮按「type=submit + 文字」找，不按无障碍名字。提交过一次之后按钮上的加载图标要等退场动画结束才消失，
 * 无头浏览器里这个动画不一定结束，名字里就会一直多一个「loading」。
 */
const submitButton = (page, text) => page.locator('button[type=submit]', { hasText: text });

/** antd 的全局提示（右上角飘出来的那种）。等它出现，返回它的文字。 */
const messageText = (page, text) => page.locator('.ant-message').getByText(text, { exact: false }).first();

/** 注册页的表单项。验证码输入框的标签没有挂到输入框上（它包在一个不带 name 的表单项里），所以按占位文字找。 */
const registerForm = (page) => ({
  email: page.getByLabel('邮箱', { exact: true }),
  accountName: page.getByLabel('账号名（可选）'),
  password: page.getByLabel('密码', { exact: true }),
  confirm: page.getByLabel('再输一次密码'),
  invite: page.getByLabel('邀请码', { exact: true }),
  code: page.getByPlaceholder('邮件里的验证码'),
  send: page.getByRole('button', { name: /发送验证码|重新发送/ }),
  submit: submitButton(page, /注\s*册/),
});

async function login(page, email = EMAIL, password = PASSWORD) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('邮箱').fill(email);
  await page.getByLabel('密码').fill(password);
  await page.getByRole('button', LOGIN_BUTTON).click();
  await page.waitForURL((url) => pathOf(url.toString()) === '/', { timeout: 20_000 });
}

/**
 * 提示词里不该有密钥。两个判断：一是没有任何长得像密钥的长串（密钥是 43 位的 base64url），
 * 二是没有把一个带引号的字面量赋给名字里带 secret 的变量（片段里密钥一律读环境变量）。
 */
function looksLikeItHasSecret(text) {
  const withoutUrls = text.replace(/https?:\/\/\S+/g, '');
  return /[A-Za-z0-9_-]{40,}/.test(withoutUrls) || /(?:SECRET|secret)\s*[:=]\s*['"][^'"]+['"]/.test(text);
}

/**
 * 「把提示词发给 AI」里的场景下拉。antd 把 aria-label 同时挂在容器和输入框上，而输入框又被选中的那一项盖住点不到，
 * 所以先用角色找到输入框，再点它所在的容器。
 */
const scenarioSelect = (page) => page.locator('.ant-select').filter({ has: page.getByRole('combobox', { name: '选择场景' }) });

/** 把「把提示词发给 AI」的四个场景挨个选一遍，返回每个场景的提示词。 */
async function collectPrompts(page) {
  const box = page.getByLabel('提示词');
  const select = scenarioSelect(page);
  const out = [];
  for (const label of PROMPT_SCENARIOS) {
    await select.click();
    await page.locator('.ant-select-dropdown .ant-select-item-option', { hasText: label }).click();
    await page.locator('.ant-select-selection-item', { hasText: label }).waitFor({ timeout: 5_000 });
    out.push({ label, text: await box.inputValue() });
  }
  return out;
}

/**
 * 账号体系相关页面的检查：账号设置、顶栏的用户菜单、系统管理、注册、找回密码。
 * 新旧控制面都能跑：接口 404 时只验证「显示错误态、不白屏」，接口都在时再验证内容。
 * page 是已经登录的页，loggedOut 是没登录的浏览器上下文（注册和找回密码页在它里面打开）。
 */
export async function accountChecks({ page, loggedOut, check, apiGet, shotPage }) {
  // ---------- 账号设置 ----------
  await page.goto(`${BASE}/account`, { waitUntil: 'networkidle' });
  const accountReady = await page.getByRole('heading', { name: '账号设置' }).waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
  check('账号设置：页面渲染出标题', accountReady, `${BASE}/account`);
  if (accountReady) {
    for (const title of ['账号', '修改密码', '登录设备', '注销账号']) {
      check(`账号设置：有「${title}」`, await page.locator('.ant-card-head-title', { hasText: title }).first().isVisible());
    }
    check('账号设置：有红色的「注销账号」按钮', await page.getByRole('button', { name: '注销账号' }).evaluate((el) => el.classList.contains('ant-btn-dangerous')));
    check('账号设置：写明会删除全部站点和数据、不可恢复', await page.getByText('会删除全部站点和数据，不可恢复', { exact: false }).first().isVisible());
    const sessionsStatus = (await apiGet('/api/v1/account/sessions')).status;
    if (sessionsStatus === 200) {
      await page.locator('.ant-table-row').first().waitFor({ timeout: 15_000 });
      const rows = await page.locator('.ant-table-row').count();
      check('账号设置：登录设备列表有数据', rows > 0, `${rows} 台`);
      check('账号设置：登录设备里标出了「当前」', await page.locator('.ant-table-row .ant-tag', { hasText: '当前' }).first().isVisible());
    } else {
      check('账号设置：接口不可用时登录设备显示错误态而不是白屏', (await page.getByText('登录设备加载失败', { exact: true }).isVisible()) && sessionsStatus >= 400, `接口 ${sessionsStatus}`);
    }
    await shotPage(page, 'account.png');

    // ---------- 顶栏的用户菜单 ----------
    await page.getByRole('button', { name: '账号菜单' }).click();
    const menu = page.locator('.ant-dropdown:not(.ant-dropdown-hidden)');
    await menu.waitFor({ timeout: 5_000 });
    const menuText = (await menu.innerText()).replace(/\s+/g, ' ');
    check('用户菜单：有账号邮箱', menuText.includes(EMAIL), menuText);
    check('用户菜单：有「账号设置」和「退出登录」', menuText.includes('账号设置') && menuText.includes('退出登录'));
    const me = (await apiGet('/api/v1/auth/me')).json;
    const isAdmin = me?.user?.systemRole === 'admin';
    check(`用户菜单：${isAdmin ? '系统管理员能看到「系统管理」' : '普通用户看不到「系统管理」'}`, menuText.includes('系统管理') === isAdmin);
    await page.keyboard.press('Escape');

    // ---------- 系统管理 ----------
    await page.goto(`${BASE}/admin`, { waitUntil: 'networkidle' });
    const adminVisible = await page.getByRole('heading', { name: '系统管理' }).waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
    const forbiddenVisible = await page.getByText('需要系统管理员权限', { exact: true }).isVisible().catch(() => false);
    check('系统管理：路由能打开', adminVisible || forbiddenVisible, `${BASE}/admin`);
    check('系统管理：只有系统管理员能进', isAdmin ? adminVisible : forbiddenVisible, isAdmin ? '' : '非管理员应看到「需要系统管理员权限」');
    if (isAdmin && adminVisible) {
      const tabs = (await page.locator('.mshield-page > .ant-tabs > .ant-tabs-nav .ant-tabs-tab').allTextContents()).map((t) => t.trim());
      check('系统管理：四个标签是 概览、用户、站点、平台设置', tabs.join(',') === '概览,用户,站点,平台设置', tabs.join(' → '));
      const kpis = page.locator('.mshield-page .mshield-kpi-value');
      await kpis.first().waitFor({ timeout: 15_000 });
      // 指标卡加载中显示的是骨架屏（不是转圈），等它撤掉再读数字。
      await page.locator('.ant-skeleton').first().waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => undefined);
      const values = (await kpis.allTextContents()).map((t) => t.trim());
      check('系统管理：概览有 8 个数字', values.length === 8 && values.every((v) => /^[\d,]+$/.test(v)), values.join(' / '));
      await shotPage(page, 'admin-overview.png');

      // 切标签页时旧面板还在文档里（有淡出动画），行数要在当前标签页的面板里数。
      const adminPane = (name) => page.getByRole('tabpanel', { name, exact: true });
      await page.getByRole('tab', { name: '用户' }).click();
      await adminPane('用户').locator('.ant-table-row').first().waitFor({ timeout: 15_000 });
      const userRows = await adminPane('用户').locator('.ant-table-row').count();
      check('系统管理：用户表有数据', userRows > 0, `${userRows} 行`);
      check('系统管理：用户表里有自己', await adminPane('用户').locator('.ant-table-row', { hasText: EMAIL }).first().isVisible());
      check('系统管理：有「新建用户」按钮', await page.getByRole('button', { name: /新建用户/ }).isVisible());
      check('系统管理：对自己不能停用、删除、取消管理员（按钮置灰）', (await adminPane('用户').locator('.ant-table-row', { hasText: EMAIL }).locator('button:disabled').count()) >= 2);
      await shotPage(page, 'admin-users.png');

      await page.getByRole('tab', { name: '站点' }).click();
      await adminPane('站点').locator('.ant-table-row').first().waitFor({ timeout: 15_000 });
      await page.waitForTimeout(300);
      const siteRows = await adminPane('站点').locator('.ant-table-row').count();
      check('系统管理：站点表有数据', siteRows > 0, `${siteRows} 行`);
      await shotPage(page, 'admin-sites.png');

      await page.getByRole('tab', { name: '平台设置' }).click();
      await adminPane('平台设置').getByLabel('开放注册').waitFor({ timeout: 15_000 });
      check('系统管理：平台设置有开放注册、邀请码、默认站点上限', (await adminPane('平台设置').getByLabel('注册需要邀请码').isVisible()) && (await adminPane('平台设置').getByLabel('默认站点上限').isVisible()) && (await adminPane('平台设置').getByText('邀请码', { exact: true }).first().isVisible()));
      check('系统管理：平台设置有「保存」按钮', await adminPane('平台设置').getByRole('button', { name: /保\s*存/ }).isVisible());
      await shotPage(page, 'admin-settings.png');
    } else {
      await shotPage(page, 'admin-forbidden.png');
    }
  }

  // ---------- 注册、找回密码（没登录的浏览器） ----------
  // 每一项：地址、页面名、接口不可用或功能没开时应该看到的话。
  const guest = await loggedOut.newPage();
  watch(guest, '未登录');
  const authSettings = await apiGet('/api/v1/auth/settings');
  const settingsOk = authSettings.status === 200 && Boolean(authSettings.json);
  for (const [path, title, blocked] of [
    ['/register', '注册页', ['暂时不能注册', '现在没有开放注册']],
    ['/forgot-password', '找回密码页', ['暂时无法找回密码', '找回密码要用邮件服务']],
  ]) {
    await guest.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
    const rendered = await guest.locator('.ant-card').first().waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
    check(`${title}：路由能打开、不是白屏`, rendered, `${BASE}${path}`);
    const text = (await guest.locator('body').innerText()).replace(/\s+/g, ' ');
    const sendButton = guest.getByRole('button', { name: /发送验证码/ });
    if (path === '/register') {
      const open = settingsOk && authSettings.json.registrationOpen === true;
      check(open ? '注册页：开放注册时显示表单' : '注册页：没开放注册（或接口不可用）时显示说明', open ? (await guest.locator('button[type=submit]', { hasText: /注\s*册/ }).isVisible()) : blocked.some((t) => text.includes(t)), text.slice(0, 60));
      if (open && authSettings.json.inviteRequired) check('注册页：要邀请码时有邀请码输入框', await guest.getByLabel('邀请码').isVisible());
      if (open && authSettings.json.emailConfigured) check('注册页：邮件服务可用时有「发送验证码」按钮', await sendButton.isVisible());
      // 注册页和登录页用同一个组件：配置了的话一进来就在表单里。
      if (open) {
        if (authSettings.json.selfCaptcha) check('注册页：配置了人机验证时一进来就渲染组件', await guest.locator('.ms-captcha-row').first().isVisible());
        else checkPending('注册页：配置了人机验证时一进来就渲染组件', '冒烟环境没有配 MESHIELD_SELF_CAPTCHA_SITEKEY');
      }
    } else {
      const usable = settingsOk && authSettings.json.emailConfigured === true;
      check(usable ? '找回密码页：邮件服务可用时显示表单' : '找回密码页：邮件服务不可用时显示说明', usable ? (await sendButton.isVisible()) : blocked.some((t) => text.includes(t)), text.slice(0, 60));
    }
    await shotPage(guest, `${path.slice(1)}.png`);
  }
  await guest.close();
}

/**
 * 账号体系的完整流程（SMOKE_ACCOUNT=1 时跑）：注册、登录、退出、找回密码、账号设置、系统管理、被暂停站点的横幅。
 * 会真的注册用户、建用户、建站点、改平台设置：只能对着一次性的本地库跑。建的东西会删掉，改过的设置会改回去
 * （邀请码例外：重新生成之后旧的回不来）。
 * 要邮箱验证码的步骤需要 mailUrl 指向收信服务（_fake-mail-sink.mjs）；没给、或者控制面没配邮件时跳过这几步。
 */
export async function accountFlowChecks({ browser, check, shotPage, mailUrl }) {
  const stamp = Date.now().toString(36);
  const newUser = `smoke-${stamp}@example.com`;
  const managedUser = `smoke-managed-${stamp}@example.com`;
  const password1 = 'smoke-pass-one-123';
  const password2 = 'smoke-pass-two-456';
  const BANNER = '这个站点已被平台管理员暂停，验证和防护接口都按『没有开启防护』处理。如有疑问请联系平台管理员。';

  /** 等收信服务收到发给这个邮箱、主题包含 subjectPart 的邮件。控制面收到请求之后才发信，会晚一点。 */
  const waitMail = async (to, subjectPart) => {
    for (let i = 0; i < 40; i += 1) {
      const res = await fetch(`${mailUrl}/last?to=${encodeURIComponent(to)}`);
      if (res.ok) {
        const mail = await res.json();
        if (!subjectPart || String(mail.subject).includes(subjectPart)) return mail;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return null;
  };
  const codeOf = (mail) => /(\d{6})/.exec(mail?.text ?? '')?.[1] ?? '';

  const newContext = async (label) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    watch(page, label);
    return { ctx, page };
  };

  /** 试着用某个账号登录。返回进没进总览；没进时把页面上的提示带回来。 */
  const tryLogin = async (email, password) => {
    const { ctx, page } = await newContext('登录尝试');
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('邮箱').fill(email);
    await page.getByLabel('密码').fill(password);
    await page.getByRole('button', LOGIN_BUTTON).click();
    // 登录失败时右上角的提示 3 秒后就消失，所以不能等超时后才去读：进总览和出现提示，哪个先到等哪个。
    await Promise.race([
      page.waitForURL((url) => pathOf(url.toString()) === '/', { timeout: 15_000 }).catch(() => undefined),
      page.locator('.ant-message-notice').first().waitFor({ timeout: 15_000 }).catch(() => undefined),
    ]);
    await page.waitForTimeout(400);
    const landed = pathOf(page.url()) === '/';
    const notice = landed ? '' : ((await page.locator('.ant-message').innerText().catch(() => '')) || '').replace(/\s+/g, ' ');
    await ctx.close();
    return { landed, notice };
  };

  // ---------- 管理员登录，看平台设置 ----------
  const admin = await newContext('账号流程·管理员');
  const ap = admin.page;
  await login(ap);
  /** 用管理员的登录态直接调接口。 */
  const api = async (method, path, body) => {
    const res = await admin.ctx.request.fetch(`${BASE}${path}`, { method, data: body, headers: body === undefined ? undefined : { 'content-type': 'application/json' } });
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status(), json };
  };
  const adminSettings = await api('GET', '/api/v1/admin/settings');
  if (adminSettings.status !== 200 || !adminSettings.json) {
    check('账号流程：当前账号是系统管理员，能读平台设置（后面都建立在它上面）', false, `GET /admin/settings 回 ${adminSettings.status}`);
    await admin.ctx.close();
    return;
  }
  const original = adminSettings.json;

  // 上一轮中途失败可能留下测试用户和测试站点（被暂停的那种会一直按「没有开启防护」处理）。先清掉。
  for (const user of (await api('GET', '/api/v1/admin/users?query=smoke-&pageSize=100')).json?.items ?? []) await api('DELETE', `/api/v1/admin/users/${user.id}`);
  for (const site of ((await api('GET', '/api/v1/sites')).json ?? []).filter((s) => s.name === '冒烟·暂停测试站')) {
    if (site.paused) await api('POST', `/api/v1/admin/sites/${site.id}/pause`, { paused: false });
    await api('DELETE', `/api/v1/sites/${site.id}`);
  }

  const openSettings = async () => {
    await ap.goto(`${BASE}/admin?tab=settings`, { waitUntil: 'networkidle' });
    await ap.getByRole('switch', { name: '开放注册' }).waitFor({ timeout: 15_000 });
  };
  const setSwitch = async (name, on) => {
    const sw = ap.getByRole('switch', { name });
    if ((await sw.getAttribute('aria-checked')) !== String(on)) await sw.click();
  };
  /** 点「保存」并等保存的接口回来。 */
  const saveSettings = async () => {
    const saved = ap.waitForResponse((r) => r.url().includes('/api/v1/admin/settings') && r.request().method() === 'PUT', { timeout: 15_000 });
    await submitButton(ap, /保\s*存/).first().click();
    const res = await saved;
    await messageText(ap, '已保存').waitFor({ timeout: 5_000 });
    return { status: res.status(), body: res.ok() ? await res.json() : null };
  };

  // 流程要「开放注册 + 需要邀请码」才走得通。不是这个状态就用界面改成它，最后改回去。
  await openSettings();
  if (original.registrationOpen !== true || original.inviteRequired !== true) {
    await setSwitch('开放注册', true);
    await setSwitch('注册需要邀请码', true);
    const saved = await saveSettings();
    check('系统管理·平台设置：能用界面打开注册、打开邀请码并保存', saved.status === 200 && saved.body?.registrationOpen === true && saved.body?.inviteRequired === true, `PUT 回 ${saved.status}`);
  }
  const pub = await (await fetch(`${BASE}/api/v1/auth/settings`)).json();
  check('账号流程：注册已开放、需要邀请码', pub?.registrationOpen === true && pub?.inviteRequired === true, JSON.stringify(pub));
  const needCode = pub?.emailConfigured === true;
  const canMail = needCode && Boolean(mailUrl);
  if (needCode && !mailUrl) console.log('  跳过注册和找回密码里要验证码的步骤：没设 SMOKE_MAIL_URL，取不到验证码');

  // 邀请码：默认是遮住的，点一下才显示。
  if ((await ap.getByRole('button', { name: /生成邀请码/ }).count()) > 0) {
    await ap.getByRole('button', { name: /生成邀请码/ }).click();
    await ap.locator('.ant-popconfirm').getByRole('button', { name: /生\s*成/ }).click();
    await messageText(ap, '已生成').waitFor({ timeout: 10_000 });
  }
  const masked = await ap.locator('.ant-typography code', { hasText: '•' }).count();
  await ap.getByRole('button', { name: '显示邀请码' }).click();
  const inviteCode = ((await ap.locator('.ant-typography code').first().textContent()) ?? '').trim();
  check('系统管理·平台设置：邀请码默认遮住，点一下能显示', masked === 1 && inviteCode.length >= 6 && !inviteCode.includes('•'), inviteCode);

  // ---------- 注册（邀请码 + 邮箱验证码） → 登录 → 退出 ----------
  const u = await newContext('账号流程·注册');
  if (needCode && !canMail) {
    check('注册：完整流程（要邮箱验证码，但取不到验证码）', false, '没设 SMOKE_MAIL_URL');
  } else {
    await u.page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    check('登录页：开放注册时有「注册」和「忘记密码」入口', (await u.page.getByRole('button', { name: '还没有账号？注册' }).isVisible()) && (await u.page.getByRole('button', { name: '忘记密码？' }).isVisible()));
    await u.page.getByRole('button', { name: '还没有账号？注册' }).click();
    const f = registerForm(u.page);
    await f.email.waitFor({ timeout: 15_000 });
    check('注册页：表单有邮箱、账号名（可选）、两次密码、邀请码', (await f.accountName.isVisible()) && (await f.confirm.isVisible()) && (await f.invite.isVisible()));
    check(needCode ? '注册页：要邮箱验证码时有验证码输入框和「发送验证码」' : '注册页：不发邮件时没有验证码输入框', needCode ? (await f.code.isVisible()) && (await f.send.isVisible()) : (await f.code.count()) === 0);
    await f.email.fill(newUser);
    await f.accountName.fill('冒烟测试的工作区');
    await f.password.fill(password1);
    await f.confirm.fill(password1);
    // 邀请码填错：直接被拒绝，也不发验证码。
    await f.invite.fill('WRONG-INVITE');
    if (needCode) {
      await f.send.click();
      await u.page.getByText('邀请码不对，请检查后重试。', { exact: true }).waitFor({ timeout: 10_000 });
    } else {
      await f.submit.click();
      await u.page.getByRole('alert').getByText('邀请码不对', { exact: false }).waitFor({ timeout: 10_000 });
    }
    check('注册：邀请码不对时被拒绝，并提示「邀请码不对」', pathOf(u.page.url()) === '/register');
    await f.invite.fill(inviteCode);
    if (needCode) {
      await f.send.click();
      await messageText(u.page, '验证码已发送到').waitFor({ timeout: 15_000 });
      const mail = await waitMail(newUser, '注册验证码');
      check('注册：验证码邮件真的发出去了（收信服务收到了）', Boolean(mail), mail ? `主题「${mail.subject}」` : '10 秒内没有收到');
      const countdown = u.page.getByRole('button', { name: /^\d+ 秒后重发$/ });
      await countdown.waitFor({ timeout: 5_000 });
      check('注册：「发送验证码」之后按钮进入倒计时并禁用', (await countdown.isDisabled()) && parseInt((await countdown.textContent()) ?? '0', 10) > 50, (await countdown.textContent()) ?? '');
      await shotPage(u.page, 'flow-register-code-sent.png');
      const code = codeOf(mail);
      check('注册：邮件里的验证码是 6 位数字', /^\d{6}$/.test(code), code ? `${code.length} 位` : '没取到');
      // 先故意填错一次：服务端拒绝，人留在注册页（同一个验证码允许错几次，错一次不影响后面）。
      await f.code.fill(code === '000000' ? '111111' : '000000');
      await f.submit.click();
      await u.page.getByRole('alert').getByText('验证码不对', { exact: false }).waitFor({ timeout: 10_000 });
      check('注册：验证码不对时留在注册页并提示', pathOf(u.page.url()) === '/register');
      await f.code.fill(code);
    }
    await f.submit.click();
    await u.page.waitForURL((url) => pathOf(url.toString()) === '/', { timeout: 20_000 });
    // 新账号还没有站点，总览显示的是「还没有站点」的空状态，所以等的是页面标题。
    await u.page.getByRole('heading', { name: '总览' }).waitFor({ timeout: 20_000 });
    const me = await (await u.ctx.request.get(`${BASE}/api/v1/auth/me`)).json();
    check('注册：成功后直接进总览，登录的就是新账号', me?.user?.email === newUser && me?.account?.name === '冒烟测试的工作区', JSON.stringify(me?.account));
    await shotPage(u.page, 'flow-registered-overview.png', false);
    await u.page.goto(`${BASE}/register`, { waitUntil: 'networkidle' });
    check('注册页：已经登录的人打开会被送回总览', pathOf(u.page.url()) === '/', pathOf(u.page.url()));

    // 退出登录。
    await u.page.getByRole('button', { name: '账号菜单' }).click();
    await u.page.locator('.ant-dropdown:not(.ant-dropdown-hidden)').getByText('退出登录').click();
    await u.page.waitForURL((url) => pathOf(url.toString()) === '/login', { timeout: 10_000 });
    check('退出登录：从用户菜单退出后回到登录页', true);
    await u.page.goto(`${BASE}/account`, { waitUntil: 'networkidle' });
    check('退出登录：受保护的页面进不去了，会被送回登录页', pathOf(u.page.url()) === '/login', pathOf(u.page.url()));
    const wrong = await tryLogin(newUser, 'definitely-wrong-pass');
    check('登录：密码不对时进不去，提示「邮箱或密码不对」', !wrong.landed && /邮箱或密码不对/.test(wrong.notice), wrong.notice);
    await login(u.page, newUser, password1);
    check('登录：用注册时的邮箱和密码能登录', pathOf(u.page.url()) === '/');

    // ---------- 账号设置：改名、登录设备、下线、退出其它设备、改密码 ----------
    await u.page.goto(`${BASE}/account`, { waitUntil: 'networkidle' });
    await u.page.getByLabel('账号名称').waitFor({ timeout: 15_000 });
    await u.page.getByLabel('账号名称').fill('冒烟改名');
    await submitButton(u.page, /保\s*存/).first().click();
    await messageText(u.page, '账号名称已更新').waitFor({ timeout: 5_000 });
    check('账号设置：改账号名称生效', (await (await u.ctx.request.get(`${BASE}/api/v1/auth/me`)).json())?.account?.name === '冒烟改名');

    const other = await newContext('账号流程·另一台设备');
    await login(other.page, newUser, password1);
    await u.page.reload({ waitUntil: 'networkidle' });
    await u.page.locator('.ant-table-row').nth(1).waitFor({ timeout: 10_000 });
    check('账号设置：登录设备列表里有当前和另一台，只有一台标「当前」', (await u.page.locator('.ant-table-row').count()) === 2 && (await u.page.locator('.ant-table-row .ant-tag', { hasText: '当前' }).count()) === 1);
    await shotPage(u.page, 'flow-account-sessions.png');
    await u.page.getByRole('button', { name: /下\s*线/ }).first().click();
    await u.page.locator('.ant-popconfirm').getByRole('button', { name: /下\s*线/ }).click();
    await messageText(u.page, '这台设备已退出').waitFor({ timeout: 5_000 });
    await u.page.waitForFunction(() => document.querySelectorAll('.ant-table-row').length === 1, null, { timeout: 10_000 });
    check('账号设置：能让另一台设备下线，列表里只剩当前这台', (await u.page.locator('.ant-table-row').count()) === 1);
    await other.page.goto(`${BASE}/account`, { waitUntil: 'networkidle' });
    check('账号设置：被下线的设备再打开受保护的页面会被送回登录页', pathOf(other.page.url()) === '/login', pathOf(other.page.url()));

    await login(other.page, newUser, password1);
    await u.page.reload({ waitUntil: 'networkidle' });
    await u.page.getByRole('button', { name: '退出其它设备' }).waitFor({ timeout: 10_000 });
    await u.page.getByRole('button', { name: '退出其它设备' }).click();
    await u.page.locator('.ant-popconfirm').getByRole('button', { name: /退出其它设备/ }).click();
    await messageText(u.page, '已让 1 台设备退出').waitFor({ timeout: 5_000 });
    await other.page.goto(`${BASE}/account`, { waitUntil: 'networkidle' });
    check('账号设置：「退出其它设备」后别的设备要重新登录', pathOf(other.page.url()) === '/login', pathOf(other.page.url()));
    await other.ctx.close();

    // 当前密码不对：服务端回 401 WRONG_PASSWORD，和「没登录」是同一个状态码。要按错误码区分，不能当成登录过期。
    await u.page.reload({ waitUntil: 'networkidle' });
    await u.page.getByLabel('当前密码').fill('wrong-current-pass');
    await u.page.getByLabel('新密码', { exact: true }).fill(password2);
    await u.page.getByLabel('再输一次新密码').fill(password2);
    await submitButton(u.page, '修改密码').click();
    await messageText(u.page, '当前密码不对。').waitFor({ timeout: 10_000 });
    await u.page.waitForFunction(() => document.querySelector('#currentPassword')?.value === '', null, { timeout: 5_000 }).catch(() => undefined);
    check('账号设置：当前密码不对时提示，人还在账号页，密码框已清空（没被当成登录过期）', pathOf(u.page.url()) === '/account' && (await u.page.getByLabel('当前密码').inputValue()) === '');
    await u.page.getByLabel('当前密码').fill(password1);
    await u.page.getByLabel('新密码', { exact: true }).fill(password2);
    await u.page.getByLabel('再输一次新密码').fill(password2);
    await submitButton(u.page, '修改密码').click();
    await messageText(u.page, '密码已修改。其它设备已退出，当前这个浏览器保持登录。').waitFor({ timeout: 10_000 });
    check('账号设置：改密码后当前这个浏览器保持登录', pathOf(u.page.url()) === '/account' && (await u.page.getByRole('heading', { name: '账号设置' }).isVisible()));
    const withOld = await tryLogin(newUser, password1);
    const withNew = await tryLogin(newUser, password2);
    check('账号设置：改密码后旧密码登录不了、新密码能登录', !withOld.landed && withNew.landed, withOld.notice);
  }
  await u.ctx.close();

  // ---------- 找回密码 → 注销账号 ----------
  if (canMail) {
    const g = await newContext('账号流程·找回密码');
    await g.page.goto(`${BASE}/forgot-password`, { waitUntil: 'networkidle' });
    await g.page.getByLabel('邮箱', { exact: true }).waitFor({ timeout: 15_000 });
    await g.page.getByLabel('邮箱', { exact: true }).fill(newUser);
    await g.page.getByRole('button', { name: '发送验证码' }).click();
    await g.page.getByText('如果邮箱已注册，验证码已发送', { exact: true }).waitFor({ timeout: 15_000 });
    const resetMail = await waitMail(newUser, '重置密码验证码');
    check('找回密码：验证码邮件真的发出去了（收信服务收到了）', Boolean(resetMail), resetMail ? `主题「${resetMail.subject}」` : '10 秒内没有收到');
    check('找回密码：第二步的「重新发送」在倒计时里是禁用的', await g.page.getByRole('button', { name: /^\d+ 秒后重发$/ }).isDisabled());
    await shotPage(g.page, 'flow-forgot-code-sent.png');
    await g.page.getByPlaceholder('邮件里的验证码').fill(codeOf(resetMail));
    await g.page.getByLabel('新密码', { exact: true }).fill(password1);
    await g.page.getByLabel('再输一次新密码').fill(password1);
    await submitButton(g.page, '重置密码').click();
    await g.page.waitForURL((url) => pathOf(url.toString()) === '/login', { timeout: 15_000 });
    await g.page.getByText('密码已重置，请用新密码登录。', { exact: true }).waitFor({ timeout: 10_000 });
    check('找回密码：用邮件里的验证码重置成功，回到登录页并有提示', true);
    check('找回密码：登录页预先填好了邮箱', (await g.page.getByLabel('邮箱', { exact: true }).inputValue()) === newUser);
    await shotPage(g.page, 'flow-login-after-reset.png', false);
    await login(g.page, newUser, password1);
    check('找回密码：重置后用新密码能登录', pathOf(g.page.url()) === '/');

    // 注销这个测试账号（顺便把流程清理干净）。
    await g.page.goto(`${BASE}/account`, { waitUntil: 'networkidle' });
    await g.page.getByRole('button', { name: '注销账号' }).click();
    const delModal = g.page.locator('.ant-modal');
    await delModal.getByText('会删除全部站点和数据，不可恢复', { exact: false }).first().waitFor({ timeout: 5_000 });
    const delOk = delModal.getByRole('button', { name: '确认注销' });
    check('注销账号：窗口写明「会删除全部站点和数据，不可恢复」，不输入邮箱不能确认', await delOk.isDisabled());
    await delModal.getByLabel('输入账号邮箱确认').fill(newUser);
    await shotPage(g.page, 'flow-account-delete-modal.png', false);
    await delOk.click();
    await g.page.waitForURL((url) => pathOf(url.toString()) === '/login', { timeout: 15_000 });
    await messageText(g.page, '账号已注销').waitFor({ timeout: 5_000 });
    check('注销账号：输入邮箱确认后删除，回到登录页', true);
    check('注销账号：注销后再也登录不了', !(await tryLogin(newUser, password1)).landed);
    await g.ctx.close();
  }

  // ---------- 系统管理：用户 ----------
  await ap.goto(`${BASE}/admin?tab=users`, { waitUntil: 'networkidle' });
  const usersPane = ap.getByRole('tabpanel', { name: '用户', exact: true });
  await usersPane.locator('.ant-table-row').first().waitFor({ timeout: 15_000 });
  await ap.getByLabel('搜索用户').fill(EMAIL);
  await ap.getByLabel('搜索用户').press('Enter');
  await ap.getByText('共 1 人', { exact: false }).waitFor({ timeout: 10_000 });
  check('系统管理·用户：能按邮箱搜索', (await usersPane.locator('.ant-table-row').count()) === 1);
  await ap.getByLabel('搜索用户').fill('');
  await ap.getByLabel('搜索用户').press('Enter');
  await usersPane.locator('.ant-table-row').first().waitFor({ timeout: 10_000 });

  await ap.getByRole('button', { name: /新建用户/ }).click();
  const createModal = ap.locator('.ant-modal', { hasText: '新建用户' });
  await createModal.getByLabel('邮箱', { exact: true }).fill(managedUser);
  await createModal.getByLabel('站点上限').fill('3');
  await createModal.getByRole('button', { name: /创\s*建/ }).click();
  const tempModal = ap.locator('.ant-modal', { hasText: '临时密码只显示这一次' });
  await tempModal.waitFor({ timeout: 10_000 });
  const tempPassword = ((await tempModal.locator('code').first().textContent()) ?? '').trim();
  check('系统管理·用户：新建用户后弹窗给出临时密码，并说明只显示这一次', tempPassword.length >= 8, `${tempPassword.length} 个字符`);
  await shotPage(ap, 'flow-admin-created.png', false);
  await tempModal.getByRole('button', { name: '我已保存' }).click();
  const managedRow = usersPane.locator('.ant-table-row', { hasText: managedUser });
  await managedRow.waitFor({ timeout: 10_000 });
  check('系统管理·用户：新建的用户在表里，站点上限是填的 3', (await managedRow.innerText()).includes('0 / 3'));
  check('系统管理·用户：新建的用户能用临时密码登录', (await tryLogin(managedUser, tempPassword)).landed);

  await managedRow.getByRole('button', { name: /停\s*用/ }).click();
  await ap.locator('.ant-popconfirm').getByRole('button', { name: /停\s*用/ }).click();
  await messageText(ap, `${managedUser} 已停用`).waitFor({ timeout: 10_000 });
  await managedRow.getByText('已停用', { exact: true }).waitFor({ timeout: 10_000 });
  const disabled = await tryLogin(managedUser, tempPassword);
  check('系统管理·用户：停用后登录不了，登录页提示「账号已被停用，请联系平台管理员」', !disabled.landed && /账号已被停用，请联系平台管理员/.test(disabled.notice), disabled.notice);
  await shotPage(ap, 'flow-admin-user-disabled.png');
  await managedRow.getByRole('button', { name: /启\s*用/ }).click();
  await ap.locator('.ant-popconfirm').getByRole('button', { name: /启\s*用/ }).click();
  await messageText(ap, `${managedUser} 已启用`).waitFor({ timeout: 10_000 });
  check('系统管理·用户：启用后又能登录', (await tryLogin(managedUser, tempPassword)).landed);

  await managedRow.getByRole('button', { name: '重置密码' }).click();
  await ap.locator('.ant-popconfirm').getByRole('button', { name: /重\s*置/ }).click();
  await tempModal.waitFor({ timeout: 10_000 });
  const resetTemp = ((await tempModal.locator('code').first().textContent()) ?? '').trim();
  check('系统管理·用户：重置密码后弹窗给出新的临时密码', resetTemp.length >= 8 && resetTemp !== tempPassword);
  await tempModal.getByRole('button', { name: '我已保存' }).click();
  const oldAfterReset = await tryLogin(managedUser, tempPassword);
  const newAfterReset = await tryLogin(managedUser, resetTemp);
  check('系统管理·用户：重置后旧密码登录不了、新的临时密码能登录', !oldAfterReset.landed && newAfterReset.landed, oldAfterReset.notice);

  await managedRow.getByRole('button', { name: '设为管理员' }).click();
  await ap.locator('.ant-popconfirm').getByRole('button', { name: '设为管理员' }).click();
  await messageText(ap, `${managedUser} 已设为系统管理员`).waitFor({ timeout: 10_000 });
  const asAdmin = await newContext('账号流程·被设为管理员的用户');
  await login(asAdmin.page, managedUser, resetTemp);
  await asAdmin.page.goto(`${BASE}/admin`, { waitUntil: 'networkidle' });
  await asAdmin.page.locator('.ant-tabs-tab').first().waitFor({ timeout: 15_000 });
  check('系统管理·用户：设为管理员后，这个用户能打开系统管理', await asAdmin.page.getByRole('heading', { name: '系统管理' }).isVisible());
  await managedRow.getByRole('button', { name: '取消管理员' }).click();
  await ap.locator('.ant-popconfirm').getByRole('button', { name: /取消其管理员权限/ }).click();
  await messageText(ap, `${managedUser} 已不是系统管理员`).waitFor({ timeout: 10_000 });
  await asAdmin.page.reload({ waitUntil: 'networkidle' });
  await asAdmin.page.getByText('需要系统管理员权限', { exact: true }).waitFor({ timeout: 10_000 });
  check('系统管理·用户：取消管理员后，这个用户再打开系统管理看到「需要系统管理员权限」', true);
  await asAdmin.page.getByRole('button', { name: '账号菜单' }).click();
  const userMenu = asAdmin.page.locator('.ant-dropdown:not(.ant-dropdown-hidden)');
  await userMenu.waitFor({ timeout: 5_000 });
  check('用户菜单：普通用户的菜单里没有「系统管理」，但有「账号设置」', !(await userMenu.innerText()).includes('系统管理') && (await userMenu.innerText()).includes('账号设置'));
  await shotPage(asAdmin.page, 'flow-admin-forbidden.png', false);
  await asAdmin.ctx.close();

  await managedRow.getByRole('button', { name: /删\s*除/ }).click();
  const delUserModal = ap.locator('.ant-modal', { hasText: '删除用户' });
  const delUserOk = delUserModal.getByRole('button', { name: /^删\s*除$/ });
  await delUserOk.waitFor({ timeout: 5_000 });
  check('系统管理·用户：删除用户不输入邮箱时不能确认', await delUserOk.isDisabled());
  await delUserModal.getByLabel('输入邮箱确认删除').fill(managedUser);
  await delUserOk.click();
  await messageText(ap, `已删除 ${managedUser}`).waitFor({ timeout: 10_000 });
  await managedRow.waitFor({ state: 'detached', timeout: 10_000 });
  check('系统管理·用户：删除后接口里查不到这个用户', (await api('GET', `/api/v1/admin/users?query=${encodeURIComponent(managedUser)}`)).json?.total === 0);

  // ---------- 系统管理：站点的暂停 / 恢复，以及被暂停站点的横幅 ----------
  const tempSite = await api('POST', '/api/v1/sites', { name: '冒烟·暂停测试站', hostnames: ['smoke-paused.example.com'], initialMode: 'observe' });
  const tempSiteId = tempSite.json?.site?.id;
  check('系统管理·站点：建了一个用来测暂停的站点', Boolean(tempSiteId), `POST /sites 回 ${tempSite.status}`);
  let paused = false;
  try {
    await ap.goto(`${BASE}/admin?tab=sites`, { waitUntil: 'networkidle' });
    const sitesPane = ap.getByRole('tabpanel', { name: '站点', exact: true });
    await ap.getByLabel('搜索站点').fill('冒烟·暂停测试站');
    await ap.getByLabel('搜索站点').press('Enter');
    const siteRow = sitesPane.locator('.ant-table-row', { hasText: '冒烟·暂停测试站' });
    await siteRow.waitFor({ timeout: 10_000 });
    check('系统管理·站点：能按名称搜索', (await sitesPane.locator('.ant-table-row').count()) === 1);
    await siteRow.getByRole('button', { name: /暂\s*停/ }).click();
    await ap.locator('.ant-popconfirm').getByRole('button', { name: /暂\s*停/ }).click();
    await messageText(ap, '已暂停 冒烟·暂停测试站').waitFor({ timeout: 10_000 });
    await siteRow.getByText('已暂停', { exact: true }).waitFor({ timeout: 10_000 });
    paused = true;
    check('系统管理·站点：暂停后接口说这个站点 paused=true', (await api('GET', `/api/v1/sites/${tempSiteId}`)).json?.paused === true);
    await shotPage(ap, 'flow-admin-site-paused.png');

    // 站长这边：站点的每个页面顶部都要看得见。
    await ap.goto(`${BASE}/sites/${tempSiteId}`, { waitUntil: 'networkidle' });
    const banner = ap.getByRole('alert').filter({ hasText: '这个站点已被平台管理员暂停' });
    await banner.waitFor({ timeout: 15_000 });
    check('被暂停的站点：站点页顶部有横幅，文字和约定的一字不差', (await banner.innerText()).trim() === BANNER, (await banner.innerText()).trim());
    check('被暂停的站点：横幅是红色（错误级别）的', (await banner.evaluate((el) => el.className)).includes('ant-alert-error'));
    await shotPage(ap, 'flow-site-paused-banner.png', false);
    await ap.goto(`${BASE}/sites/${tempSiteId}/policy`, { waitUntil: 'networkidle' });
    await ap.getByText('分级阈值', { exact: true }).waitFor({ timeout: 10_000 });
    check('被暂停的站点：子页面（策略）顶部也有横幅', await ap.getByText('这个站点已被平台管理员暂停', { exact: false }).isVisible());

    await ap.goto(`${BASE}/admin?tab=sites`, { waitUntil: 'networkidle' });
    const pausedRow = sitesPane.locator('.ant-table-row', { hasText: '冒烟·暂停测试站' });
    await pausedRow.getByRole('button', { name: /恢\s*复/ }).click();
    await ap.locator('.ant-popconfirm').getByRole('button', { name: /恢\s*复/ }).click();
    await messageText(ap, '已恢复 冒烟·暂停测试站').waitFor({ timeout: 10_000 });
    paused = false;
    check('系统管理·站点：恢复后接口说 paused=false', (await api('GET', `/api/v1/sites/${tempSiteId}`)).json?.paused === false);
    await ap.goto(`${BASE}/sites/${tempSiteId}`, { waitUntil: 'networkidle' });
    await ap.getByRole('tab', { name: '接入指引' }).waitFor({ timeout: 15_000 });
    check('恢复之后：站点页不再显示横幅', (await ap.getByText('这个站点已被平台管理员暂停', { exact: false }).count()) === 0);
  } finally {
    // 中途出错也要把站点恢复并删掉，不给库里留一个被暂停的站点。
    if (paused) await api('POST', `/api/v1/admin/sites/${tempSiteId}/pause`, { paused: false });
    if (tempSiteId) await api('DELETE', `/api/v1/sites/${tempSiteId}`);
  }

  // ---------- 系统管理：平台设置 ----------
  await openSettings();
  const originalLimit = await ap.getByLabel('默认站点上限').inputValue();
  await ap.getByLabel('默认站点上限').fill('7');
  await setSwitch('开放注册', false);
  const saved = await saveSettings();
  check('系统管理·平台设置：能改默认站点上限、关掉开放注册并保存', saved.status === 200 && saved.body?.defaultSiteLimit === 7 && saved.body?.registrationOpen === false, JSON.stringify(saved.body));
  const guest = await newContext('账号流程·没登录');
  await guest.page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  check('登录页：关掉开放注册后不再显示「注册」入口，但仍有「忘记密码」', (await guest.page.getByRole('button', { name: /注册/ }).count()) === 0 && (await guest.page.getByRole('button', { name: '忘记密码？' }).isVisible()));
  await guest.page.goto(`${BASE}/register`, { waitUntil: 'networkidle' });
  await guest.page.getByText('现在没有开放注册', { exact: true }).waitFor({ timeout: 10_000 });
  check('注册页：关掉开放注册后直接说明，不放表单', (await guest.page.getByLabel('邮箱', { exact: true }).count()) === 0);
  await shotPage(guest.page, 'flow-register-closed.png', false);
  await guest.ctx.close();

  // 重新生成邀请码：旧的无用，这一步放在注册流程之后。
  const rotated = ap.waitForResponse((r) => r.url().includes('/api/v1/admin/settings') && r.request().method() === 'PUT', { timeout: 15_000 });
  await ap.getByRole('button', { name: /重新生成/ }).click();
  await ap.locator('.ant-popconfirm').getByRole('button', { name: /生\s*成/ }).click();
  const rotatedRes = await rotated;
  const newInvite = rotatedRes.ok() ? (await rotatedRes.json()).inviteCode : null;
  await messageText(ap, '已生成新的邀请码').waitFor({ timeout: 5_000 });
  check('系统管理·平台设置：重新生成邀请码后得到一个新的', typeof newInvite === 'string' && newInvite.length >= 6 && newInvite !== inviteCode, typeof newInvite === 'string' ? `${inviteCode} → ${newInvite}` : `PUT 回 ${rotatedRes.status()}`);
  await shotPage(ap, 'flow-admin-settings.png');

  // 把设置改回原样。
  await openSettings();
  await ap.getByLabel('默认站点上限').fill(originalLimit);
  await setSwitch('开放注册', original.registrationOpen);
  await setSwitch('注册需要邀请码', original.inviteRequired);
  const restored = await saveSettings();
  check('系统管理·平台设置：把设置改回原样', restored.status === 200 && restored.body?.registrationOpen === original.registrationOpen && restored.body?.inviteRequired === original.inviteRequired && restored.body?.defaultSiteLimit === original.defaultSiteLimit, JSON.stringify(restored.body));
  await admin.ctx.close();
}

async function main() {
  mkdirSync(PAGE_SHOTS, { recursive: true });
  const executablePath = BROWSERS.find((p) => existsSync(p));
  if (!executablePath) throw new Error('没有找到 Edge 或 Chrome，无法做界面冒烟测试');
  const browser = await chromium.launch({ executablePath, headless: true });
  const shot = (page, name, fullPage = true) => page.screenshot({ path: join(SHOTS, name), fullPage });
  /** 新页面和新卡片的截图进 console 子目录。 */
  const shotPage = (page, name, fullPage = true) => page.screenshot({ path: join(PAGE_SHOTS, name), fullPage });

  try {
    // ---------- 桌面宽度 ----------
    // 给剪贴板权限：「复制提示词」要真的写进剪贴板，再读回来和文本框比对。
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
    watch(page, '桌面');

    /** 用和页面同一个登录态直接调接口，用来核对界面上显示的东西和接口返回的是否一致。 */
    const apiGet = async (path) => {
      const res = await context.request.get(`${BASE}${path}`);
      return { status: res.status(), json: res.ok() ? await res.json() : null };
    };
    const apiSend = async (method, path, body) => {
      const res = await context.request.fetch(`${BASE}${path}`, { method, data: body, headers: body === undefined ? undefined : { 'content-type': 'application/json' } });
      let json = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      return { status: res.status(), json };
    };

    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    const loginVisible = await page.getByRole('button', LOGIN_BUTTON).isVisible();
    check('登录页能渲染', loginVisible);
    // 登录页会顺手问一句开没开放注册。旧控制面 404：两个入口都不显示，页面照常可用。
    const authSettings = await apiGet('/api/v1/auth/settings');
    if (authSettings.status === 200 && authSettings.json) {
      check(`登录页：注册入口${authSettings.json.registrationOpen ? '显示' : '不显示'}（registrationOpen=${authSettings.json.registrationOpen}）`, (await page.getByRole('button', { name: /注册/ }).count()) === (authSettings.json.registrationOpen ? 1 : 0));
      check('登录页：有「忘记密码」入口', await page.getByRole('button', { name: '忘记密码？' }).isVisible());
      // 控制台自己挂了人机验证组件时（settings 里有 selfCaptcha），登录页一进来就该渲染它，不是连错几次才出现。
      if (authSettings.json.selfCaptcha) {
        await page.locator('.ms-captcha').first().waitFor({ timeout: 15_000 }).catch(() => undefined);
        check('登录页：配置了人机验证时一进来就渲染组件', await page.locator('.ms-captcha-row').first().isVisible());
        await shot(page, '01b-login-captcha.png', false);
        // 冒烟测试解不出我们自己的题（要真人拖/点），所以冒烟环境不配 siteKey；配了的话下面登录会失败。
        console.log('  注意：这个控制面配置了 MESHIELD_SELF_CAPTCHA_SITEKEY，登录要过人机验证，冒烟里的登录步骤会失败。');
      } else {
        checkPending('登录页：配置了人机验证时一进来就渲染组件', '冒烟环境没有配 MESHIELD_SELF_CAPTCHA_SITEKEY');
      }
    } else {
      check(`登录页：设置接口不可用（${authSettings.status}）时不显示注册和忘记密码`, (await page.getByRole('button', { name: /注册|忘记密码/ }).count()) === 0);
    }
    await shot(page, '01-login.png', false);

    // 英文登录页：没有顶栏的页面右上角也要有语言开关，切过去表单立刻变英文。
    {
      const enCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const enPage = await enCtx.newPage();
      watch(enPage, '英文登录页');
      await enPage.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
      await enPage.evaluate(() => window.localStorage.setItem('mshield-locale', 'en'));
      await enPage.reload({ waitUntil: 'networkidle' });
      const signIn = await enPage.getByRole('button', { name: 'Sign in' }).isVisible().catch(() => false);
      check('登录页：记住的选择是英文时表单也是英文', signIn, `${BASE}/login`);
      check('登录页：右上角有语言下拉', await enPage.getByRole('combobox', { name: 'Language' }).isVisible().catch(() => false));
      await shotPage(enPage, 'login-en.png', false);
      await enCtx.close();
    }

    // /privacy 和 /help 是人机验证组件右下角那两个链接的落地页。点进来的访客没登录、也可能不是我们的用户，
    // 所以必须能匿名打开；被重定向到登录页就说明路由挂错了位置。
    for (const [path, heading] of [
      ['/privacy', '隐私说明'],
      ['/help', '帮助'],
    ]) {
      const doc = await context.newPage();
      watch(doc, `文档页 ${path}`);
      await doc.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
      const h1 = (await doc.locator('h1').first().innerText().catch(() => '')).trim();
      check(`文档页 ${path} 匿名可打开且标题是「${heading}」`, h1 === heading, h1 || '没有 h1');
      check(`文档页 ${path} 没有被跳到登录页`, !doc.url().includes('/login'), doc.url());
      await shotPage(doc, `doc-${path.slice(1)}.png`);
      await doc.close();
    }

    const t0 = Date.now();
    await login(page);
    await page.getByText('总请求', { exact: true }).first().waitFor({ timeout: 20_000 });
    const overviewMs = Date.now() - t0;
    check('总览：指标卡出现', true, `${overviewMs} 毫秒（含登录跳转）`);
    check('总览：攻击提示出现', await page.getByText('疑似攻击中').first().isVisible());
    check('总览：攻击横幅', await page.getByText(/个站点最近 5 分钟出现攻击迹象/).first().isVisible());
    check('总览：站点条有 3 个', (await page.locator('.mshield-page button', { hasText: /官网|商城 API|刚上线的活动页/ }).count()) === 3);
    // 等图表的数据回来、入场动画播完再下结论。
    const chartCard = page.locator('.ant-card', { hasText: '请求量' }).first();
    await chartCard.locator('.ant-spin').waitFor({ state: 'hidden', timeout: 20_000 });
    await page.waitForTimeout(1500);
    check('总览：请求量图已绘制', await chartCard.locator('canvas').first().isVisible());
    check('总览：图表有数据（不是「没有流量」）', (await page.getByText('这段时间没有流量').count()) === 0);
    await page.waitForLoadState('networkidle');
    await shot(page, '02-overview.png');

    // ---------- 多语言：语言下拉切到 English，导航和按钮立刻变英文；切回中文恢复 ----------
    // 默认语言是中文（冒烟里的中文断言都建立在它上面），所以这一步最后一定要切回来。
    const localeSelect = page.locator('.mshield-header-right .ant-select');
    const pickLocale = async (name) => {
      await localeSelect.click();
      const dropdown = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden)');
      await dropdown.locator('.ant-select-item-option', { hasText: name }).first().click();
      await page.waitForTimeout(200);
    };
    const menuTexts = async () => (await page.locator('.mshield-sider .ant-menu-item, .ant-layout-sider .ant-menu-item').allInnerTexts()).map((t) => t.trim());
    const zhMenu = await menuTexts();
    await pickLocale('English');
    const enMenu = await menuTexts();
    check('多语言：切到 English 后侧边栏导航变成英文', enMenu.join(',') === 'Overview,Sites,IP lookup', enMenu.join(' / '));
    check('多语言：切到 English 后页面标题变成英文', await page.getByRole('heading', { name: 'Overview', exact: true }).isVisible());
    check('多语言：切到 English 后顶栏副标题变成英文', (await page.locator('.mshield-header-sub').innerText()).includes('site shield'), await page.locator('.mshield-header-sub').innerText());
    check('多语言：切到 English 后指标卡标题变成英文', await page.getByText('Total requests', { exact: true }).first().isVisible());
    await page.getByRole('button', { name: 'Account menu' }).click();
    const enUserMenu = page.locator('.ant-dropdown:not(.ant-dropdown-hidden)');
    await enUserMenu.waitFor({ timeout: 5_000 });
    const enUserText = (await enUserMenu.innerText()).replace(/\s+/g, ' ');
    check('多语言：切到 English 后账号菜单也是英文', enUserText.includes('Account settings') && enUserText.includes('Sign out'), enUserText);
    await page.keyboard.press('Escape');
    await shot(page, '10-en-overview.png');
    // 切换后不刷新页面：地址没变、也没被登出（还在总览）。
    check('多语言：切换语言不刷新页面、不丢登录态', pathOf(page.url()) === '/', pathOf(page.url()));
    await pickLocale('简体中文');
    const backMenu = await menuTexts();
    check('多语言：切回中文后导航恢复中文', backMenu.join(',') === zhMenu.join(','), backMenu.join(' / '));
    check('多语言：语言选择记在 localStorage 里', (await page.evaluate(() => window.localStorage.getItem('mshield-locale'))) === 'zh-CN');

    // 策略页和安全事件页：切到英文后正文也跟着变，切回来恢复中文。
    // 这两页字段最多，专门各查几条：标签、说明、按钮、表头。
    const enSiteId = ((await apiGet('/api/v1/sites')).json ?? [])[0]?.id ?? '';
    await pickLocale('English');
    await page.goto(`${BASE}/sites/${enSiteId}/policy`, { waitUntil: 'networkidle' });
    await page.getByText('Risk thresholds', { exact: true }).waitFor({ timeout: 15_000 });
    check('多语言：策略页在 English 下是英文（分节标题）', (await page.getByText('Handling mode', { exact: true }).isVisible()) && (await page.getByText('Verification settings', { exact: true }).isVisible()));
    check('多语言：策略页在 English 下字段标签也是英文', await page.getByLabel('Rate limit after repeated failures').isVisible());
    check('多语言：策略页在 English 下分区卡片标题是英文', await page.getByText('Path rules', { exact: true }).first().isVisible());
    await shot(page, '11-en-policy.png');
    await page.goto(`${BASE}/sites/${enSiteId}/events`, { waitUntil: 'networkidle' });
    await page.getByText('Action', { exact: true }).first().waitFor({ timeout: 15_000 });
    check('多语言：安全事件页在 English 下表头是英文', (await page.getByText('Visitor', { exact: true }).first().isVisible()) && (await page.getByText('Reason', { exact: true }).first().isVisible()));
    check('多语言：安全事件页在 English 下筛选提示是英文', (await page.getByPlaceholder('Search IP, path, UA, ASN').count()) === 1);
    await shot(page, '12-en-events.png');
    await pickLocale('简体中文');
    await page.goto(`${BASE}/sites/${enSiteId}/policy`, { waitUntil: 'networkidle' });
    check('多语言：切回中文后策略页恢复中文', await page.getByText('分级阈值', { exact: true }).isVisible({ timeout: 15_000 }).catch(() => false));
    await page.goto(`${BASE}/sites/${enSiteId}/events`, { waitUntil: 'networkidle' });
    check('多语言：切回中文后安全事件页恢复中文', await page.getByPlaceholder('搜索 IP、路径、UA、ASN').isVisible({ timeout: 15_000 }).catch(() => false));
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });

    // 三次点击下钻：指标卡 → 选站点 → 点一条事件。
    let clicks = 0;
    await page.getByText('已拒绝', { exact: true }).first().click();
    clicks += 1;
    await page.locator('.ant-dropdown-menu-item', { hasText: '商城 API' }).click();
    clicks += 1;
    await page.waitForURL((url) => url.toString().includes('/events?') && url.toString().includes('actions=block'), { timeout: 10_000 });
    await page.locator('.ant-table-row').first().waitFor({ timeout: 15_000 });
    await page.locator('.ant-table-row').first().click();
    clicks += 1;
    await page.locator('.ant-drawer-open').getByText('处置与原因').waitFor({ timeout: 8_000 });
    check('下钻：指标卡到单条判定详情', clicks <= 3, `${clicks} 次点击`);
    check('事件抽屉：有判定过程', await page.locator('.ant-drawer-open').getByText('判定过程').isVisible());
    check('事件抽屉：显示原因码', await page.locator('.ant-drawer-open .ant-tag', { hasText: 'R_' }).first().isVisible());
    // 等抽屉滑入的动画播完再截图，否则截到的是半路的样子。
    await page.waitForTimeout(700);
    await shot(page, '03-events-drawer.png', false);
    await page.keyboard.press('Escape');
    await page.locator('.ant-drawer-open').waitFor({ state: 'hidden', timeout: 5_000 });

    const siteId = pathOf(page.url()).split('/')[2];
    const eventsRows = await page.locator('.ant-table-row').count();
    check('安全事件：列表有数据', eventsRows > 0, `${eventsRows} 行`);

    // 策略页：改阈值、保存、看到生效。
    await page.getByRole('tab', { name: '策略' }).click();
    await page.getByText('分级阈值', { exact: true }).waitFor({ timeout: 10_000 });
    for (const text of ['处置模式', '速率与预算', '令牌与工作量证明', '验证设置', '路径规则', '自定义规则', '名单', '版本历史']) {
      check(`策略页：有「${text}」`, await page.getByText(text, { exact: true }).first().isVisible());
    }
    const failBlockInput = page.getByLabel('连错后的限流时长');
    const failBlockReady = await failBlockInput.waitFor({ timeout: 5_000 }).then(() => true).catch(() => false);
    check('策略页：有「连错后的限流时长」', failBlockReady && (await failBlockInput.isVisible()), failBlockReady ? `当前 ${await failBlockInput.inputValue()} 分钟` : '没找到这个输入框');
    check('策略页：「连错后的限流时长」的说明', await page.getByText('0 表示只拒到当前这一分钟结束', { exact: false }).isVisible());
    await shot(page, '04-policy.png');
    const versionBefore = (await apiGet(`/api/v1/sites/${siteId}/policy`)).json?.activeVersion;
    // 上一轮可能已经把阈值存成 88，所以按当前值选一个不同的数，保证每轮都真的产生改动。限流时长同理（10 和 12 之间轮换）。
    const blockInput = page.locator('.ant-input-number-input').nth(3);
    const currentBlock = await blockInput.inputValue();
    const nextBlock = currentBlock === '88' ? '89' : '88';
    await blockInput.fill(nextBlock);
    await blockInput.blur();
    let nextFailBlock = null;
    if (failBlockReady) {
      nextFailBlock = (await failBlockInput.inputValue()) === '12' ? '10' : '12';
      await failBlockInput.fill(nextFailBlock);
      await failBlockInput.blur();
    }
    await page.getByText('有未保存的修改').first().waitFor({ timeout: 5_000 });
    check('策略页：改动后提示未保存', true);
    await page.getByRole('button', { name: '保存为新版本' }).click();
    await page.getByPlaceholder('例如：放宽拒绝阈值到 85').fill(`冒烟测试：拒绝阈值 ${currentBlock} → ${nextBlock}`);
    // 抓住保存策略的那个请求：请求体里放的应该是 documentBase64（策略文档的 base64），不能是明文的 document。
    // 线上出过事：平台边缘的防火墙看到请求体里有蜜罐路径（/.env 这些）就当成攻击拦掉，回一个空响应体的 403。
    const policyPut = page.waitForRequest((req) => req.method() === 'PUT' && /\/api\/v1\/sites\/[^/]+\/policy$/.test(req.url()), { timeout: 15_000 });
    await page.getByRole('button', { name: '保存并生效' }).click();
    await page.getByText('策略已保存并生效').waitFor({ timeout: 10_000 });
    check('策略页：保存并生效', true);
    const sent = (await policyPut).postDataJSON();
    const decoded = typeof sent?.documentBase64 === 'string' ? safeJson(Buffer.from(sent.documentBase64, 'base64').toString('utf8')) : null;
    check('策略页：保存时发的是 documentBase64，请求体里没有明文的 document，也没有蜜罐路径', typeof sent?.documentBase64 === 'string' && sent?.document === undefined && typeof sent?.note === 'string' && decoded !== null && !JSON.stringify(sent).includes('/.env'), sent ? `请求体的字段：${Object.keys(sent).join(',')}` : '没抓到保存策略的请求');
    check(
      '策略页：base64 按 UTF-8 解开就是刚才改的那份策略文档（蜜罐路径和中文都在里面）',
      decoded?.thresholds?.block === Number(nextBlock) && (nextFailBlock === null || decoded?.challenge?.failBlockMinutes === Number(nextFailBlock)) && Array.isArray(decoded?.waf?.honeypotPaths) && decoded.waf.honeypotPaths.includes('/.env') && /[\u4e00-\u9fff]/.test(decoded?.challenge?.appearance?.title ?? '') && Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64') === sent?.documentBase64,
      nextFailBlock === null ? '' : `拒绝阈值 ${decoded?.thresholds?.block}，限流时长 ${decoded?.challenge?.failBlockMinutes}，蜜罐路径 ${decoded?.waf?.honeypotPaths?.length} 条`,
    );
    await page.getByText(/当前生效 v\d+/).first().waitFor({ timeout: 5_000 });
    if (failBlockReady) {
      const saved = (await apiGet(`/api/v1/sites/${siteId}/policy`)).json;
      const shown = Number(await failBlockInput.inputValue());
      check('策略页：「连错后的限流时长」随保存写进了新版本', saved?.activeVersion === versionBefore + 1 && saved?.effective?.challenge?.failBlockMinutes === shown, `v${versionBefore} → v${saved?.activeVersion}，接口里是 ${saved?.effective?.challenge?.failBlockMinutes}，页面上是 ${shown}`);
    }

    // ---------- 策略页：自定义规则、路径规则的「每分钟每 IP 上限」 ----------
    // 这两个字段（rules、pathRules[].perIpPerMinute）后端在另一个任务里加。接口还没到位时按约定先写在这里，
    // 记成「跳过」而不是失败；到位之后下面这些检查会真的跑起来。
    // 先读一次接口判断后端支不支持，不拿一次注定失败的保存去试：那样页面上会弹出错误、控制台还会多一条 400。
    const policyNow = (await apiGet(`/api/v1/sites/${siteId}/policy`)).json;
    const backendHasRules = Array.isArray(policyNow?.effective?.rules);
    const backendNote = backendHasRules ? '' : '接口返回的策略里还没有 rules 字段，后端还没上线这个字段';
    const customCard = page.locator('.ant-card', { hasText: '自定义规则' }).first();
    const pathRuleCard = page.locator('.ant-card', { hasText: '路径规则' }).first();
    const smokeRule = '/smoke-rule';
    const smokePathRule = '/smoke-rate';
    const rulesBefore = await customCard.locator('.ant-table-row').count();
    await customCard.getByRole('button', { name: '添加规则' }).click();
    const ruleDrawer = page.locator('.ant-drawer-open');
    await ruleDrawer.waitFor({ timeout: 10_000 });
    const ruleSaveButton = ruleDrawer.getByRole('button', { name: '保存这条规则' });
    check(
      '自定义规则：一个条件都没填时「保存这条规则」是灰的，并说清原因',
      (await ruleSaveButton.isDisabled()) && (await ruleDrawer.getByText('至少要填一个条件', { exact: false }).isVisible()),
    );
    await ruleDrawer.getByLabel('路径条件').fill(smokeRule);
    check('自定义规则：填了路径之后就能保存了', await ruleSaveButton.isEnabled());
    await ruleSaveButton.click();
    await page.locator('.ant-drawer-open').waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => undefined);
    const newRuleRow = customCard.locator('.ant-table-row').nth(rulesBefore);
    await newRuleRow.waitFor({ timeout: 10_000 }).catch(() => undefined);
    check(
      '自定义规则：新规则出现在列表里，序号接着往后排，条件摘要里有刚填的路径',
      (await newRuleRow.count()) === 1 && (await newRuleRow.locator('td').first().innerText()).trim() === String(rulesBefore + 1) && (await newRuleRow.innerText()).includes(smokeRule),
      `${rulesBefore} → ${rulesBefore + 1} 条`,
    );

    const pathRulesBefore = await pathRuleCard.locator('.ant-table-row').count();
    await pathRuleCard.getByRole('button', { name: '添加规则' }).click();
    const newPathRow = pathRuleCard.locator('.ant-table-row').nth(pathRulesBefore);
    await newPathRow.getByLabel('路径').fill(smokePathRule);
    const limitInput = newPathRow.getByLabel('每分钟每 IP 上限');
    await limitInput.fill('123');
    await limitInput.blur();
    check('路径规则：能填「每分钟每 IP 上限」', (await limitInput.inputValue()) === '123', `当前 ${await limitInput.inputValue()}`);

    await page.getByText('有未保存的修改').first().waitFor({ timeout: 5_000 });
    if (!backendHasRules) {
      // 后端还没支持 rules / perIpPerMinute：这一轮只验证界面（卡片、抽屉校验、能填上限），保存相关的检查记成「跳过」。
      checkPending('自定义规则：保存后接口里的 rules 里能看到这一条', backendNote);
      checkPending('路径规则：每分钟每 IP 上限跟着进了新版本', backendNote);
      checkPending('自定义规则：删掉之后接口里也没有了', backendNote);
      await page.getByRole('button', { name: '放弃修改' }).click();
    } else {
      await page.getByRole('button', { name: '保存为新版本' }).click();
      await page.getByPlaceholder('例如：放宽拒绝阈值到 85').fill('冒烟测试：自定义规则 + 路径规则限速');
      const rulePutDone = page.waitForResponse((r) => r.request().method() === 'PUT' && /\/api\/v1\/sites\/[^/]+\/policy$/.test(r.url()), { timeout: 20_000 });
      await page.getByRole('button', { name: '保存并生效' }).click();
      const rulePutRes = await rulePutDone;
      const rulePutBody = await rulePutRes.json().catch(() => null);
      check('自定义规则：带规则保存为新版本成功', rulePutRes.ok(), rulePutRes.ok() ? '' : `PUT 回 ${rulePutRes.status()}：${JSON.stringify(rulePutBody ?? {}).slice(0, 240)}`);
      if (rulePutRes.ok()) {
        await page.getByText('策略已保存并生效').first().waitFor({ timeout: 15_000 });
        const afterSave = (await apiGet(`/api/v1/sites/${siteId}/policy`)).json;
        const savedRules = Array.isArray(afterSave?.effective?.rules) ? afterSave.effective.rules : [];
        check(
          '自定义规则：保存后接口里的 rules 里能看到这一条',
          savedRules.some((r) => r?.conditions?.path?.value === smokeRule && r?.action === 'block' && r?.enabled !== false),
          `rules ${savedRules.length} 条`,
        );
        const savedPathRule = (afterSave?.effective?.pathRules ?? []).find((r) => r?.match?.value === smokePathRule);
        check('路径规则：每分钟每 IP 上限跟着进了新版本', savedPathRule?.rate?.limit === 123, `接口里是 ${savedPathRule?.rate?.limit ?? '没有'}`);

        // 收拾干净：把这两条冒烟用的规则删掉再存一版，别让本地库每跑一次就多一条。
        // 上一轮如果中途崩了，可能留下同名的规则，所以按「还有就接着删」来收。
        for (let guard = 0; guard < 8; guard += 1) {
          const leftovers = customCard.locator('.ant-table-row', { hasText: smokeRule });
          if ((await leftovers.count()) === 0) break;
          await leftovers.first().getByRole('button', { name: '删除规则' }).click();
          const confirm = page.locator('.ant-popconfirm:not(.ant-popover-hidden)').last();
          await confirm.getByRole('button', { name: /^删\s*除$/ }).click();
          await confirm.waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => undefined);
          await page.waitForTimeout(200);
        }
        // 路径规则的路径写在输入框里，按行文本找不到，得读输入框的值。
        for (let guard = 0; guard < 10; guard += 1) {
          const rows = pathRuleCard.locator('.ant-table-row');
          const rowCount = await rows.count();
          let target = -1;
          for (let i = 0; i < rowCount; i += 1) {
            if ((await rows.nth(i).getByLabel('路径').inputValue().catch(() => '')) === smokePathRule) {
              target = i;
              break;
            }
          }
          if (target < 0) break;
          await rows.nth(target).getByRole('button', { name: '删除规则' }).click();
          const confirm = page.locator('.ant-popconfirm:not(.ant-popover-hidden)').last();
          await confirm.getByRole('button', { name: /^删\s*除$/ }).click();
          await confirm.waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => undefined);
          await page.waitForTimeout(200);
        }
        await page.getByRole('button', { name: '保存为新版本' }).click();
        await page.getByPlaceholder('例如：放宽拒绝阈值到 85').fill('冒烟测试：清掉刚才那两条测试规则');
        const cleanupPut = page.waitForResponse((r) => r.request().method() === 'PUT' && /\/api\/v1\/sites\/[^/]+\/policy$/.test(r.url()), { timeout: 20_000 });
        await page.getByRole('button', { name: '保存并生效' }).click();
        const cleanupRes = await cleanupPut;
        const cleaned = cleanupRes.ok() ? (await apiGet(`/api/v1/sites/${siteId}/policy`)).json : null;
        check(
          '自定义规则：删掉之后接口里也没有了（列表恢复原样）',
          cleanupRes.ok() && !(cleaned?.effective?.rules ?? []).some((r) => r?.conditions?.path?.value === smokeRule) && !(cleaned?.effective?.pathRules ?? []).some((r) => r?.match?.value === smokePathRule),
          cleanupRes.ok() ? '' : `PUT 回 ${cleanupRes.status()}`,
        );
      } else {
        // 保存没成功：关掉弹窗、放弃改动，后面的检查照常跑，不把整个冒烟卡在这里。
        await page.getByRole('button', { name: '再改改' }).click();
        await page.getByRole('button', { name: '放弃修改' }).click();
      }
    }

    // 整站代理已经从产品里去掉：站点页不该再有「源站」页签，也不该再有整站代理的入口。
    check('站点页：没有「源站」页签（整站代理已下线）', (await page.getByRole('tab', { name: '源站', exact: true }).count()) === 0);

    // 接入指引：先看顶部的「把提示词发给 AI」，再按 嵌入式防护盾 → 人机验证组件 → 亲自试一试 的顺序看两种接入方式。
    await page.getByRole('tab', { name: '接入指引' }).click();
    const promptBox = page.getByLabel('提示词');
    await promptBox.waitFor({ timeout: 10_000 });
    // 接入指引自己的三个页签。页面上方还有站点的页签（概览、接入指引…），所以按页签名和tabpanel 的名字找，不数层级。
    const setupTab = (name) => page.getByRole('tab', { name, exact: true });
    const setupPane = (name) => page.getByRole('tabpanel', { name, exact: true });
    const setupTabLabels = async () => (await page.getByRole('tab', { name: /^(嵌入式防护盾|人机验证组件|亲自试一试)$/ }).allTextContents()).map((t) => t.trim());
    check('接入指引：顶部有「把提示词发给 AI」卡片', await page.getByText('把提示词发给 AI', { exact: true }).isVisible());
    check('接入指引：提示词卡片说明「自己不会做？把这段提示词发给 AI」', await page.getByText('自己不会做？把这段提示词发给 AI，让它帮你接入。', { exact: true }).isVisible());
    check('接入指引：提示词卡片有「复制提示词」按钮', await page.getByRole('button', { name: '复制提示词' }).isVisible());
    const siteKey = ((await page.locator('.mshield-mono', { hasText: /^sk_[0-9a-f]{20}$/ }).first().textContent()) ?? '').trim();
    check('接入指引：有 siteKey', siteKey.startsWith('sk_'), siteKey);
    const tabLabels = await setupTabLabels();
    check('接入指引：页签顺序是 嵌入式防护盾 → 人机验证组件 → 亲自试一试', tabLabels.join(',') === '嵌入式防护盾,人机验证组件,亲自试一试', tabLabels.join(' → '));
    check('接入指引：默认打开「嵌入式防护盾」', (await setupTab('嵌入式防护盾').getAttribute('aria-selected')) === 'true');
    check('接入指引：默认页签里是防护盾的脚本片段', await setupPane('嵌入式防护盾').locator('.mshield-pre', { hasText: 'data-sitekey=' }).first().isVisible());
    const integration = (await apiGet('/api/v1/integration')).json;
    // 片段里的脚本地址必须是接口原样给的（现在是「稳定版」地址），页面不自己拼带版本号的 /v/ 地址。
    check('接入指引：页面上的片段用的就是接口给的脚本地址，没有自己拼 /shield/cdn/v/', Boolean(integration?.shieldScript) && (await setupPane('嵌入式防护盾').locator('.mshield-pre', { hasText: integration.shieldScript }).count()) > 0 && (await page.locator('.mshield-pre', { hasText: '/shield/cdn/v/' }).count()) === 0, integration?.shieldScript ?? '接口没有返回 integration');

    const firstPrompt = await promptBox.inputValue();
    check('接入指引：提示词里有 siteKey 和接口给的脚本地址（含版本号说明）', firstPrompt.includes(siteKey) && Boolean(integration?.shieldScript) && firstPrompt.includes(integration.shieldScript) && firstPrompt.includes(integration.build), integration?.shieldScript ?? '接口没有返回 integration');
    check('接入指引：提示词里没有密钥', !looksLikeItHasSecret(firstPrompt));
    await page.getByRole('button', { name: '复制提示词' }).click();
    const copied = await page.getByText('提示词已复制').waitFor({ timeout: 5_000 }).then(() => true).catch(() => false);
    // Windows 的剪贴板会把换行存成 \r\n，比对前先统一起来。
    const clipped = copied ? (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n') : '';
    check('接入指引：「复制提示词」复制的就是文本框里的内容', copied && clipped === firstPrompt, copied ? `${clipped.length} / ${firstPrompt.length} 个字符` : '没有出现「提示词已复制」');
    // 剪贴板接口不可用时应回退为全选文本框。在另一个页面里把接口弄坏来验证。
    const fallbackPage = await context.newPage();
    watch(fallbackPage, '桌面·复制回退');
    await fallbackPage.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new DOMException('NotAllowedError', 'NotAllowedError')) } });
    });
    await fallbackPage.goto(`${BASE}/sites/${siteId}/setup`, { waitUntil: 'networkidle' });
    await fallbackPage.getByLabel('提示词').waitFor({ timeout: 15_000 });
    await fallbackPage.getByRole('button', { name: '复制提示词' }).click();
    const fellBack = await fallbackPage.getByText('没能自动复制', { exact: false }).waitFor({ timeout: 5_000 }).then(() => true).catch(() => false);
    const selection = await fallbackPage.getByLabel('提示词').evaluate((el) => ({ focused: document.activeElement === el, start: el.selectionStart, end: el.selectionEnd, length: el.value.length }));
    check('接入指引：剪贴板接口不可用时回退为全选提示词', fellBack && selection.focused && selection.start === 0 && selection.end === selection.length, JSON.stringify(selection));
    await fallbackPage.close();
    await shotPage(page, 'setup-prompt.png');

    await setupTab('人机验证组件').click();
    await page.getByText('mshield-captcha-response', { exact: false }).first().waitFor({ timeout: 5_000 });
    check('接入指引：组件的接入片段', (await setupPane('人机验证组件').locator('.mshield-pre', { hasText: 'mshield-captcha' }).count()) >= 1);
    check('接入指引：有 siteverify 和离线校验两种写法', await setupPane('人机验证组件').getByRole('tab', { name: '离线校验（Node）' }).isVisible());
    await setupTab('亲自试一试').click();
    await page.locator('.ms-captcha').first().waitFor({ timeout: 15_000 });
    check('接入指引：真实组件在控制台里渲染出来', await page.locator('.ms-captcha-row').first().isVisible());
    await page.waitForTimeout(500);
    await shot(page, '05b-setup.png');

    // 挑战外观：改标题，预览跟着变，保存生效。
    await page.getByRole('tab', { name: '挑战外观' }).click();
    const titleInput = page.getByLabel('标题');
    await titleInput.waitFor({ timeout: 10_000 });
    // 上一轮可能已经把这个标题存进去了，按当前值选一个不同的，保证每轮都真的产生改动。
    const currentTitle = await titleInput.inputValue();
    const nextTitle = currentTitle === '请稍等，马上就好' ? '马上就好，请稍候' : '请稍等，马上就好';
    await titleInput.fill(nextTitle);
    check('挑战外观：预览跟着变', await page.locator('.ant-card', { hasText: '预览' }).getByText(nextTitle).isVisible());
    await page.getByRole('button', { name: '保存并生效' }).click();
    await page.getByText('外观已保存并生效').waitFor({ timeout: 10_000 });
    check('挑战外观：保存并生效', true);
    await page.waitForTimeout(400);
    await shot(page, '05c-challenge.png');

    // 实时页：两张排行卡片，点一行能跳到对应的页面。
    await page.getByRole('tab', { name: '实时' }).click();
    await page.getByText('最近 15 分钟的请求', { exact: true }).waitFor({ timeout: 10_000 });
    check('实时：有事件流卡片', await page.getByText('事件流', { exact: true }).isVisible());
    check('实时：有最近一分钟的指标卡', await page.getByText('最近一分钟', { exact: true }).isVisible());
    const ipCard = page.locator('.ant-card', { hasText: '请求来源 Top 10（IP）' });
    const pathCard = page.locator('.ant-card', { hasText: '访问路径 Top 10' });
    await ipCard.locator('.ant-spin').waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => undefined);
    await pathCard.locator('.ant-spin').waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => undefined);
    check('实时：有「请求来源 Top 10（IP）」卡片', await ipCard.isVisible());
    check('实时：有「访问路径 Top 10」卡片', await pathCard.isVisible());
    const ipRows = ipCard.locator('.mshield-top-row');
    const pathRows = pathCard.locator('.mshield-top-row');
    const ipCount = await ipRows.count();
    const pathCount = await pathRows.count();
    const emptyText = ((await ipCard.innerText()) + (await pathCard.innerText())).replace(/\s+/g, ' ');
    check('实时：来源排行至少一行有数据', ipCount > 0, `${ipCount} 行${ipCount === 0 ? `：${emptyText.slice(0, 80)}` : ''}`);
    check('实时：路径排行至少一行有数据', pathCount > 0, `${pathCount} 行`);
    if (ipCount > 0 && pathCount > 0) {
      const firstIp = ipRows.first();
      check('实时：排行每行有键、请求数、拒绝数/挑战数', /次/.test(await firstIp.innerText()) && /拒绝 [\d,]+ · 挑战 [\d,]+/.test(await firstIp.innerText()) && (await firstIp.locator('.mshield-topbar > span').count()) === 2, (await firstIp.innerText()).replace(/\s+/g, ' '));
      // 「只看被挑战或拒绝」开关：切换后重新取数，不再显示加载态。
      await ipCard.getByText('只看被挑战或拒绝', { exact: true }).click();
      await page.locator('.ant-segmented-item-selected', { hasText: '只看被挑战或拒绝' }).first().waitFor({ timeout: 5_000 });
      await ipCard.locator('.ant-spin').waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => undefined);
      check('实时：排行有「全部 / 只看被挑战或拒绝」开关', (await ipCard.innerText()).indexOf('加载失败') === -1);
      await ipCard.getByText('全部', { exact: true }).click();
      await ipCard.locator('.ant-spin').waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => undefined);
      // 点 IP：去 IP 查询页，地址栏带着这个 IP，落地自动查。
      const ipText = (await firstIp.locator('.mshield-mono').first().textContent())?.trim() ?? '';
      await firstIp.click();
      await page.waitForURL((url) => pathOf(url.toString()) === '/ips' && url.searchParams.get('ip') === ipText, { timeout: 10_000 });
      await page.getByLabel('IP 地址').waitFor({ timeout: 10_000 });
      check('实时：点 IP 跳到 IP 查询并带上这个 IP', (await page.getByLabel('IP 地址').inputValue()) === ipText, ipText);
      await page.getByText('信誉分', { exact: true }).waitFor({ timeout: 15_000 });
      check('实时：IP 查询页落地就自动查了', true);
      await shot(page, '05f-ip-from-realtime.png', false);
      // 点路径：去安全事件页，按路径筛选（事件页本来就支持从地址栏读 q）。
      await page.goto(`${BASE}/sites/${siteId}/realtime`, { waitUntil: 'networkidle' });
      const firstPath = pathCard.locator('.mshield-top-row').first();
      await firstPath.waitFor({ timeout: 15_000 });
      const pathText = (await firstPath.locator('.mshield-mono').first().textContent())?.trim() ?? '';
      await firstPath.click();
      await page.waitForURL((url) => pathOf(url.toString()) === `/sites/${siteId}/events` && url.searchParams.get('q') === pathText && url.searchParams.get('range') === '15m', { timeout: 10_000 });
      // 等表格真的加载完（没有转圈了，并且画出了行或者「空」的占位）再数行数：加载中也画着「空」的占位。
      await page.getByLabel('搜索').waitFor({ timeout: 15_000 });
      await page
        .waitForFunction(() => {
          const table = document.querySelector('.ant-table-wrapper');
          return Boolean(table && !table.querySelector('.ant-spin-spinning') && (table.querySelector('.ant-table-row') || table.querySelector('.ant-empty')));
        }, null, { timeout: 15_000 })
        .catch(() => undefined);
      const pathEventRows = await page.locator('.ant-table-row').count();
      check('实时：点路径跳到安全事件并按路径筛选，列表里有这个路径的事件', (await page.getByLabel('搜索').inputValue().catch(() => '')) === pathText && pathEventRows > 0, `${pathText}，${pathEventRows} 条`);
    }
    await page.goto(`${BASE}/sites/${siteId}/realtime`, { waitUntil: 'networkidle' });
    await ipCard.locator('.ant-spin').waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => undefined);
    await page.waitForTimeout(1200);
    await shot(page, '05d-realtime.png');

    // 设置页。
    await page.getByRole('tab', { name: '设置' }).click();
    await page.getByText('路径短名', { exact: true }).waitFor({ timeout: 10_000 });
    check('设置：能改路径短名', await page.getByLabel('路径短名').isVisible());
    check('设置：有导出按钮', await page.getByRole('button', { name: '导出最近 24 小时的事件' }).isVisible());

    // 告警接收邮箱：填一个、保存、再清空。后端还没支持 alertEmail 时记成「跳过」。
    const alertCard = page.locator('.ant-card', { hasText: '告警接收邮箱' }).first();
    check('设置：有「告警接收邮箱」卡片', await alertCard.isVisible());
    const alertCardText = (await alertCard.innerText()).replace(/\s+/g, ' ');
    check('设置：写明了「30 分钟内最多一封」和发送条件', alertCardText.includes('30 分钟内最多一封') && alertCardText.includes('占比过半') && alertCardText.includes('最近 5 分钟'));
    // 后端支不支持这个字段，看接口返回的站点里有没有它：后端没声明的话，响应 schema 会把它剥掉。
    const siteProbe = (await apiGet(`/api/v1/sites/${siteId}`)).json;
    const backendHasAlertEmail = Boolean(siteProbe) && Object.prototype.hasOwnProperty.call(siteProbe, 'alertEmail');
    const alertInput = page.getByLabel('告警接收邮箱');
    const alertBefore = await alertInput.inputValue();
    if (!backendHasAlertEmail) {
      checkPending('设置：告警邮箱保存后接口里读得到', '接口返回的站点里还没有 alertEmail 字段，后端还没上线');
      checkPending('设置：留空保存能清掉告警邮箱', '接口返回的站点里还没有 alertEmail 字段，后端还没上线');
      await alertInput.fill(alertBefore);
    } else {
      const alertValue = alertBefore === 'smoke-alert@example.com' ? 'smoke-alert-b@example.com' : 'smoke-alert@example.com';
      await alertInput.fill(alertValue);
      // 用 CSS 定位「主按钮」而不是按可访问名找：这张卡里的两个按钮都带中文单字间隔（「保 存」「清 空」），
      // 按名字匹配在这台机器的无头 Edge 上偶发匹配不到（报 waiting for locator），但元素一直都在。
      const alertSaveButton = () => alertCard.locator('button.ant-btn-primary').first();
      const alertSaveDone = page.waitForResponse((r) => r.request().method() === 'PATCH' && /\/api\/v1\/sites\/[^/]+$/.test(r.url()), { timeout: 15_000 });
      await alertSaveButton().click();
      const alertSaveRes = await alertSaveDone;
      const alertSaveBody = await alertSaveRes.json().catch(() => null);
      await messageText(page, '告警邮箱已保存').waitFor({ timeout: 10_000 }).catch(() => undefined);
      // 等站点缓存刷新回来（卡片下面那句「当前：…」用的是服务端存下的值），再清空，否则会被当成「没有改动」。
      const cardShowsSaved = await alertCard
        .getByText(`当前：${alertValue}`, { exact: false })
        .first()
        .waitFor({ timeout: 10_000 })
        .then(() => true)
        .catch(() => false);
      const siteNow = (await apiGet(`/api/v1/sites/${siteId}`)).json;
      check('设置：告警邮箱保存后接口里读得到', alertSaveRes.ok() && (siteNow?.alertEmail ?? '') === alertValue, alertSaveRes.ok() ? `接口里是 ${siteNow?.alertEmail ?? '（空）'}` : `PATCH 回 ${alertSaveRes.status()}：${JSON.stringify(alertSaveBody ?? {}).slice(0, 240)}`);
      check('设置：保存后卡片上的「当前：」跟着变（不是还显示旧值）', cardShowsSaved, cardShowsSaved ? '' : '卡片没有刷新到新值');
      // 留空保存要能清掉。先等上一条提示消失：它挂在页面顶部，刚出现的那几秒里点下面的按钮偶尔会被它挡住（实测偶发，点不到就没有请求）。
      await page.locator('.ant-message-notice').first().waitFor({ state: 'detached', timeout: 8_000 }).catch(() => undefined);
      await alertInput.fill('');
      await alertCard.scrollIntoViewIfNeeded().catch(() => undefined);
      // 这里曾经两次稳定失败，报的却是「等待 PATCH 超时」——真正失败的是点击（被提示条之类的东西挡住），
      // 而没被 await 的 waitForResponse 先拒绝、把真正的原因盖住了。所以点击失败要单独接住并写进结果里。
      const waitClearPatch = () => page.waitForResponse((r) => r.request().method() === 'PATCH' && /\/api\/v1\/sites\/[^/]+$/.test(r.url()), { timeout: 8_000 });
      let clearRes = null;
      let clickError = '';
      for (let attempt = 0; attempt < 2 && !clearRes; attempt++) {
        const waiting = waitClearPatch().catch(() => null);
        try {
          await alertSaveButton().click({ timeout: 10_000 });
        } catch (e) {
          clickError = e.message.split('\n').slice(0, 3).join(' ');
        }
        clearRes = await waiting;
      }
      check(
        '设置：留空保存能清掉告警邮箱',
        Boolean(clearRes?.ok()) && ((await apiGet(`/api/v1/sites/${siteId}`)).json?.alertEmail ?? '') === '',
        clearRes ? `PATCH ${clearRes.status()}` : `点了保存但没有发出 PATCH${clickError ? `；点击失败：${clickError}` : ''}`,
      );
    }
    await shotPage(page, 'settings-alert-email.png');

    // 每个站点页面都「直接打开」一次（深链接）。首次挂载时数据的加载顺序和页内切换不一样，
    // 「钩子写在了提前返回之后」一类的问题（React #310：Rendered more/fewer hooks）在这条路径上最容易露出来。
    // 任何页面脚本错误都会记进总数，整个冒烟因此失败。
    const directPages = [
      ['', '总览', () => page.locator('.mshield-page').first()],
      ['setup', '接入指引', () => page.getByLabel('提示词')],
      ['events', '安全事件', () => page.locator('.ant-table-row').first()],
      ['policy', '策略', () => page.getByText('分级阈值', { exact: true })],
      ['challenge', '挑战外观', () => page.getByLabel('标题')],
      ['realtime', '实时', () => page.getByText('最近 15 分钟的请求', { exact: true })],
      ['settings', '设置', () => page.getByText('路径短名', { exact: true })],
    ];
    for (const [path, label, locator] of directPages) {
      const errorsBefore = pageErrors.length + consoleErrors.length;
      const url = `${BASE}/sites/${siteId}${path ? `/${path}` : ''}`;
      await page.goto(url, { waitUntil: 'networkidle' });
      const rendered = await locator().waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
      check(`直接打开「${label}」：页面渲染出来`, rendered, url);
      check(`直接打开「${label}」：没有脚本错误`, pageErrors.length + consoleErrors.length === errorsBefore);
    }

    // IP 查询：拿事件里出现过的 IP 来查。表格里等宽字体的单元格有好几个（时间、路径、IP），按 IPv4 的样子挑。
    await page.goto(`${BASE}/sites/${siteId}/events`, { waitUntil: 'networkidle' });
    await page.locator('.ant-table-row').first().waitFor({ timeout: 15_000 });
    const monoTexts = await page.locator('.ant-table-row .mshield-mono').allTextContents();
    const anIp = monoTexts.map((t) => t.trim()).find((t) => /^\d{1,3}(\.\d{1,3}){3}$/.test(t)) ?? '';
    await page.goto(`${BASE}/ips`, { waitUntil: 'networkidle' });
    check('IP 查询：菜单和页面可达', await page.getByRole('heading', { name: 'IP 查询' }).isVisible());
    if (anIp) {
      await page.getByLabel('IP 地址').fill(anIp);
      await page.getByRole('button', { name: /查\s*询/ }).click();
      await page.getByText('信誉分', { exact: true }).waitFor({ timeout: 10_000 });
      check('IP 查询：查到信誉', true, anIp);
      await shot(page, '05e-ip.png', false);
    } else {
      check('IP 查询：查到信誉', false, `事件里没找到 IP（${anIp}）`);
    }

    // 没开发的页面如实说明。
    await page.goto(`${BASE}/sites/${siteId}/alerts`, { waitUntil: 'networkidle' });
    check('未开发页面：显示开发中说明', await page.getByText('还在开发', { exact: false }).first().isVisible());

    // 站点列表与向导。
    await page.goto(`${BASE}/sites`, { waitUntil: 'networkidle' });
    await page.locator('.ant-table-row').first().waitFor({ timeout: 10_000 });
    const siteRows = await page.locator('.ant-table-row').count();
    check('站点列表：有 3 个以上站点', siteRows >= 3, `${siteRows} 行`);
    await shot(page, '06-sites.png');
    // 向导：每次都真的走一遍创建。先清掉上一轮可能残留的同名站点，创建成功后再删掉，不给本地库留垃圾。
    const leftover = (await apiGet('/api/v1/sites')).json?.find((s) => s.name === '冒烟测试站');
    if (leftover) check('向导：清理上一轮留下的站点', (await context.request.delete(`${BASE}/api/v1/sites/${leftover.id}`)).status() === 204);

    await page.getByRole('button', { name: '新建站点' }).click();
    await page.getByText('站点名称', { exact: true }).waitFor({ timeout: 10_000 });
    const wizardSteps = (await page.locator('.ant-steps-item-title').allTextContents()).map((t) => t.trim());
    check('向导：只有三步 基本信息 → 初始策略 → 完成（没有源站那一步）', wizardSteps.join(',') === '基本信息,初始策略,完成', wizardSteps.join(' → '));
    await page.getByLabel('站点名称').fill('冒烟测试站');
    await page.locator('textarea').first().fill('smoke.example.com');
    await page.getByRole('button', NEXT_BUTTON).click();
    await page.getByText('初始处置模式', { exact: true }).waitFor({ timeout: 5_000 });
    check('向导：第二步直接就是初始策略，页面上没有源站地址', (await page.getByText('初始处置模式', { exact: true }).isVisible()) && (await page.getByLabel('源站地址').count()) === 0);
    await shot(page, '07-new-site.png', false);
    await page.getByRole('button', { name: '创建站点' }).click();
    await page.getByText('站点已创建', { exact: false }).first().waitFor({ timeout: 15_000 });
    const doneSteps = (await page.locator('.ant-result ol li strong').allTextContents()).map((t) => t.trim());
    check('向导：完成页按「嵌入式防护盾 → 人机验证组件」的顺序讲', doneSteps.join(',') === '嵌入式防护盾,人机验证组件', doneSteps.join(' → ') || '没找到这两步');
    check('向导：完成页指向接入指引和「把提示词发给 AI」', await page.getByText('两种方式的地址和代码都在「接入指引」页', { exact: false }).isVisible());
    check('向导：建站成功并显示接入说明', true);
    check('向导：站点密钥只显示这一次', await page.getByText('站点密钥：只显示这一次', { exact: true }).isVisible());
    check('向导：有「去接入指引」按钮', await page.getByRole('button', { name: '去接入指引' }).isVisible());
    const created = (await apiGet('/api/v1/sites')).json?.find((s) => s.name === '冒烟测试站');
    check('向导：新建的站点出现在列表接口里', Boolean(created));

    if (created) {
      // 这个站点马上会被删掉，所以在它身上轮换一次密钥，拿到一把真实的密钥，用来验证提示词里确实没有它。
      const rotated = await apiSend('POST', `/api/v1/sites/${created.id}/keys/rotate`);
      const realSecret = rotated.json?.secret ?? '';
      check('向导：为了核对提示词，拿到了这个站点的一把真实密钥', realSecret.length > 0, realSecret ? `${realSecret.length} 个字符` : `轮换接口返回 ${rotated.status}`);

      await page.getByRole('button', { name: '去接入指引' }).click();
      await page.getByLabel('提示词').waitFor({ timeout: 15_000 });
      check('向导：「去接入指引」落到了这个站点的接入指引页', pathOf(page.url()) === `/sites/${created.id}/setup`, pathOf(page.url()));
      // 每个站点有自己的 siteKey，提示词里带的必须是这个站点的，不能拿上面那个站点的来对。
      const ownSiteKey = ((await page.locator('.mshield-mono', { hasText: /^sk_[0-9a-f]{20}$/ }).first().textContent()) ?? '').trim();
      check('向导：新站点的接入指引显示的是它自己的 siteKey', ownSiteKey === created.siteKey, ownSiteKey);
      const labels2 = await setupTabLabels();
      check('接入指引：没配源站的站点，页签同样是 嵌入式 → 组件 → 亲自试一试', labels2.join(',') === '嵌入式防护盾,人机验证组件,亲自试一试', labels2.join(' → '));
      await setupTab('亲自试一试').click();
      await page.locator('.ms-captcha').first().waitFor({ timeout: 15_000 });
      check('接入指引：新站点的「亲自试一试」里也渲染出了真组件', await page.locator('.ms-captcha-row').first().isVisible());
      await shot(page, '07b-setup-no-origin.png');

      // 四个场景挨个看：能切换，每个都带 siteKey 和脚本地址，都没有密钥。
      const prompts = await collectPrompts(page);
      check('接入指引：四个场景都能切换', prompts.length === PROMPT_SCENARIOS.length && prompts.every((p, i) => p.label === PROMPT_SCENARIOS[i] && p.text.length > 200), prompts.map((p) => `${p.label}（${p.text.length} 字）`).join('；'));
      for (const p of prompts) {
        // 人机验证组件那个场景里放的是组件脚本，其余场景都带嵌入式防护盾的脚本。地址一律是接口原样给的，不自己拼。
        const script = p.label === PROMPT_SCENARIOS[2] ? integration.captchaScript : integration.shieldScript;
        check(`提示词「${p.label}」：有 siteKey 和接口给的脚本地址`, p.text.includes(ownSiteKey) && p.text.includes(script) && !p.text.includes(siteKey) && !p.text.includes('/shield/cdn/v/'), ownSiteKey);
      }
      check('提示词（四个场景）：都不含任何长得像密钥的东西', prompts.every((p) => !looksLikeItHasSecret(p.text)));
      if (realSecret) check('提示词（四个场景）：都不含这个站点真实的密钥', prompts.every((p) => !p.text.includes(realSecret)), '轮换得到的那把');
      check('提示词：场景一的标题是「嵌入式防护盾 · 普通网页」', prompts[0].text.includes('【场景：嵌入式防护盾 · 普通网页】'));
      check('提示词：场景二里有后端认 Cookie 的中间件', prompts[1].text.includes('clearance') && prompts[1].text.includes("require('jsonwebtoken')") && prompts[1].text.includes('challenge_required'));
      check('提示词：场景三里有组件和后端校验', prompts[2].text.includes('mshield-captcha-response') && prompts[2].text.includes(integration.captchaScript) && prompts[2].text.includes('/shield/api/v1/captcha/siteverify'));
      check('提示词：场景四让 AI 先判断该用哪种，并且只讲两种接法（整站代理已下线）', prompts[3].text.includes('两种接法') && prompts[3].text.includes('请先问我这几句') && !prompts[3].text.includes('整站代理'));
      for (const p of prompts) {
        check(`提示词「${p.label}」：交代了这是人机验证、地址和 siteKey 不能改、要放在需要保护的页面上、做完要真的验证`, /人机验证/.test(p.text) && /一个字符都不能改/.test(p.text) && /放在需要保护的页面上/.test(p.text) && /做完之后请真的验证/.test(p.text));
        check(`提示词「${p.label}」：说了 siteKey 是公开的、密钥只能在服务端用`, /siteKey（下面以 sk_ 开头的那一串）是公开的/.test(p.text) && /它只能在网站后端（服务端）使用/.test(p.text) && /请不要向我要/.test(p.text));
      }
      await shotPage(page, 'setup-prompt-generic.png');

      // 用设置页的删除功能删掉它，不给本地库留垃圾：删除按钮要输入站点名才能点。
      await page.goto(`${BASE}/sites/${created.id}/settings`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: '删除这个站点' }).click();
      const confirmBox = page.locator('.ant-popconfirm, .ant-popover').last();
      await confirmBox.waitFor({ timeout: 5_000 });
      const confirmDelete = confirmBox.getByRole('button', { name: /删\s*除/ });
      check('设置：不输入站点名时删除按钮不可点', await confirmDelete.isDisabled());
      await confirmBox.locator('input').fill('冒烟测试站');
      await confirmDelete.click();
      await page.waitForURL((url) => pathOf(url.toString()) === '/sites', { timeout: 10_000 });
      check('设置：输入站点名后能删除，并回到站点列表', true);
      check('删除后接口返回 404', (await apiGet(`/api/v1/sites/${created.id}`)).status === 404);
    }
    await context.close();

    if (ACCOUNT) {
      // 账号体系：登录态用一个上下文，注册和找回密码要在没登录的上下文里看。
      const logged = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const accountPage = await logged.newPage();
      watch(accountPage, '账号页');
      await login(accountPage);
      const apiGetLogged = async (path) => {
        const res = await logged.request.get(`${BASE}${path}`);
        return { status: res.status(), json: res.ok() ? await res.json() : null };
      };
      const loggedOut = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await accountChecks({ page: accountPage, loggedOut, check, apiGet: apiGetLogged, shotPage });
      await logged.close();
      await loggedOut.close();
      // 完整流程：注册、登录退出、找回密码、账号设置、系统管理、被暂停站点的横幅。自己开自己的浏览器上下文。
      await accountFlowChecks({ browser, check, shotPage, mailUrl: MAIL_URL || null });
    } else {
      console.log('跳过：账号体系相关页面的检查（要跑的话设 SMOKE_ACCOUNT=1）');
    }

    // ---------- 手机宽度 ----------
    const mobile = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const m = await mobile.newPage();
    watch(m, '手机');
    await login(m);
    await m.getByText('总请求', { exact: true }).first().waitFor({ timeout: 20_000 });
    await m.waitForLoadState('networkidle');
    check('手机：总览的指标卡可见', await m.getByText('总请求', { exact: true }).first().isVisible());
    // 顶栏：手机上菜单默认收起；右侧一组不能被挤成竖排（量高度，不靠肉眼）。
    check('手机：菜单按钮可见', await m.getByRole('button', { name: '展开菜单' }).isVisible());
    check('手机：顶栏副标题已隐藏', await m.locator('.mshield-header-sub').isHidden());
    const headerRight = await m.locator('.mshield-header-right').boundingBox();
    check('手机：顶栏右侧没有竖排', Boolean(headerRight) && headerRight.height <= 48, headerRight ? `高 ${Math.round(headerRight.height)} 像素` : '没找到');
    await m.waitForTimeout(1500);
    await shot(m, '08-mobile-overview.png');
    await m.goto(`${BASE}/sites/${siteId}/events`, { waitUntil: 'networkidle' });
    await m.locator('.ant-table-row').first().waitFor({ timeout: 15_000 });
    check('手机：安全事件可滚动查看', await m.locator('.ant-table-content, .ant-table-body').first().isVisible());
    await m.getByRole('button', { name: '展开菜单' }).click();
    await m.locator('.ant-menu-item', { hasText: '策略' }).waitFor({ timeout: 5_000 });
    check('手机：展开菜单后有站点页面列表', await m.locator('.ant-menu-item', { hasText: '安全事件' }).isVisible());
    await shot(m, '09-mobile-menu.png', false);
    await mobile.close();
  } finally {
    await browser.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n界面检查：${results.length - failed.length}/${results.length} 通过`);
  if (pending.length > 0) {
    console.log(`等后端配套、先跳过的检查：${pending.length}`);
    for (const p of pending) console.log(`  skip ${p.name}${p.detail ? ` — ${p.detail}` : ''}`);
  }
  console.log(`页面脚本错误：${pageErrors.length}，控制台 error：${consoleErrors.length}${expectedFailures.length > 0 ? `，预期之内的接口失败：${expectedFailures.length}` : ''}`);
  for (const e of [...pageErrors, ...consoleErrors].slice(0, 20)) console.log(`  ${e}`);
  for (const e of [...new Set(expectedFailures)].slice(0, 8)) console.log(`  预期内 ${e}`);
  console.log(`截图目录：${SHOTS}（新页面的在 ${PAGE_SHOTS}）`);
  if (failed.length > 0 || pageErrors.length > 0 || consoleErrors.length > 0) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('冒烟测试没有跑完：', err);
    for (const e of [...pageErrors, ...consoleErrors].slice(0, 20)) console.log(`  ${e}`);
    console.log(`截图目录：${SHOTS}（新页面的在 ${PAGE_SHOTS}）`);
    process.exit(1);
  });
}
