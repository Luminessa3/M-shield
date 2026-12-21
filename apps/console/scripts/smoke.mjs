/**
 * 控制台的冒烟测试：用本机的 Edge 或 Chrome（无头）真正打开页面，登录，逐页走一遍。
 * 检查的是 DOM 和控制台错误，不是截图。截图只存下来供人复核。
 *
 * 前置：控制面已启动（默认 127.0.0.1:8787），控制台已构建并用 `vite preview` 起在 4173，
 * 且已经用 seed 脚本灌过数。见仓库 README 的「本地开发」。
 *
 *   pnpm smoke
 * 环境变量：SMOKE_BASE_URL、SEED_EMAIL、SEED_PASSWORD、SMOKE_SHOTS_DIR
 */

import { existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const BASE = (process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:4173').replace(/\/$/, '');
const EMAIL = process.env.SEED_EMAIL ?? 'dev@mshield.local';
const PASSWORD = process.env.SEED_PASSWORD ?? 'mshield-dev-password';
const SHOTS = process.env.SMOKE_SHOTS_DIR ?? join(tmpdir(), 'opencode', 'mshield-shots');

const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
];

const results = [];
const pageErrors = [];
const consoleErrors = [];

function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function watch(page, label) {
  page.on('pageerror', (err) => pageErrors.push(`${label}: ${String(err)}`));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    // 未登录时查询会话会得到 401，浏览器把它记成一条资源加载错误。这是预期行为，不算问题。
    if (/Failed to load resource.*401/.test(msg.text())) return;
    consoleErrors.push(`${label}: ${msg.text()}`);
  });
}

const pathOf = (url) => new URL(url).pathname;

/** antd 会在恰好两个汉字的按钮中间插一个空格（「登 录」），所以按正则匹配。 */
const LOGIN_BUTTON = { name: /登\s*录/ };
const NEXT_BUTTON = { name: /下\s*一\s*步/ };

async function login(page) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('邮箱').fill(EMAIL);
  await page.getByLabel('密码').fill(PASSWORD);
  await page.getByRole('button', LOGIN_BUTTON).click();
  await page.waitForURL((url) => pathOf(url.toString()) === '/', { timeout: 20_000 });
}

async function main() {
  mkdirSync(SHOTS, { recursive: true });
  const executablePath = BROWSERS.find((p) => existsSync(p));
  if (!executablePath) throw new Error('没有找到 Edge 或 Chrome，无法做界面冒烟测试');
  const browser = await chromium.launch({ executablePath, headless: true });
  const shot = (page, name, fullPage = true) => page.screenshot({ path: join(SHOTS, name), fullPage });

  try {
    // ---------- 桌面宽度 ----------
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    watch(page, '桌面');

    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
    const loginVisible = await page.getByRole('button', LOGIN_BUTTON).isVisible();
    check('登录页能渲染', loginVisible);
    await shot(page, '01-login.png', false);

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
    for (const text of ['处置模式', '速率与预算', '令牌与工作量证明', '验证设置', '路径规则', '名单', '版本历史']) {
      check(`策略页：有「${text}」`, await page.getByText(text, { exact: true }).first().isVisible());
    }
    await shot(page, '04-policy.png');
    // 上一轮可能已经把阈值存成 88，所以按当前值选一个不同的数，保证每轮都真的产生改动。
    const blockInput = page.locator('.ant-input-number-input').nth(3);
    const currentBlock = await blockInput.inputValue();
    const nextBlock = currentBlock === '88' ? '89' : '88';
    await blockInput.fill(nextBlock);
    await blockInput.blur();
    await page.getByText('有未保存的修改').first().waitFor({ timeout: 5_000 });
    check('策略页：改动后提示未保存', true);
    await page.getByRole('button', { name: '保存为新版本' }).click();
    await page.getByPlaceholder('例如：放宽拒绝阈值到 85').fill(`冒烟测试：拒绝阈值 ${currentBlock} → ${nextBlock}`);
    await page.getByRole('button', { name: '保存并生效' }).click();
    await page.getByText('策略已保存并生效').waitFor({ timeout: 10_000 });
    check('策略页：保存并生效', true);
    await page.getByText(/当前生效 v\d+/).first().waitFor({ timeout: 5_000 });

    // 源站页。
    await page.getByRole('tab', { name: '源站' }).click();
    await page.getByText('源站地址', { exact: true }).waitFor({ timeout: 10_000 });
    const hasOrigin = await page.getByText('当前密钥编号').isVisible().catch(() => false);
    check('源站页：已配置的站点显示密钥编号', hasOrigin);
    if (hasOrigin) {
      await page.getByRole('button', { name: '开始检测' }).click();
      await page.getByText('检测时间', { exact: true }).waitFor({ timeout: 30_000 });
      check('源站页：连通性检测出了结果', true);
    }
    await shot(page, '05-origin.png');

    // 接入指引：三种接入方式的地址和代码。
    await page.getByRole('tab', { name: '接入指引' }).click();
    await page.getByText('访问地址', { exact: true }).waitFor({ timeout: 10_000 });
    check('接入指引：有 siteKey', (await page.locator('.mshield-mono', { hasText: /^sk_[0-9a-f]{20}$/ }).count()) > 0);
    check('接入指引：有访问地址', await page.getByText(/\/s\/[a-z0-9-]+\/$/).first().isVisible());
    check('接入指引：整站代理的代码片段', (await page.locator('.mshield-pre').count()) >= 2);
    await page.getByRole('tab', { name: '人机验证组件' }).click();
    await page.getByText('mshield-captcha-response', { exact: false }).first().waitFor({ timeout: 5_000 });
    check('接入指引：组件的接入片段', (await page.locator('.mshield-pre', { hasText: 'mshield-captcha' }).count()) >= 1);
    check('接入指引：有 siteverify 和离线校验两种写法', await page.getByRole('tab', { name: '离线校验（Node）' }).isVisible());
    await page.getByRole('tab', { name: '亲自试一试' }).click();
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

    // 实时页。
    await page.getByRole('tab', { name: '实时' }).click();
    await page.getByText('最近 15 分钟的请求', { exact: true }).waitFor({ timeout: 10_000 });
    check('实时：有事件流卡片', await page.getByText('事件流', { exact: true }).isVisible());
    check('实时：有最近一分钟的指标卡', await page.getByText('最近一分钟', { exact: true }).isVisible());
    await page.waitForTimeout(1200);
    await shot(page, '05d-realtime.png');

    // 设置页。
    await page.getByRole('tab', { name: '设置' }).click();
    await page.getByText('路径短名', { exact: true }).waitFor({ timeout: 10_000 });
    check('设置：能改路径短名', await page.getByLabel('路径短名').isVisible());
    check('设置：有导出按钮', await page.getByRole('button', { name: '导出最近 24 小时的事件' }).isVisible());

    // 每个站点页面都「直接打开」一次（深链接）。首次挂载时数据的加载顺序和页内切换不一样，
    // 「钩子写在了提前返回之后」一类的问题（React #310：Rendered more/fewer hooks）在这条路径上最容易露出来。
    // 任何页面脚本错误都会记进总数，整个冒烟因此失败。
    const directPages = [
      ['', '总览', () => page.locator('.mshield-page').first()],
      ['setup', '接入指引', () => page.getByText('访问地址', { exact: true })],
      ['events', '安全事件', () => page.locator('.ant-table-row').first()],
      ['policy', '策略', () => page.getByText('分级阈值', { exact: true })],
      ['challenge', '挑战外观', () => page.getByLabel('标题')],
      ['origin', '源站', () => page.getByText('源站地址', { exact: true })],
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
    const apiGet = async (path) => {
      const res = await context.request.get(`${BASE}${path}`);
      return { status: res.status(), json: res.ok() ? await res.json() : null };
    };
    const leftover = (await apiGet('/api/v1/sites')).json?.find((s) => s.name === '冒烟测试站');
    if (leftover) check('向导：清理上一轮留下的站点', (await context.request.delete(`${BASE}/api/v1/sites/${leftover.id}`)).status() === 204);

    await page.getByRole('button', { name: '新建站点' }).click();
    await page.getByText('站点名称', { exact: true }).waitFor({ timeout: 10_000 });
    await page.getByLabel('站点名称').fill('冒烟测试站');
    await page.locator('textarea').first().fill('smoke.example.com');
    await page.getByRole('button', NEXT_BUTTON).click();
    await page.getByText('源站地址', { exact: true }).waitFor({ timeout: 5_000 });
    await shot(page, '07-new-site.png', false);
    await page.getByRole('button', NEXT_BUTTON).click();
    await page.getByRole('button', { name: '创建站点' }).click();
    await page.getByText('站点已创建', { exact: false }).first().waitFor({ timeout: 15_000 });
    check('向导：建站成功并显示接入说明', await page.getByText('到「接入指引」页拿到访问地址', { exact: false }).first().isVisible());
    check('向导：站点密钥只显示这一次', await page.getByText('站点密钥：只显示这一次', { exact: true }).isVisible());
    check('向导：有「去接入指引」按钮', await page.getByRole('button', { name: '去接入指引' }).isVisible());
    const created = (await apiGet('/api/v1/sites')).json?.find((s) => s.name === '冒烟测试站');
    check('向导：新建的站点出现在列表接口里', Boolean(created));
    if (created) {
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
  console.log(`页面脚本错误：${pageErrors.length}，控制台 error：${consoleErrors.length}`);
  for (const e of [...pageErrors, ...consoleErrors].slice(0, 20)) console.log(`  ${e}`);
  console.log(`截图目录：${SHOTS}`);
  if (failed.length > 0 || pageErrors.length > 0 || consoleErrors.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error('冒烟测试没有跑完：', err);
  for (const e of [...pageErrors, ...consoleErrors].slice(0, 20)) console.log(`  ${e}`);
  console.log(`截图目录：${SHOTS}`);
  process.exit(1);
});
