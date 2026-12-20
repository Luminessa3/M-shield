import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { AppError } from '../src/lib/errors';
import { detectImage } from '../src/lib/image';
import { assertDownloadableUrl, downloadImage, fetchWallpaper, fetchWallpaperRedirect, type WallpaperSourceConfig } from '../src/modules/assets/wallpaper';

/** 造一个只有文件头的 JPEG：SOI、一段 APP0、带尺寸的 SOF0、EOI。 */
function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46]);
  const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0, Buffer.from([0xff, 0xd9])]);
}

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(24, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

async function expectError(code: string, fn: () => Promise<unknown>): Promise<void> {
  await assert.rejects(fn, (err: unknown) => err instanceof AppError && err.code === code, `应抛出 ${code}`);
}

describe('图片文件头识别', () => {
  it('JPEG：跳过 APP0 读出尺寸', () => {
    assert.deepEqual(detectImage(jpeg(1600, 900)), { mime: 'image/jpeg', width: 1600, height: 900 });
    assert.deepEqual(detectImage(jpeg(300, 200)), { mime: 'image/jpeg', width: 300, height: 200 });
  });

  it('JPEG 里没有尺寸段时只报格式', () => {
    const noSize = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x00, 0x00, 0xff, 0xd9]), Buffer.alloc(4)]);
    assert.deepEqual(detectImage(noSize), { mime: 'image/jpeg' });
  });

  it('PNG、GIF、WebP', () => {
    assert.deepEqual(detectImage(png(64, 48)), { mime: 'image/png', width: 64, height: 48 });
    const gif = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.from([0x20, 0x00, 0x10, 0x00]), Buffer.alloc(8)]);
    assert.deepEqual(detectImage(gif), { mime: 'image/gif', width: 32, height: 16 });
    const webp = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WEBPVP8 ', 'ascii'), Buffer.alloc(20)]);
    webp.writeUInt16LE(0x2400, 26);
    webp.writeUInt16LE(0x1200, 28);
    assert.deepEqual(detectImage(webp), { mime: 'image/webp', width: 9216, height: 4608 });
  });

  it('不是图片的内容认不出来', () => {
    assert.equal(detectImage(Buffer.from('<!doctype html><html>')), null);
    assert.equal(detectImage(Buffer.from([0xff, 0xd8])), null, '太短');
    assert.equal(detectImage(Buffer.alloc(20)), null);
  });
});

/** 假的第三方接口：本机起一个 HTTP 服务。接口路径和图片路径各有一个可替换的应答。 */
interface FakeUpstream {
  url: string;
  /** 收到的请求路径，按顺序。 */
  hits: string[];
  replyJson: (status: number, body: unknown) => void;
  replyRedirect: (location: string) => void;
  replyImage: (bytes: Buffer, contentType: string, options?: { hideLength?: boolean; status?: number }) => void;
  start: () => Promise<void>;
  close: () => Promise<void>;
}

type Handler = (res: http.ServerResponse) => void;

function createFakeUpstream(): FakeUpstream {
  const hits: string[] = [];
  let apiHandler: Handler = (res) => {
    res.writeHead(500).end('not configured');
  };
  let imageHandler: Handler = (res) => {
    res.writeHead(500).end('no image configured');
  };
  const server = http.createServer((req, res) => {
    const path = req.url ?? '/';
    hits.push(path);
    (path.startsWith('/image') ? imageHandler : apiHandler)(res);
  });

  // start 里要回填自己的 url，所以先给对象起个名字。
  const upstream: FakeUpstream = {
    url: '',
    hits,
    replyJson: (status, body) => {
      apiHandler = (res) => res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
    },
    replyRedirect: (location) => {
      apiHandler = (res) => res.writeHead(302, { location }).end();
    },
    replyImage: (bytes, contentType, options = {}) => {
      imageHandler = (res) => {
        const headers: Record<string, string> = { 'content-type': contentType };
        if (!options.hideLength) headers['content-length'] = String(bytes.length);
        res.writeHead(options.status ?? 200, headers).end(bytes);
      };
    },
    start: () =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const address = server.address();
          if (!address || typeof address === 'string') {
            reject(new Error('假接口没有拿到端口'));
            return;
          }
          upstream.url = `http://127.0.0.1:${address.port}`;
          resolve();
        });
      }),
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
  return upstream;
}

describe('壁纸图片接口', () => {
  let fake: FakeUpstream;
  let config: WallpaperSourceConfig;

  before(async () => {
    fake = createFakeUpstream();
    await fake.start();
    // 测试里接口和图片都在本机的明文服务上，所以关掉 https 要求、把 127.0.0.1 加进名单。生产配置不这样。
    config = { apiUrl: `${fake.url}/wallpaper`, allowedImageHosts: ['127.0.0.1', 'images.xxapi.cn'], maxImageBytes: 8 * 1024 * 1024, requireHttps: false, timeoutMs: 5_000 };
  });
  after(async () => {
    await fake.close();
  });

  it('JSON 方式：code 为 200 时拿到图片地址', async () => {
    fake.replyJson(200, { code: 200, msg: '数据请求成功', data: `${fake.url}/image/a.jpg` });
    assert.deepEqual(await fetchWallpaper(config), { url: `${fake.url}/image/a.jpg` });
  });

  it('JSON 方式：接口自己报错、返回的不是 JSON、没有图片地址、HTTP 报错，都当作上游不可用', async () => {
    fake.replyJson(200, { code: 429, msg: '请求过于频繁', data: null });
    await expectError('WALLPAPER_UPSTREAM_ERROR', () => fetchWallpaper(config));
    fake.replyJson(200, null);
    await expectError('WALLPAPER_UPSTREAM_ERROR', () => fetchWallpaper(config));
    fake.replyJson(200, { code: 200, msg: 'ok', data: '' });
    await expectError('WALLPAPER_UPSTREAM_ERROR', () => fetchWallpaper(config));
    fake.replyJson(503, { code: 503 });
    await expectError('WALLPAPER_UPSTREAM_ERROR', () => fetchWallpaper(config));
  });

  it('接口返回的地址不在主机名单里时拒绝，而且一个请求都不发', async () => {
    const before = fake.hits.length;
    fake.replyJson(200, { code: 200, msg: 'ok', data: 'http://169.254.169.254/latest/meta-data/' });
    await expectError('WALLPAPER_URL_REJECTED', () => fetchWallpaper(config));
    fake.replyJson(200, { code: 200, msg: 'ok', data: 'https://evil.example.com/x.jpg' });
    await expectError('WALLPAPER_URL_REJECTED', () => fetchWallpaper(config));
    assert.equal(fake.hits.length, before + 2, '只请求了两次接口本身，没有去碰那些地址');
  });

  it('302 方式：从 Location 里拿地址', async () => {
    fake.replyRedirect(`${fake.url}/image/b.jpg`);
    assert.deepEqual(await fetchWallpaperRedirect(config), { url: `${fake.url}/image/b.jpg` });
    fake.replyRedirect('https://evil.example.com/x.jpg');
    await expectError('WALLPAPER_URL_REJECTED', () => fetchWallpaperRedirect(config));
    fake.replyJson(200, { code: 200, data: `${fake.url}/image/c.jpg` });
    await expectError('WALLPAPER_UPSTREAM_ERROR', () => fetchWallpaperRedirect(config));
  });

  it('地址校验：协议、主机名单、带账号密码、根本不是 URL', () => {
    const httpsOnly = { ...config, requireHttps: true };
    assert.throws(() => assertDownloadableUrl('http://images.xxapi.cn/a.jpg', httpsOnly), /协议不对/);
    assert.throws(() => assertDownloadableUrl('http://other.example.com/a.jpg', { ...config, allowedImageHosts: ['images.xxapi.cn'] }), /不在允许的主机名单里/);
    assert.throws(() => assertDownloadableUrl('https://user:pass@images.xxapi.cn/a.jpg', config), /用户名或密码/);
    assert.throws(() => assertDownloadableUrl('javascript:alert(1)', config), /协议不对/);
    assert.throws(() => assertDownloadableUrl('not a url', config), /不是合法的 URL/);
    assert.equal(assertDownloadableUrl('https://images.xxapi.cn/images/wallpaper/x.jpg', httpsOnly), 'https://images.xxapi.cn/images/wallpaper/x.jpg');
    assert.throws(() => assertDownloadableUrl('https://images.xxapi.cn.evil.com/a.jpg', httpsOnly), /不在允许的主机名单里/, '前缀像不算，要整段匹配');
  });

  it('下载图片：返回字节、格式和尺寸', async () => {
    fake.replyImage(jpeg(1600, 900), 'image/jpeg');
    const image = await downloadImage(`${fake.url}/image/one.jpg`, config);
    assert.equal(image.info.mime, 'image/jpeg');
    assert.equal(image.info.width, 1600);
    assert.equal(image.info.height, 900);
    assert.equal(image.bytes.length, jpeg(1600, 900).length);
    assert.equal(image.url, `${fake.url}/image/one.jpg`);
  });

  it('下载图片：后缀是 .jpg 但内容是报错页时拒绝', async () => {
    fake.replyImage(Buffer.from('<html><body>429 Too Many Requests</body></html>'), 'image/jpeg');
    await expectError('IMAGE_NOT_IMAGE', () => downloadImage(`${fake.url}/image/two.jpg`, config));
  });

  it('下载图片：超过大小上限时拒绝，不管对方有没有声明长度', async () => {
    const big = Buffer.concat([jpeg(10, 10), Buffer.alloc(5_000, 1)]);
    const small = { ...config, maxImageBytes: 200 };
    fake.replyImage(big, 'image/jpeg');
    await expectError('IMAGE_TOO_LARGE', () => downloadImage(`${fake.url}/image/three.jpg`, small));
    fake.replyImage(big, 'image/jpeg', { hideLength: true });
    await expectError('IMAGE_TOO_LARGE', () => downloadImage(`${fake.url}/image/four.jpg`, small));
  });

  it('下载图片：地址不在名单里时，一个请求都不发', async () => {
    const before = fake.hits.length;
    await expectError('WALLPAPER_URL_REJECTED', () => downloadImage('http://127.0.0.2:8080/image/x.jpg', config));
    await expectError('WALLPAPER_URL_REJECTED', () => downloadImage('https://images.xxapi.cn.evil.com/a.jpg', config));
    assert.equal(fake.hits.length, before);
  });

  it('下载图片：对方返回 404 时报上游错误', async () => {
    fake.replyImage(Buffer.from('nope'), 'text/plain', { status: 404 });
    await expectError('WALLPAPER_UPSTREAM_ERROR', () => downloadImage(`${fake.url}/image/five.jpg`, config));
  });
});
