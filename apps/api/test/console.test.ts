import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import Fastify from 'fastify';
import { registerConsole } from '../src/console';

/**
 * 控制台静态文件的分发顺序。这段逻辑不复杂，但错一次就是整站事故：
 *   - /privacy、/help 这类前端路由必须回 index.html（人机验证组件右下角的两个链接指向它们）；
 *   - dist 根下的 logo.svg 必须真的发出去，否则图标和 <img> 全是 404；
 *   - /api 下的未知地址不能被前端路由兜走，否则排查接口问题时看到的是 HTML。
 */
describe('控制台静态文件', () => {
  let dir: string;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'mshield-console-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>M-Shield 控制台</title>');
    writeFileSync(join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    writeFileSync(join(dir, 'assets', 'index-abc123.js'), 'console.log(1)');
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  async function makeApp() {
    const app = Fastify({ logger: false });
    assert.equal(registerConsole(app, { consoleDir: dir }), true);
    await app.ready();
    return app;
  }

  it('前端路由回首页，静态文件按后缀发出去', async () => {
    const app = await makeApp();
    try {
      const html = { accept: 'text/html,application/xhtml+xml' };
      for (const url of ['/privacy', '/help', '/sites/s_123/policy']) {
        const res = await app.inject({ method: 'GET', url, headers: html });
        assert.equal(res.statusCode, 200, url);
        assert.match(String(res.headers['content-type']), /text\/html/, url);
        assert.match(res.body, /M-Shield 控制台/, url);
      }

      const logo = await app.inject({ method: 'GET', url: '/logo.svg', headers: { accept: 'image/svg+xml,image/*' } });
      assert.equal(logo.statusCode, 200);
      assert.equal(logo.headers['content-type'], 'image/svg+xml');
      assert.match(logo.body, /<svg/);

      const asset = await app.inject({ method: 'GET', url: '/assets/index-abc123.js' });
      assert.equal(asset.statusCode, 200);
      assert.match(String(asset.headers['cache-control']), /immutable/);
    } finally {
      await app.close();
    }
  });

  it('接口路径和不存在的前端地址不会被兜成首页', async () => {
    const app = await makeApp();
    try {
      const api = await app.inject({ method: 'GET', url: '/api/v1/nope', headers: { accept: 'text/html' } });
      assert.equal(api.statusCode, 404);
      assert.match(String(api.headers['content-type']), /application\/json/);

      // 带后缀但不存在的文件：给 404，别把一张图片请求变成一张 HTML。
      const miss = await app.inject({ method: 'GET', url: '/missing.png', headers: { accept: 'image/png' } });
      assert.equal(miss.statusCode, 404);
      assert.match(String(miss.headers['content-type']), /application\/json/);

      // 不想要 HTML 的请求（脚本、fetch）遇到未知地址也是 404，不是首页。
      const json = await app.inject({ method: 'GET', url: '/somewhere', headers: { accept: 'application/json' } });
      assert.equal(json.statusCode, 404);
    } finally {
      await app.close();
    }
  });
});
