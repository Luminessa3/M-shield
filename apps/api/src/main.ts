import { loadConfig } from './config';
import { buildServer } from './server';
import { runAttackAlerts } from './modules/alerts';
import { cleanupEvents, cleanupRollups } from './modules/events';
import { cleanupClickTrailSamples } from './modules/clickTrailStats';
import { cleanupEmailCodes } from './modules/emailCodes';
import { cleanupChallenges, cleanupRates } from './shield/rate';

async function main(): Promise<void> {
  const config = loadConfig();
  const { app, migrations, bootstrap, shield } = await buildServer(config);
  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    // 端口问题是本地启动最常见的失败，给出能照着做的提示。
    const code = (err as { code?: string }).code;
    if (code === 'EACCES' || code === 'EADDRINUSE') {
      console.error(
        `启动失败：监听 ${config.host}:${config.port} 时被拒绝（${code}）。\n` +
          '可能原因：端口已被别的程序占用，或者落在系统保留的端口段里（Windows 上常见，可用\n' +
          '  netsh interface ipv4 show excludedportrange protocol=tcp\n查看）。\n' +
          '解决办法：换一个端口，例如设置环境变量 PORT=4787 后重试。',
      );
      process.exit(1);
    }
    throw err;
  }

  app.log.info(
    {
      env: config.env,
      database: config.database.mode,
      url: `http://${config.host}:${config.port}`,
      migrationsApplied: migrations.length,
      bootstrap,
      assets: shield.deps.pack.ready ? `${shield.deps.pack.backgrounds.length} 张背景，${shield.deps.pack.glyphs.length} 个字形` : '无',
      clientBuild: shield.settings.build,
      email: app.email.configured ? '已配置' : '未配置（注册不需要邮箱验证码，找回密码不可用）',
    },
    'M-Shield 已启动（控制面 + 防护盾）',
  );
  if (config.env !== 'production' && !process.env.MESHIELD_INGEST_TOKEN) {
    // 没配置内部令牌时每次启动都会生成新的，打出来方便本地把网关或灌数脚本接上。
    app.log.info({ ingestToken: config.ingestToken }, '本次启动生成的内部令牌（仅本地调试用）');
  }

  shield.recorder.start();
  // 预热站点缓存。失败不影响启动，第一个请求来的时候会再试。
  shield.store.refreshAll().catch((err) => app.log.warn({ err }, 'warm up site cache failed'));
  let maintenance: NodeJS.Timeout | null = null;
  if (config.shield.maintenanceIntervalMs > 0) {
    maintenance = setInterval(() => {
      void (async () => {
        try {
          await cleanupRates(app.db);
          await cleanupChallenges(app.db);
          // 过期的邮箱验证码也顺手清掉。
          await cleanupEmailCodes(app.db);
          // 轨迹采样只留 90 天（它是校准阈值的参考数据，不需要长期保存）。
          const trailSamples = await cleanupClickTrailSamples(app.db, 90);
          if (trailSamples > 0) app.log.info({ trailSamples }, '已清理过期的轨迹采样');
          // 原始事件按保留期和每个站点的上限清理，分钟聚合按保留期清理。删了东西就记一笔，方便对照存储用量。
          const events = await cleanupEvents(app.db, { retentionDays: config.events.retentionDays, maxPerSite: config.events.maxPerSite });
          const rollups = await cleanupRollups(app.db, config.events.rollupRetentionDays);
          if (events > 0 || rollups > 0) app.log.info({ events, rollups }, '已清理过期的事件和聚合');
          await shield.store.refreshAll();
        } catch (err) {
          app.log.warn({ err }, 'maintenance failed');
        }
        // 攻击告警单独一段：清理或刷新失败不影响发信，发信失败也不影响别的维护任务。
        // 判定的窗口是 5 分钟，和这个定时任务的周期一致。
        try {
          const alerts = await runAttackAlerts({
            db: app.db,
            mailer: app.email,
            publicUrl: config.shield.publicUrl ?? `http://${config.host}:${config.port}`,
            log: app.log,
          });
          if (alerts.sent.length > 0) app.log.info({ sites: alerts.sent.length }, '本轮发出了攻击告警');
        } catch (err) {
          app.log.warn({ err }, 'attack alerts failed');
        }
      })();
    }, config.shield.maintenanceIntervalMs);
    maintenance.unref();
  }

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    if (maintenance) clearInterval(maintenance);
    app.log.info({ signal }, '正在关闭');
    try {
      await app.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  console.error('启动失败：', err);
  process.exit(1);
});
