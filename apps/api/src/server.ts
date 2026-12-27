import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { join } from 'node:path';
import type { Config } from './config';
import { registerConsole } from './console';
import { openDatabase, type Db } from './db/db';
import { runMigrations } from './db/migrate';
import { setErrorHandler, setJsonNotFoundHandler } from './lib/errors';
import { bootstrapOwner } from './modules/auth';
import { createMailer, type Mailer } from './modules/email';
import { clientIpOf, registerAuthHooks } from './plugins/auth';
import { registerRoutes } from './routes';
import { createShieldServices, detectClientBuild, shieldPlugin } from './shield/plugin';
import { loadGeoIndex } from './shield/geo';
import type { ShieldServices } from './shield/services';

export interface BuildServerOptions {
  /** 传入已有的数据库连接时，服务关闭不会关它。测试用。 */
  db?: Db;
  /** false 关闭日志；不传按 config.logLevel。 */
  logger?: boolean;
  /** 传入自己的发信实现。测试用它把邮件接住，不去碰真实的邮件服务。 */
  email?: Mailer;
}

export interface BuiltServer {
  app: FastifyInstance;
  db: Db;
  /** 本次新应用的迁移。 */
  migrations: string[];
  bootstrap: 'created' | 'skipped' | 'none';
  shield: ShieldServices;
  /** 是否在同一个站点里发出了控制台的页面。 */
  consoleMounted: boolean;
}

export async function buildServer(config: Config, opts: BuildServerOptions = {}): Promise<BuiltServer> {
  const ownsDb = opts.db === undefined;
  const db =
    opts.db ??
    (await openDatabase({
      ...config.database,
      // 空闲连接出错不处理的话进程会直接退出。远端数据库断线、重启是迟早会遇到的事，记一笔继续跑。
      onError: (err) => console.error(JSON.stringify({ level: 'error', msg: 'idle database connection error', err: err.message })),
    }));
  const migrations = (await runMigrations(db)).applied;

  let bootstrap: BuiltServer['bootstrap'] = 'none';
  if (config.bootstrap.email && config.bootstrap.password) {
    bootstrap = await bootstrapOwner(db, config.bootstrap.email, config.bootstrap.password);
  }

  const app = Fastify({
    logger: opts.logger === false ? false : { level: config.logLevel },
    trustProxy: config.trustProxy,
    // 一批事件最多 1000 条，留出余量。整站代理的请求体不在这里缓冲，单独放宽。
    bodyLimit: 4 * 1024 * 1024,
    // 默认遇到第一个字段错误就停。打开 allErrors，一次把所有不合法的字段报给前端。
    // Fastify 默认会悄悄丢掉 schema 里没写的字段；这里改成报错，字段名写错能立刻发现。
    ajv: { customOptions: { allErrors: true, removeAdditional: false } },
  });
  app.decorate('config', config);
  app.decorate('db', db);
  // 测试环境里一律用内存实现，绝不在测试里碰真实的邮件服务。
  app.decorate('email', opts.email ?? createMailer(config));
  setErrorHandler(app);

  await app.register(cookie);
  // 全局兜底的限速，按访客 IP 计。站点自己的限速在防护盾里按策略算，这里只是防止把进程打垮。
  await app.register(rateLimit, {
    max: 1200,
    timeWindow: '1 minute',
    keyGenerator: (req: FastifyRequest) => {
      const ip = clientIpOf(req);
      // 认不出 IP 时按 UA 哈希分桶，别让所有这样的请求挤在一个桶里。
      return ip ?? `unknown:${req.headers['user-agent']?.slice(0, 64) ?? ''}`;
    },
  });
  registerAuthHooks(app);
  await registerRoutes(app);

  const { shield: settings } = config;
  const shield = await createShieldServices(db, config.masterKey, {
    trustedHops: settings.trustedHops,
    publicUrl: settings.publicUrl,
    clientDir: settings.clientDir,
    assetsDir: settings.assetsDir,
    build: await detectClientBuild(settings.clientDir),
    originHeadersTimeoutMs: settings.originHeadersTimeoutMs,
    originBodyIdleMs: settings.originBodyIdleMs,
    originCaFile: settings.originCaFile,
    cookieSecure: config.cookieSecure,
  });
  app.decorate('shield', shield);
  // 离线 IP 库（可选）：有就把 ASN/国家补进访客信息，规则和云厂商识别不再依赖边缘透传的头。
  const geo = loadGeoIndex(settings.geoDir ?? join(settings.assetsDir, 'geo'));
  shield.geo = geo.index;
  if (geo.loaded) {
    app.log.info({ geo: { files: geo.files, mb: +(geo.bytes / 1048576).toFixed(1), ranges: geo.size, ms: geo.ms, heapDeltaMb: +geo.heapDeltaMb.toFixed(1) } }, '离线 IP 库已加载');
    if (geo.monthMismatch) app.log.warn({ files: geo.files }, '离线 IP 库两个文件的月份不一致，请重新执行 fetch-geoip');
  } else {
    app.log.info('没有离线 IP 库，ASN/国家只认边缘透传的头');
  }
  await app.register(shieldPlugin);
  // 控制台的页面在同一个站点里时，由它接管「没有对应路由的网页请求」；否则一律按接口返回 JSON 404。
  const consoleMounted = registerConsole(app, config);
  if (!consoleMounted) setJsonNotFoundHandler(app);

  if (ownsDb) {
    app.addHook('onClose', async () => {
      await db.close();
    });
  }
  app.addHook('onClose', async () => {
    await shield.recorder.stop();
  });

  if (config.masterKeyIsDevFallback) {
    app.log.warn('正在使用开发用的固定主密钥。只能用于本地调试，绝不能用于生产。');
  }
  if (!shield.deps.pack.ready) {
    app.log.warn({ dir: settings.assetsDir }, '没有找到题目素材，交互验证会返回「暂时不可用」。运行 pnpm assets 生成素材。');
  }
  if (config.env === 'production' && config.database.mode !== 'postgres') {
    app.log.warn('生产环境没有配置 MESHIELD_DATABASE_URL：数据只存在实例本地，实例休眠或重启后会丢失。');
  }
  return { app, db, migrations, bootstrap, shield, consoleMounted };
}
