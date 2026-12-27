import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import { CLEARANCE_COOKIE } from '@mshield/protocol';
import { VisitorReputation, emptyGeoIndex } from '@mshield/shield-core';
import type { Db } from '../db/db';
import {
  blockedStep,
  checkClearance,
  checkPathRuleRate,
  issueClearance,
  judge,
  makeTrace,
  matchPathRule,
  matchSiteRules,
  MESSAGES,
  rateKeys,
  shouldRenew,
  stepFromAction,
  type EventInput,
  type JudgeOptions,
  type Trace,
} from './engine';
import { EventRecorder } from './events';
import { pageHeaders, renderChallengePage, type PageConfig } from './page';
import { AssetPack } from './puzzles';
import { buildClientHeaders, buildOriginHeaders, describeOriginError, OriginError, requestOrigin, sendOriginError, setOriginCa } from './proxy';
import { bumpRates } from './rate';
import { SearchBotVerifier } from './searchbot';
import type { ShieldServices, ShieldSettings } from './services';
import { IMAGE_EXTS, sendStatic } from './static';
import { SiteStore } from './store';
import { TapStore } from './taps';
import { visitorFromRequest, decodePath, type HeaderMap } from './visitor';
import { blockedBody, challengeRequiredBody, hostedRoutes, publicApiRoutes, SITE_PAUSED_MESSAGE } from './api';

/**
 * 防护盾的入口。挂在控制面同一个进程里：
 *   /s/<slug>/…                 整站代理（识别、挑战、令牌、回源签名）
 *   /shield/api/v1/…            嵌入式防护盾和人机验证组件的接口
 *   /shield/challenge           托管的挑战页
 *   /shield/cdn/…  /shield/assets/…   脚本和题目素材
 *   /cdn-cgi/trace              看看防护盾眼里的自己（IP、TLS 指纹、UA）
 */

export async function createShieldServices(db: Db, masterKey: Buffer, settings: ShieldSettings): Promise<ShieldServices> {
  const store = new SiteStore(db, masterKey);
  const recorder = new EventRecorder(db);
  const verifier = new SearchBotVerifier();
  // 源站用私有 CA 签的证书时，把那张 CA 加进回源的信任列表。文件读不到就直接报错：配了却没生效比报错更糟。
  if (settings.originCaFile) {
    let pem: string;
    try {
      pem = await readFile(settings.originCaFile, 'utf8');
    } catch (err) {
      throw new Error(`MESHIELD_ORIGIN_CA_FILE 指向的文件读不到：${settings.originCaFile}（${err instanceof Error ? err.message : String(err)}）`);
    }
    if (!/BEGIN CERTIFICATE/.test(pem)) throw new Error(`MESHIELD_ORIGIN_CA_FILE 里不是 PEM 格式的证书：${settings.originCaFile}`);
    setOriginCa(pem);
  }
  let pack: AssetPack;
  try {
    pack = await AssetPack.load(settings.assetsDir);
  } catch (err) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'asset pack not loaded, interactive challenges unavailable', dir: settings.assetsDir, err: err instanceof Error ? err.message : String(err) }));
    pack = AssetPack.empty();
  }
  // 跨站信誉和逐击上报都是单进程内存：进程重启就丢（见 shield-core 的 reputation.ts 和 taps.ts 的注释）。
  // 挂在 deps 上让引擎用，同时挂在服务对象上，测试和运维脚本可以读/重置。
  const reputation = new VisitorReputation();
  const taps = new TapStore();
  const deps = {
    db,
    pack,
    attackRatio: (siteId: string) => recorder.attackRatio(siteId),
    searchBotVerified: (ip: string, ua: string) => verifier.verify(ip, ua),
    reputation,
    taps,
  };
  // 离线 IP 库由 server.ts 在启动后补上（需要读素材目录，这里不读）；先给一个空索引占位。
  const geo = emptyGeoIndex();
  return { db, store, recorder, deps, verifier, settings, reputation, taps, geo };
}

/** 读脚本目录里的 build.json，拿版本号。没有就当 dev。 */
export async function detectClientBuild(clientDir: string): Promise<string> {
  try {
    const raw = await readFile(join(clientDir, 'build.json'), 'utf8');
    const build = (JSON.parse(raw) as { build?: unknown }).build;
    return typeof build === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(build) ? build : 'dev';
  } catch {
    return 'dev';
  }
}

const ProxyParams = Type.Object({ slug: Type.String({ minLength: 3, maxLength: 32 }), '*': Type.String({ maxLength: 4096 }) });

const PROXY_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

/** 能不能把这条路径转给源站。带路径穿越、控制字符、反斜杠的不转（编码过的不行，解码后也不行）。 */
export function isForwardablePath(rawPath: string): boolean {
  if (rawPath.length === 0 || rawPath.length > 4096 || /[\u0000-\u001f\u007f\\]/.test(rawPath)) return false;
  const decoded = decodePath(rawPath);
  if (/[\u0000-\u001f\u007f\\]/.test(decoded)) return false;
  return !decoded.split('/').some((seg) => seg === '..' || seg === '%2e%2e');
}

interface Target {
  origin: URL;
  rawPath: string;
  query: string;
  pathWithQuery: string;
  /** 实际请求的完整地址。用字符串拼接而不用 new URL(path, origin)：后者会把 //host 当成另一个主机。 */
  url: URL;
}

export const shieldPlugin: FastifyPluginAsyncTypebox = async (app) => {
  const svc = app.shield;
  const { settings } = svc;

  // ---------- 脚本与素材 ----------
  app.get('/shield/cdn/*', async (req, reply) => {
    const rel = (req.params as { '*': string })['*'];
    // stable/<文件名>：始终是最新版本的脚本，缓存 5 分钟。接入代码默认用它：脚本更新后 5 分钟内自动生效，
    // 又不用每次页面加载都来服务器确认。带版本号的地址（v/<版本>/…）缓存一年，更新脚本后别人网页里的旧脚本
    // 要等他们改接入代码才会换；而协议变了以后旧脚本可能过不了验证。
    const stable = /^stable\/([A-Za-z0-9._-]+\.js)$/.exec(rel);
    const cache = stable ? 'public, max-age=300' : rel.startsWith('v/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    return sendStatic(settings.clientDir, stable ? stable[1]! : rel, req, reply, cache);
  });
  // 题目素材只给图片。目录里的 index.json 记着每个字形是哪个字、每张背景的缺口在哪，给了它脚本不用看图就能查表解题。
  // 字形图集也不给：出题时服务端已经把每个字逐题变形、以 data URL 发给客户端，图集只剩服务端自己用。
  app.get('/shield/assets/*', async (req, reply) => {
    const rel = (req.params as { '*': string })['*'];
    if (/^glyphs(\/|$)/i.test(rel)) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '没有这个文件' } });
    return sendStatic(settings.assetsDir, rel, req, reply, 'public, max-age=2592000', IMAGE_EXTS);
  });

  // ---------- 网站图标 ----------
  // 代理模式下，浏览器会向防护盾域名的根路径要 /favicon.ico（页面自己没声明图标的时候）。给它一个，免得控制台里多一条 404。
  app.get('/favicon.ico', async (req, reply) => sendStatic(settings.clientDir, 'favicon.png', req, reply, 'public, max-age=86400'));
  app.get('/favicon.png', async (req, reply) => sendStatic(settings.clientDir, 'favicon.png', req, reply, 'public, max-age=86400'));

  // ---------- 看看防护盾眼里的自己 ----------
  app.get('/cdn-cgi/trace', async (req, reply) => {
    const visitor = visitorFromRequest({ headers: req.headers as HeaderMap, rawHeaders: req.raw.rawHeaders, method: req.method, url: req.url ?? '/', socketAddress: req.raw.socket?.remoteAddress ?? null, trustedHops: settings.trustedHops }, svc.geo);
    reply.header('cache-control', 'no-store').type('text/plain; charset=utf-8');
    return [`ip=${visitor.ip ?? 'unknown'}`, `prefix=${visitor.prefix ?? 'unknown'}`, `ja3=${visitor.ja3 ?? 'unknown'}`, `loc=${visitor.country ?? 'unknown'}`, `asn=${visitor.asn ?? 'unknown'}`, `uag=${visitor.ua}`, `h=${req.headers.host ?? ''}`, `ts=${new Date().toISOString()}`, `shield=mshield`, ''].join('\n');
  });

  // ---------- 托管的挑战页 ----------
  await app.register(hostedRoutes);

  // ---------- 访客浏览器调用的接口 ----------
  await app.register(publicApiRoutes);

  // ---------- 整站代理 ----------
  await app.register(async (proxyApp) => {
    // 请求体原样转给源站：不解析、不缓冲、不改大小写。不带 parseAs 的写法拿到的是原始请求流。
    proxyApp.removeAllContentTypeParsers();
    proxyApp.addContentTypeParser('*', (_req, payload, done) => {
      done(null, payload);
    });
    proxyApp.route({
      url: '/s/:slug/*',
      method: [...PROXY_METHODS],
      schema: { params: ProxyParams },
      bodyLimit: 64 * 1024 * 1024,
      handler: async (req, reply) => handleProxy(svc, req, reply),
    });
    // 少了末尾斜杠的地址：补上再进来，这样页面里的相对链接才不会落到 /s/ 下面去。
    proxyApp.route({
      url: '/s/:slug',
      method: [...PROXY_METHODS],
      handler: async (req, reply) => reply.code(308).redirect(`/s/${encodeURIComponent((req.params as { slug: string }).slug)}/${req.raw.url?.includes('?') ? req.raw.url.slice(req.raw.url.indexOf('?')) : ''}`),
    });
  });
};

async function handleProxy(svc: ShieldServices, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { slug } = req.params as { slug: string };
  const rt = await svc.store.bySlug(slug);
  if (!rt) return reply.code(404).type('text/plain; charset=utf-8').send('M-Shield: 站点不存在或已下线。\n');
  // 被系统管理员暂停的站点：不识别、不记录、不回源，整站一律 403。
  if (rt.paused) return pausedSite(svc, req, reply, rt);
  if (!rt.origin) return reply.code(503).type('text/plain; charset=utf-8').send('M-Shield: 这个站点还没有配置源站。\n');

  // 原始地址去掉 /s/<slug> 前缀就是转给源站的部分。不能用它解码后的版本：查询串里的 %20 之类要原样保留。
  const raw = req.raw.url ?? '/';
  const cut = raw.indexOf('/', 4);
  if (cut < 0) {
    const q = raw.indexOf('?');
    return reply.code(308).redirect(q >= 0 ? `${raw.slice(0, q)}/${raw.slice(q)}` : `${raw}/`);
  }
  const rest = raw.slice(cut);
  const qi = rest.indexOf('?');
  const rawPath = qi >= 0 ? rest.slice(0, qi) : rest;
  const query = qi >= 0 ? rest.slice(qi + 1) : '';
  const origin = new URL(rt.origin.url);
  const pathWithQuery = `${rawPath}${query ? `?${query}` : ''}`;
  const target: Target = { origin, rawPath, query, pathWithQuery, url: new URL(`${origin.origin}${pathWithQuery}`) };
  if (!isForwardablePath(target.rawPath)) return reply.code(400).type('application/json; charset=utf-8').send(blockedBody('请求的路径不合法。'));

  const visitor = visitorFromRequest({ headers: req.headers as HeaderMap, rawHeaders: req.raw.rawHeaders, method: req.method, url: raw, socketAddress: req.raw.socket?.remoteAddress ?? null, trustedHops: svc.settings.trustedHops, path: target.rawPath, query: target.query }, svc.geo);
  const policy = rt.policy;

  // 预检请求、关闭的站点、标了「跳过检查」的路径或规则：不识别、不记录，直接回源。
  // skip 规则连令牌都不要求，所以在这里就放行，连速率计数都不加。
  const siteRule = req.method === 'OPTIONS' || policy.mode === 'off' ? null : matchSiteRules(rt, visitor);
  const pathHit = req.method === 'OPTIONS' || policy.mode === 'off' || siteRule?.action === 'skip' ? null : matchPathRule(rt, visitor);
  if (req.method === 'OPTIONS' || policy.mode === 'off' || siteRule?.action === 'skip' || pathHit?.rule.action === 'bypass') return forward(svc, req, reply, rt, visitor, target, {});

  const now = new Date();
  const nowSec = Math.floor(now.getTime() / 1000);

  // 路径规则自带的每分钟每 IP 上限。超了按它自己的动作处置（没写动作就是拒绝）；
  // 动作是 light/interactive/allow 时合成一条同动作的路径规则，交给下面的判定照常处理。
  // 观察模式不拦人（只记录），所以那里不检查也不计数。
  let rule = pathHit?.rule ?? null;
  if (pathHit && policy.mode !== 'observe') {
    let limited: Awaited<ReturnType<typeof checkPathRuleRate>> = null;
    try {
      limited = await checkPathRuleRate(svc.db, rt.site.id, visitor, pathHit, now);
    } catch (err) {
      // 和别的限速一样：计数表写不进去时不停服，宁可少拦。
      req.log.error({ err }, 'path rate counters unavailable, skipping path rate check');
    }
    if (limited?.exceeded) {
      const detail = `${pathHit.rule.match.type} ${pathHit.rule.match.value} 本分钟 ${limited.count} 次，上限 ${limited.limit}`;
      const action = limited.action;
      if (action === 'bypass') return forward(svc, req, reply, rt, visitor, target, {});
      if (action === 'block') {
        const status = 403;
        const step = blockedStep(MESSAGES.rateLimited, now);
        if (visitor.wantsHtml) {
          reply.headers({ ...pageHeaders(), 'retry-after': String(step.retryAfterSec) }).type('text/html; charset=utf-8').code(status);
          await reply.send(renderChallengePage({ sitekey: rt.site.site_key, step, appearance: policy.challenge.appearance, mode: 'proxy', api: '/shield/api/v1', returnMode: 'query', build: svc.settings.build }));
        } else {
          reply.header('retry-after', String(step.retryAfterSec)).code(status).send(blockedBody(step.message, step.retryAfterSec));
        }
        svc.recorder.record(rt.site.id, visitor, {
          mode: policy.mode,
          kind: 'request',
          method: visitor.method,
          path: target.rawPath,
          hasToken: false,
          action: 'block',
          reasons: ['R_RATE_PATH'],
          score: 100,
          status,
          trace: makeTrace([{ stage: 'rate', verdict: 'block', summary: detail }], [{ key: 'rate.path', weight: 100, hit: true, detail }]),
        });
        return;
      }
      rule = { ...pathHit.rule, action };
    }
  }

  const token = checkClearance(rt, visitor, req.cookies?.[CLEARANCE_COOKIE], nowSec);
  const tokenOk = token?.result.ok === true;
  const jti = token?.result.ok ? token.result.claims.jti : null;
  const keys = rateKeys(visitor, jti);
  let rate: JudgeOptions['rate'];
  try {
    const counts = await bumpRates(svc.db, rt.site.id, [keys.ip, keys.prefix, ...(keys.token ? [keys.token] : [])], now);
    rate = { ip: counts[keys.ip] ?? 0, prefix: counts[keys.prefix] ?? 0, token: keys.token ? (counts[keys.token] ?? 0) : null };
  } catch (err) {
    // 限速表写不进去时跳过速率检查，其它信号照常。宁可少拦，不能让整站不可用。
    req.log.error({ err }, 'rate counters unavailable, skipping rate checks');
  }
  const j = await judge(rt, visitor, { rate, token, rule, customRule: siteRule, mode: policy.mode }, svc.deps);
  const baseEvent = { mode: policy.mode, kind: 'request' as const, method: visitor.method, path: target.rawPath, hasToken: tokenOk, trace: makeTrace(j.stages, j.signals) };
  const tokenReasons = tokenOk && j.reasons.length === 0 ? ['R_TOKEN_VALID'] : j.reasons;

  if (policy.mode === 'observe') {
    return forward(svc, req, reply, rt, visitor, target, { event: { ...baseEvent, action: 'pass', wouldAction: j.action === 'allow' ? 'pass' : j.action, reasons: j.reasons.length > 0 ? j.reasons : ['R_LOW_RISK'], score: j.score } });
  }

  switch (j.action) {
    case 'pass':
    case 'allow': {
      // 快到期的令牌顺手换一个新的。身份不变，所以令牌预算不会因为续期而重置。
      if (tokenOk && j.tokenClaims && shouldRenew(j.tokenClaims, nowSec, policy.token.ttlMinutes * 60)) {
        const renewed = issueClearance(rt, visitor, j.tokenClaims.lvl, nowSec, { jti: j.tokenClaims.jti, orig: j.tokenClaims.orig ?? j.tokenClaims.iat });
        reply.setCookie(CLEARANCE_COOKIE, renewed.token, { path: `/s/${rt.site.slug}`, httpOnly: true, sameSite: 'lax', secure: svc.settings.cookieSecure, maxAge: Math.max(1, renewed.expiresAt - nowSec) });
      }
      return forward(svc, req, reply, rt, visitor, target, { event: { ...baseEvent, action: j.action, reasons: tokenReasons, score: j.score }, level: j.tokenClaims?.lvl ?? null });
    }
    case 'silent':
    case 'light':
    case 'interactive': {
      // 页面引用的图片、样式、脚本：令牌过期时页面上会有一堆破图。这类请求在风险很低时免验证放行，仍然计速率。
      if (j.action === 'silent' && visitor.subresource) {
        j.stages.push({ stage: 'challenge', verdict: 'skip', summary: '页面子资源，低风险，免验证放行' });
        return forward(svc, req, reply, rt, visitor, target, { event: { ...baseEvent, action: 'pass', reasons: ['R_LOW_RISK'], score: j.score, trace: makeTrace(j.stages, j.signals) } });
      }
      const { step } = stepFromAction(rt, svc.deps, visitor, j, now);
      const status = 403;
      if (visitor.wantsHtml) {
        reply.headers(pageHeaders()).type('text/html; charset=utf-8').code(status);
        await reply.send(renderChallengePage({ sitekey: rt.site.site_key, step, appearance: policy.challenge.appearance, mode: 'proxy', api: '/shield/api/v1', returnMode: 'query', build: svc.settings.build }));
      } else {
        reply.code(status).send(challengeRequiredBody(rt, j.level));
      }
      svc.recorder.record(rt.site.id, visitor, { ...baseEvent, action: j.action, reasons: j.reasons, score: j.score, status });
      return;
    }
    default: {
      const status = 403;
      const step = blockedStep(blockMessageFor(j.reasons), now);
      if (visitor.wantsHtml) {
        reply.headers({ ...pageHeaders(), 'retry-after': String(step.retryAfterSec) }).type('text/html; charset=utf-8').code(status);
        await reply.send(renderChallengePage({ sitekey: rt.site.site_key, step, appearance: policy.challenge.appearance, mode: 'proxy', api: '/shield/api/v1', returnMode: 'query', build: svc.settings.build }));
      } else {
        reply.header('retry-after', String(step.retryAfterSec)).code(status).send(blockedBody(step.message, step.retryAfterSec));
      }
      svc.recorder.record(rt.site.id, visitor, { ...baseEvent, action: 'block', reasons: j.reasons, score: j.score, status });
    }
  }
}

/**
 * 暂停的站点：整站一律 403。浏览器要网页就给一页说明（不带脚本，免得脚本再去调接口），其它请求给 JSON。
 * 不记事件：站点已经停了，没必要再为它攒数据。
 */
function pausedSite(svc: ShieldServices, req: FastifyRequest, reply: FastifyReply, rt: NonNullable<Awaited<ReturnType<SiteStore['bySlug']>>>): FastifyReply {
  const visitor = visitorFromRequest({ headers: req.headers as HeaderMap, rawHeaders: req.raw.rawHeaders, method: req.method, url: req.raw.url ?? '/', socketAddress: req.raw.socket?.remoteAddress ?? null, trustedHops: svc.settings.trustedHops }, svc.geo);
  if (visitor.wantsHtml) {
    reply.headers(pageHeaders()).type('text/html; charset=utf-8').code(403);
    return reply.send(
      renderChallengePage({
        sitekey: rt.site.site_key,
        step: { status: 'blocked', message: SITE_PAUSED_MESSAGE },
        appearance: rt.policy.challenge.appearance,
        mode: 'proxy',
        api: '/shield/api/v1',
        returnMode: 'query',
        build: svc.settings.build,
        plain: true,
        heading: '站点已被暂停',
      }),
    );
  }
  return reply.code(403).send({ error: { code: 'site-paused', message: SITE_PAUSED_MESSAGE } });
}

function blockMessageFor(reasons: string[]): string {
  if (reasons.includes('R_IP_BLOCKLIST') || reasons.includes('R_ASN_BLOCKLIST') || reasons.includes('R_RULE_MATCH')) return MESSAGES.blocklisted;
  if (reasons.includes('R_RATE_IP') || reasons.includes('R_RATE_PREFIX') || reasons.includes('R_TOKEN_BUDGET') || reasons.includes('R_RATE_PATH')) return MESSAGES.rateLimited;
  if (reasons.includes('R_SCORE_BLOCK')) return MESSAGES.automation;
  return MESSAGES.policy;
}

interface ForwardOptions {
  event?: EventInput;
  /** 通行令牌的验证等级，告诉源站这次请求是凭什么放进来的。 */
  level?: string | null;
}

/** 在判定过程后面再补一步。事件是放完响应才记的，所以回源这一步是最后加上去的。 */
function withStage(trace: EventInput['trace'], stage: { stage: string; verdict: 'pass' | 'fail' | 'challenge' | 'block' | 'skip'; summary?: string }): Trace | undefined {
  if (!trace) return undefined;
  return { ...trace, stages: [...trace.stages, stage] };
}

/** 回源并把响应流回去。有事件要记时，等响应传完再记，这样能带上状态码和字节数。 */
async function forward(svc: ShieldServices, req: FastifyRequest, reply: FastifyReply, rt: NonNullable<Awaited<ReturnType<SiteStore['bySlug']>>>, visitor: ReturnType<typeof visitorFromRequest>, target: Target, opts: ForwardOptions): Promise<void> {
  const { settings } = svc;
  if (!rt.origin) return reply.code(503).type('text/plain; charset=utf-8').send('M-Shield: 这个站点还没有配置源站。\n');
  const nowSec = Math.floor(Date.now() / 1000);
  const body = req.body instanceof Readable ? req.body : null;
  const headers = buildOriginHeaders(req, { origin: target.origin, originKey: rt.originKey, originKeyId: rt.origin.key_id, siteKey: rt.site.site_key, clientIp: visitor.ip, level: opts.level ?? null, pathWithQuery: target.pathWithQuery, now: nowSec });
  let res;
  try {
    res = await requestOrigin(target.url, { method: req.method, headers, body, headersTimeoutMs: settings.originHeadersTimeoutMs, bodyIdleMs: settings.originBodyIdleMs });
  } catch (err) {
    // 访客自己断开的，不用再回什么。
    if (err instanceof OriginError && err.kind === 'aborted') return;
    // 真正的原因写进日志，也记进事件：线上看不到进程日志时，控制台的事件详情里也能查到。
    const reason = describeOriginError(err);
    req.log.warn({ err, siteId: rt.site.id, origin: target.origin.host, reason }, 'origin request failed');
    const failed = sendOriginError(reply, err);
    if (opts.event) svc.recorder.record(rt.site.id, visitor, { ...opts.event, status: failed.status, bytes: 0, trace: withStage(opts.event.trace, { stage: 'origin', verdict: 'fail', summary: reason }) });
    return;
  }
  const status = res.statusCode ?? 502;
  if (status === 101) {
    // 不做 WebSocket 之类的协议升级。
    res.destroy();
    reply.header('cache-control', 'no-store').code(502).type('text/plain; charset=utf-8').send('M-Shield: 这个入口不支持协议升级。\n');
    if (opts.event) svc.recorder.record(rt.site.id, visitor, { ...opts.event, status: 502, bytes: 0, trace: withStage(opts.event.trace, { stage: 'origin', verdict: 'fail', summary: '源站要求升级协议，不支持' }) });
    return;
  }
  reply.code(status).headers(buildClientHeaders(res));
  let bytes = Number(res.headers['content-length'] ?? 0) || 0;
  let recorded = false;
  const record = (): void => {
    if (recorded || !opts.event) return;
    recorded = true;
    svc.recorder.record(rt.site.id, visitor, {
      ...opts.event,
      status,
      bytes,
      trace: withStage(opts.event.trace, { stage: 'origin', verdict: status >= 400 ? 'fail' : 'pass', summary: `源站返回 ${status}${bytes ? `，${Math.round(bytes / 1024)} KB` : ''}` }),
    });
  };
  if (req.method === 'HEAD') {
    res.resume();
    await reply.send();
    record();
    return;
  }
  if (opts.event && bytes === 0) res.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
  });
  res.on('end', record);
  res.on('close', record);
  await reply.send(res);
}

export type { PageConfig };
