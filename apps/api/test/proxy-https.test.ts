import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { CreateSiteResult, ShieldStep } from '@mshield/protocol';
import { solvePow } from '@mshield/shield-core';
import { BROWSER_HEADERS, createTestContext, testConfig, visitorHeaders } from '../src/testkit';
import { api, body, createSite, type TestContext } from './helpers';

/**
 * 源站是 https 时的整站代理。
 *
 * 2026-12-20 线上首次部署时这里出过事：所有本地测试用的源站都是 http，回源时给 https 请求传的却是 http.Agent，
 * 连接不做 TLS 握手，对着 https 的源站全部 502。这个文件专门补上 https 这条路径：
 * 用 openssl 现生成两张自签名证书，一张加进信任列表（应该通），一张不加（应该 502，并且事件里能看到原因）。
 */

const OPENSSL = ['C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe', '/usr/bin/openssl'].find((p) => existsSync(p));

const dir = mkdtempSync(join(tmpdir(), 'mshield-tls-'));
let hasCerts = false;
if (OPENSSL) {
  const gen = (name: string): void => {
    execFileSync(OPENSSL, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.crt`, '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { cwd: dir, stdio: 'ignore' });
  };
  gen('trusted');
  gen('untrusted');
  hasCerts = true;
}

const CLEAN_ENV = {
  ua: BROWSER_HEADERS['user-agent'], platform: 'Win32', languages: ['zh-CN'], plugins: 5, chrome: true, webdriver: false, cdp: false, screen: [1920, 1080], inner: [1900, 900], dpr: 1, touch: 0,
  webglRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)', uaData: { platform: 'Windows', mobile: false }, worker: true, cookieEnabled: true,
};

describe('整站代理：https 源站', { skip: hasCerts ? false : '没有找到 openssl，生成不了测试证书' }, () => {
  let ctx: TestContext;
  let trusted: https.Server;
  let untrusted: https.Server;
  let site: CreateSiteResult;
  const IP = '203.0.113.210';

  before(async () => {
    const handler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): void => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`https ok: ${req.url}; signed=${Boolean(req.headers['x-mshield-signature'])}`);
    };
    trusted = https.createServer({ key: readFileSync(join(dir, 'trusted.key')), cert: readFileSync(join(dir, 'trusted.crt')) }, handler);
    untrusted = https.createServer({ key: readFileSync(join(dir, 'untrusted.key')), cert: readFileSync(join(dir, 'untrusted.crt')) }, handler);
    await Promise.all([new Promise<void>((r) => trusted.listen(0, '127.0.0.1', r)), new Promise<void>((r) => untrusted.listen(0, '127.0.0.1', r))]);
    // 信任第一张证书：走正式配置 MESHIELD_ORIGIN_CA_FILE 对应的那一项。（不能靠进程启动后改 NODE_EXTRA_CA_CERTS：Node 20 起它启动时就定下来了。）
    ctx = await createTestContext({ shield: { ...testConfig().shield, originCaFile: join(dir, 'trusted.crt') } });
    const origin = `https://127.0.0.1:${(trusted.address() as { port: number }).port}`;
    site = await createSite(ctx, ctx.a, { name: 'https 源站', slug: 'https-origin-x', hostnames: ['secure.example.com'], origin: { url: origin, requireSignature: true }, initialMode: 'protect' });
    const current = body<{ current: { document: Record<string, unknown> } }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/policy`));
    const res = await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.site.id}/policy`, { document: { ...current.current.document, pow: { baseBits: 8, maxBitsMobile: 20, attackMultiplier: 4 } } });
    assert.equal(res.statusCode, 200, res.body);
    ctx.app.shield.store.invalidate(site.site.id);
  });

  after(async () => {
    await ctx.close();
    await Promise.all([new Promise<void>((r) => trusted.close(() => r())), new Promise<void>((r) => untrusted.close(() => r()))]);
    rmSync(dir, { recursive: true, force: true });
  });

  async function token(): Promise<string> {
    const headers = visitorHeaders(IP);
    let s = body<ShieldStep>(await ctx.app.inject({ method: 'POST', url: '/shield/api/v1/shield/start', payload: { sitekey: site.site.siteKey, env: CLEAN_ENV }, headers }));
    for (let i = 0; i < 6 && s.status === 'pow'; i += 1) {
      s = body<ShieldStep>(await ctx.app.inject({ method: 'POST', url: '/shield/api/v1/shield/verify', payload: { sitekey: site.site.siteKey, pow: { token: s.pow.token, counter: solvePow(s.pow.token, s.pow.bits)! }, env: CLEAN_ENV, behavior: { mouse: 20, key: 1, touch: 0, scroll: 0, durationMs: 1200, visible: true, regular: false } }, headers }));
    }
    if (s.status !== 'pass') throw new Error(`没拿到令牌：${JSON.stringify(s)}`);
    return s.token;
  }

  /** 最近一条回源失败事件里的原因，断言失败时带在提示里。 */
  async function originReason(): Promise<string> {
    await ctx.app.shield.recorder.flush();
    const page = body<{ items: Array<{ status: number | null; trace: { stages: Array<{ stage: string; verdict: string; summary?: string }> } }> }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?limit=5`));
    const fail = page.items.find((e) => e.status === 502);
    return fail?.trace.stages.find((s) => s.stage === 'origin')?.summary ?? '（没有 502 事件）';
  }

  it('带令牌的请求经 TLS 转给 https 源站，源站验签通过', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/s/https-origin-x/hello?x=1', headers: { ...visitorHeaders(IP), cookie: `__mshield_clearance=${await token()}` } });
    assert.equal(res.statusCode, 200, `${res.body} ${await originReason()}`);
    assert.match(res.body, /^https ok: \/hello\?x=1; signed=true$/);
    await ctx.app.shield.recorder.flush();
    const page = body<{ items: Array<{ status: number | null; trace: { stages: Array<{ stage: string; verdict: string; summary?: string }> } }> }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?limit=5`));
    const pass = page.items.find((e) => e.status === 200);
    assert.ok(pass, '有回源成功的事件');
    assert.ok(pass!.trace.stages.some((s) => s.stage === 'origin' && s.verdict === 'pass'), '判定过程里有回源这一步');
  });

  it('源站证书不受信任时返回 502，并且事件里写明原因', async () => {
    const bad = `https://127.0.0.1:${(untrusted.address() as { port: number }).port}`;
    const res = await api(ctx, ctx.a, 'PUT', `/api/v1/sites/${site.site.id}/origin`, { url: bad, requireSignature: true });
    assert.equal(res.statusCode, 200, res.body);
    ctx.app.shield.store.invalidate(site.site.id);
    const cookie = `__mshield_clearance=${await token()}`;
    const out = await ctx.app.inject({ method: 'GET', url: '/s/https-origin-x/', headers: { ...visitorHeaders(IP), cookie } });
    assert.equal(out.statusCode, 502);
    await ctx.app.shield.recorder.flush();
    const page = body<{ items: Array<{ status: number | null; trace: { stages: Array<{ stage: string; verdict: string; summary?: string }> } }> }>(await api(ctx, ctx.a, 'GET', `/api/v1/sites/${site.site.id}/events?limit=5`));
    const fail = page.items.find((e) => e.status === 502);
    assert.ok(fail, '有回源失败的事件');
    const origin = fail!.trace.stages.find((s) => s.stage === 'origin');
    assert.equal(origin?.verdict, 'fail');
    assert.match(origin?.summary ?? '', /connect:.*(CERT|SSL|TLS|self[- ]signed|UNABLE)/i, origin?.summary);
  });
});
