import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config';
import { isEmailConfigured } from '../src/modules/email';
import { isAllowedOrigin, isLoopbackOrigin } from '../src/plugins/auth';

describe('来源白名单', () => {
  it('回环地址的识别', () => {
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:4173', 'http://[::1]:3000', 'https://localhost']) {
      assert.equal(isLoopbackOrigin(origin), true, `${origin} 应是回环地址`);
    }
    for (const origin of ['http://localhost.example.com', 'https://evil-localhost.com', 'http://127.0.0.2', 'http://192.168.1.10:5173', 'file:///tmp/x', 'not a url', '']) {
      assert.equal(isLoopbackOrigin(origin), false, `${origin} 不应是回环地址`);
    }
  });

  it('生产环境和测试环境只认白名单', () => {
    const strict = { corsOrigins: ['https://console.example.com'], env: 'production' as const };
    assert.equal(isAllowedOrigin('https://console.example.com', strict), true);
    assert.equal(isAllowedOrigin('http://localhost:5173', strict), false, '生产环境不放行本机地址');
    assert.equal(isAllowedOrigin('http://localhost:5173', { ...strict, env: 'test' }), false, '测试环境也不放行');
  });

  it('开发模式放行本机回环地址，其它来源照样拒绝', () => {
    const dev = { corsOrigins: [] as string[], env: 'development' as const };
    assert.equal(isAllowedOrigin('http://127.0.0.1:4173', dev), true);
    assert.equal(isAllowedOrigin('http://localhost:5173', dev), true);
    assert.equal(isAllowedOrigin('https://evil.example.com', dev), false);
    assert.equal(isAllowedOrigin('http://192.168.1.10:5173', dev), false, '局域网里的别的机器不算本机');
  });
});

describe('配置读取', () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'mshield-config-'));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const KEY_HEX = '00'.repeat(31) + '01';
  const KEY_B64_16_BYTES = Buffer.alloc(16, 7).toString('base64');

  it('生产环境缺主密钥或内部令牌时拒绝启动', () => {
    assert.throws(() => loadConfig({ NODE_ENV: 'production' }, dir), /MESHIELD_MASTER_KEY/);
    assert.throws(() => loadConfig({ NODE_ENV: 'production', MESHIELD_MASTER_KEY: KEY_HEX }, dir), /MESHIELD_INGEST_TOKEN/);
  });

  it('主密钥长度不对时拒绝', () => {
    assert.throws(() => loadConfig({ MESHIELD_MASTER_KEY: KEY_B64_16_BYTES }, dir), /32 字节/);
    assert.throws(() => loadConfig({ MESHIELD_MASTER_KEY: '既不是十六进制也不是base64!!' }, dir));
  });

  it('十六进制和 base64 的主密钥都能用，解出来是同一把', () => {
    const fromHex = loadConfig({ MESHIELD_MASTER_KEY: KEY_HEX }, dir);
    const fromB64 = loadConfig({ MESHIELD_MASTER_KEY: Buffer.from(KEY_HEX, 'hex').toString('base64') }, dir);
    assert.equal(fromHex.masterKeyIsDevFallback, false);
    assert.deepEqual(fromB64.masterKey, fromHex.masterKey);
    assert.equal(fromHex.masterKey.length, 32);
  });

  it('开发环境缺主密钥时用开发用的固定值，并打上标记', () => {
    const dev = loadConfig({}, dir);
    assert.equal(dev.env, 'development');
    assert.equal(dev.masterKeyIsDevFallback, true);
    assert.equal(dev.masterKey.length, 32);
    assert.match(dev.ingestToken, /^[0-9a-f]{40,}$/, '没配内部令牌时生成一个随机的');
    assert.equal(dev.database.mode, 'pglite');
    assert.equal(dev.host, '127.0.0.1', '开发模式默认只监听本机');
    assert.equal(dev.port, 4787);
    assert.equal(dev.allowPrivateOrigins, false);
  });

  it('生产模式默认监听 0.0.0.0、Cookie 带 Secure', () => {
    const prod = loadConfig({ NODE_ENV: 'production', MESHIELD_MASTER_KEY: KEY_HEX, MESHIELD_INGEST_TOKEN: 'tok' }, dir);
    assert.equal(prod.host, '0.0.0.0');
    assert.equal(prod.cookieSecure, true);
  });

  it('.env 文件不覆盖已有的环境变量，带引号的值会去掉引号', () => {
    writeFileSync(join(dir, '.env'), ['# 注释', 'PORT=4787', '', 'MESHIELD_INGEST_TOKEN="quoted token"', "HOST='0.0.0.0'", 'LOG_LEVEL=debug'].join('\n'), 'utf8');
    const config = loadConfig({ PORT: '9999' }, dir);
    assert.equal(config.port, 9999, '环境变量里已有的优先');
    assert.equal(config.ingestToken, 'quoted token');
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.logLevel, 'debug');
    rmSync(join(dir, '.env'));
  });

  it('trustProxy 的几种写法', () => {
    const trust = (value: string | undefined) => loadConfig({ MESHIELD_TRUST_PROXY: value }, dir).trustProxy;
    assert.equal(trust(undefined), false);
    assert.equal(trust(''), false);
    assert.equal(trust('false'), false);
    assert.equal(trust('0'), false);
    assert.equal(trust('true'), true);
    assert.equal(trust('1'), true);
    assert.deepEqual(trust('10.0.0.1, 10.0.0.2') as string[], ['10.0.0.1', '10.0.0.2']);
  });

  it('填了数据库连接串就用 Postgres', () => {
    const config = loadConfig({ MESHIELD_DATABASE_URL: 'postgres://user:pass@db.example.com:5432/mshield' }, dir);
    assert.equal(config.database.mode, 'postgres');
    assert.equal(config.database.url, 'postgres://user:pass@db.example.com:5432/mshield');
  });

  it('不是整数的数字配置会报错，而不是悄悄用默认值', () => {
    assert.throws(() => loadConfig({ PORT: 'abc' }, dir), /PORT/);
    assert.throws(() => loadConfig({ MESHIELD_EGRESS_DAILY_LIMIT_BYTES: '1.5' }, dir), /MESHIELD_EGRESS_DAILY_LIMIT_BYTES/);
    assert.throws(() => loadConfig({ MESHIELD_IMAGE_MAX_BYTES: 'many' }, dir), /MESHIELD_IMAGE_MAX_BYTES/);
  });

  it('壁纸图片来源：默认指向小小API，只信任它的图片主机；可以用环境变量改', () => {
    const defaults = loadConfig({}, dir).wallpaper;
    assert.equal(defaults.apiUrl, 'https://v2.xxapi.cn/api/wallpaper');
    assert.deepEqual(defaults.allowedImageHosts, ['images.xxapi.cn']);
    assert.equal(defaults.maxImageBytes, 8 * 1024 * 1024);

    const custom = loadConfig({ MESHIELD_WALLPAPER_API_URL: 'https://example.com/wallpaper', MESHIELD_IMAGE_HOST_ALLOWLIST: ' Img.Example.com ,cdn.example.org ', MESHIELD_IMAGE_MAX_BYTES: '1024' }, dir).wallpaper;
    assert.equal(custom.apiUrl, 'https://example.com/wallpaper');
    assert.deepEqual(custom.allowedImageHosts, ['img.example.com', 'cdn.example.org'], '主机名统一小写，去掉空项');
    assert.equal(custom.maxImageBytes, 1024);
  });

  it('邮件：地址默认是 EmailThing 官方发信接口；令牌和发信地址都填了才算配置好', () => {
    const none = loadConfig({}, dir).email;
    // 2026-12-22 对照官方仓库 apps/api/src/routes/v0/README.md 和 npm 包 emailthing 的 src/api.ts 核对过。
    assert.equal(none.apiUrl, 'https://api.emailthing.app/api/v0/send');
    assert.equal(isEmailConfigured(none), false, '什么都没填');

    assert.equal(isEmailConfigured(loadConfig({ MESHIELD_EMAIL_API_TOKEN: 'et__abc' }, dir).email), false, '只有令牌不算');
    assert.equal(isEmailConfigured(loadConfig({ MESHIELD_EMAIL_FROM: 'M-Shield <noreply@example.com>' }, dir).email), false, '只有发信地址不算');

    const full = loadConfig({ MESHIELD_EMAIL_API_TOKEN: ' et__abc ', MESHIELD_EMAIL_FROM: ' M-Shield <noreply@example.com> ', MESHIELD_EMAIL_API_URL: 'https://mail.example.com/api/v0/send' }, dir).email;
    assert.deepEqual(full, { apiUrl: 'https://mail.example.com/api/v0/send', apiToken: 'et__abc', from: 'M-Shield <noreply@example.com>' }, '首尾空格去掉，地址可以用环境变量换');
    assert.equal(isEmailConfigured(full), true);
  });
});
