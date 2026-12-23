import { randomBytes } from 'node:crypto';
import type { CreateSiteBody, CreateSiteResult, OriginDto, SiteDto, SiteMode, UpdateSiteBody } from '@mshield/protocol';
import { defaultPolicyDocument } from '@mshield/protocol';
import type { Db, Queryable } from '../db/db';
import type { Config } from '../config';
import { audit, isUniqueViolation } from '../lib/audit';
import { AppError, conflict, invalid, notFound } from '../lib/errors';
import { newId } from '../lib/ids';
import { getPlatformSettings } from './platform';
import { getOrigin, insertOrigin, prepareOrigin, toOriginDto, updateOriginRow, type OriginRow, type PreparedOrigin } from './origins';
import { createSiteSecrets, newKeyId } from './secrets';

export interface SiteRow {
  id: string;
  account_id: string;
  name: string;
  /** 整站防护的访问路径是 /s/<slug>/…，全局唯一。 */
  slug: string;
  /** 公开标识，嵌在网页里。 */
  site_key: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  /** 被系统管理员暂停的时间。暂停期间防护盾把它当作「没有开启防护」。null 表示正常。 */
  paused_at: Date | null;
  /** 攻击告警的接收邮箱。null 表示不发告警。 */
  alert_email: string | null;
}

export interface SiteWithState extends SiteRow {
  hostnames: string[];
  active_version: number;
  expires_at: Date | null;
  revert_to_version: number | null;
}

/** 这个站点现在是不是被系统管理员暂停着。 */
export function isSitePaused(site: Pick<SiteRow, 'paused_at'>): boolean {
  return site.paused_at !== null;
}

const SITE_SELECT = `
  SELECT s.id, s.account_id, s.name, s.slug, s.site_key, s.created_at, s.updated_at, s.deleted_at, s.paused_at, s.alert_email,
         ARRAY(SELECT h.hostname FROM site_hostnames h WHERE h.site_id = s.id ORDER BY h.hostname)::text[] AS hostnames,
         ps.active_version, ps.expires_at, ps.revert_to_version
  FROM sites s
  LEFT JOIN site_policy_state ps ON ps.site_id = s.id`;

export async function listSites(db: Queryable, accountId: string): Promise<SiteWithState[]> {
  const { rows } = await db.query<SiteWithState>(`${SITE_SELECT} WHERE s.account_id = $1 AND s.deleted_at IS NULL ORDER BY s.created_at DESC`, [accountId]);
  return rows;
}

/** 按账号取站点。不是这个账号的站点一律当作不存在，不泄露它是否真的存在。 */
export async function getSite(db: Queryable, accountId: string, siteId: string): Promise<SiteWithState> {
  const { rows } = await db.query<SiteWithState>(`${SITE_SELECT} WHERE s.id = $1 AND s.account_id = $2 AND s.deleted_at IS NULL`, [siteId, accountId]);
  const row = rows[0];
  if (!row) throw notFound('站点');
  return row;
}

/** 供防护盾和内部接口使用：不按账号过滤。 */
export async function getSiteInternal(db: Queryable, siteId: string): Promise<SiteWithState | null> {
  const { rows } = await db.query<SiteWithState>(`${SITE_SELECT} WHERE s.id = $1 AND s.deleted_at IS NULL`, [siteId]);
  return rows[0] ?? null;
}

/** 按公开标识找站点。访客的浏览器只带 siteKey。 */
export async function getSiteByKey(db: Queryable, siteKey: string): Promise<SiteWithState | null> {
  if (!/^sk_[0-9a-f]{8,40}$/.test(siteKey)) return null;
  const { rows } = await db.query<SiteWithState>(`${SITE_SELECT} WHERE s.site_key = $1 AND s.deleted_at IS NULL`, [siteKey]);
  return rows[0] ?? null;
}

/** 按整站防护的路径短名找站点。 */
export async function getSiteBySlug(db: Queryable, slug: string): Promise<SiteWithState | null> {
  if (!/^[a-z0-9](?:[a-z0-9-]{1,30})?[a-z0-9]$/.test(slug)) return null;
  const { rows } = await db.query<SiteWithState>(`${SITE_SELECT} WHERE s.slug = $1 AND s.deleted_at IS NULL`, [slug]);
  return rows[0] ?? null;
}

export async function listAllSites(db: Queryable, opts: { includePaused?: boolean } = {}): Promise<SiteWithState[]> {
  const { rows } = await db.query<SiteWithState>(`${SITE_SELECT} WHERE s.deleted_at IS NULL${opts.includePaused ? '' : ' AND s.paused_at IS NULL'} ORDER BY s.id`);
  return rows;
}

// ---------- 站点数量上限 ----------

/** 这个用户最多能建几个站点：自己身上设了的值优先，没设就用平台默认。 */
export async function effectiveSiteLimit(db: Queryable, userId: string): Promise<number> {
  const { rows } = await db.query<{ site_limit: number | null }>('SELECT site_limit FROM users WHERE id = $1', [userId]);
  const own = rows[0]?.site_limit ?? null;
  return own ?? (await getPlatformSettings(db)).defaultSiteLimit;
}

export async function countAccountSites(db: Queryable, accountId: string): Promise<number> {
  const { rows } = await db.query<{ n: string }>('SELECT COUNT(*) AS n FROM sites WHERE account_id = $1 AND deleted_at IS NULL', [accountId]);
  return Number(rows[0]?.n ?? 0);
}

/** 账号下还没删除的站点数到了上限就抛 403。删掉的站点不占名额。系统管理员不设上限（他本来就能给自己建任意多）。 */
export async function assertSiteLimit(db: Queryable, accountId: string, userId: string): Promise<void> {
  const { rows } = await db.query<{ system_role: string | null }>('SELECT system_role FROM users WHERE id = $1', [userId]);
  if (rows[0]?.system_role === 'admin') return;
  const limit = await effectiveSiteLimit(db, userId);
  const count = await countAccountSites(db, accountId);
  if (count >= limit) throw new AppError(403, 'SITE_LIMIT_REACHED', `站点数量已达上限（${limit} 个）。如需更多站点，请联系管理员。`, { limit, count });
}

export function toSiteDto(site: SiteWithState, origin: OriginDto | null, mode: SiteMode): SiteDto {
  return {
    id: site.id,
    name: site.name,
    hostnames: site.hostnames,
    mode,
    origin,
    siteKey: site.site_key,
    slug: site.slug,
    policyVersion: site.active_version,
    policyExpiresAt: site.expires_at ? site.expires_at.toISOString() : null,
    paused: site.paused_at != null,
    alertEmail: site.alert_email,
    createdAt: site.created_at.toISOString(),
    updatedAt: site.updated_at.toISOString(),
  };
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 告警邮箱规范化：去空格、空串当没填（null）、形状不对直接报错。 */
export function normalizeAlertEmail(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const email = value.trim();
  if (!email) return null;
  if (email.length > 254 || !EMAIL_SHAPE.test(email)) throw invalid('告警邮箱格式不对', { alertEmail: value });
  return email;
}

function normalizeHostnames(hostnames: string[]): string[] {
  const out: string[] = [];
  for (const h of hostnames) {
    const value = h.trim().toLowerCase();
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

async function assertNameFree(tx: Queryable, accountId: string, name: string, excludeSiteId?: string): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM sites WHERE account_id = $1 AND name = $2 AND deleted_at IS NULL AND ($3::text IS NULL OR id <> $3)`,
    [accountId, name, excludeSiteId ?? null],
  );
  if (rows.length > 0) throw conflict('SITE_NAME_TAKEN', `已经有叫「${name}」的站点`);
}

async function assertSlugFree(tx: Queryable, slug: string, excludeSiteId?: string): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM sites WHERE slug = $1 AND deleted_at IS NULL AND ($2::text IS NULL OR id <> $2)`,
    [slug, excludeSiteId ?? null],
  );
  if (rows.length > 0) throw conflict('SLUG_TAKEN', `路径短名「${slug}」已经被别的站点占用`);
}

async function replaceHostnames(tx: Queryable, siteId: string, hostnames: string[]): Promise<void> {
  try {
    await tx.query('DELETE FROM site_hostnames WHERE site_id = $1', [siteId]);
    for (const hostname of hostnames) {
      await tx.query('INSERT INTO site_hostnames (hostname, site_id) VALUES ($1, $2)', [hostname, siteId]);
    }
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('HOSTNAME_TAKEN', '这个主机名已经被别的站点占用', { hostnames });
    throw err;
  }
}

export interface CreateSiteDeps {
  db: Db;
  config: Pick<Config, 'masterKey' | 'allowPrivateOrigins'>;
  accountId: string;
  userId: string;
  body: CreateSiteBody;
}

export async function createSite(deps: CreateSiteDeps): Promise<CreateSiteResult> {
  const { db, config, accountId, userId } = deps;
  const name = deps.body.name.trim();
  const hostnames = normalizeHostnames(deps.body.hostnames);
  if (!hostnames.length) throw invalid('至少要填一个主机名');
  // 名额不够就别往下走了：解析源站域名要走网络，不让超额的请求白占。
  await assertSiteLimit(db, accountId, userId);
  // 域名解析在事务外做，不占着连接。
  const origin: PreparedOrigin | null = deps.body.origin ? await prepareOrigin(deps.body.origin, config) : null;

  return db.transaction(async (tx) => {
    // 锁住账号行，让同一个账号的建站串行执行：名额的检查和写入之间不能被另一个建站请求插进来。
    await tx.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
    await assertSiteLimit(tx, accountId, userId);
    await assertNameFree(tx, accountId, name);
    const siteId = newId('site');
    const siteKey = `sk_${randomBytes(10).toString('hex')}`;
    const slug = deps.body.slug ?? `s${randomBytes(5).toString('hex')}`;
    await assertSlugFree(tx, slug);
    await tx.query('INSERT INTO sites (id, account_id, name, slug, site_key, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, now(), now())', [siteId, accountId, name, slug, siteKey]);
    await replaceHostnames(tx, siteId, hostnames);
    const document = defaultPolicyDocument(deps.body.initialMode ?? 'observe');
    await tx.query('INSERT INTO policy_versions (site_id, version, document, note, created_by, created_at) VALUES ($1, 1, $2::jsonb, $3, $4, now())', [
      siteId,
      JSON.stringify(document),
      '建站时的初始策略',
      userId,
    ]);
    await tx.query('INSERT INTO site_policy_state (site_id, active_version, updated_at) VALUES ($1, 1, now())', [siteId]);
    const secrets = await createSiteSecrets(tx, config.masterKey, siteId);
    let originRow: OriginRow | null = null;
    if (origin) {
      originRow = await insertOrigin(tx, siteId, origin, newKeyId());
    }
    await audit(tx, { accountId, userId, siteId, action: 'site.create', target: siteId, meta: { name, slug, hostnames, origin } });
    const site: SiteWithState = {
      id: siteId,
      account_id: accountId,
      name,
      slug,
      site_key: siteKey,
      created_at: new Date(),
      updated_at: new Date(),
      deleted_at: null,
      paused_at: null,
      alert_email: null,
      hostnames,
      active_version: 1,
      expires_at: null,
      revert_to_version: null,
    };
    return {
      site: toSiteDto(site, toOriginDto(originRow), document.mode),
      secret: { keyId: secrets.keyIds.token, secret: secrets.values.token },
      ...(originRow ? { originSecret: { keyId: originRow.key_id, secret: secrets.values.origin } } : {}),
    };
  });
}

export async function updateSite(deps: { db: Db; accountId: string; userId: string; site: SiteWithState; body: UpdateSiteBody }): Promise<void> {
  const { db, accountId, userId, site } = deps;
  const name = deps.body.name?.trim();
  const hostnames = deps.body.hostnames ? normalizeHostnames(deps.body.hostnames) : undefined;
  const slug = deps.body.slug?.trim();
  // undefined 表示不改；null 或空串表示关掉告警。
  const alertEmail = normalizeAlertEmail(deps.body.alertEmail);
  if (hostnames && hostnames.length === 0) throw invalid('至少要填一个主机名');
  await db.transaction(async (tx) => {
    if (name && name !== site.name) await assertNameFree(tx, accountId, name, site.id);
    if (slug && slug !== site.slug) await assertSlugFree(tx, slug, site.id);
    if (hostnames) await replaceHostnames(tx, site.id, hostnames);
    await tx.query('UPDATE sites SET name = COALESCE($2, name), slug = COALESCE($3, slug), alert_email = CASE WHEN $4::boolean THEN $5 ELSE alert_email END, updated_at = now() WHERE id = $1', [
      site.id,
      name ?? null,
      slug ?? null,
      alertEmail !== undefined,
      alertEmail ?? null,
    ]);
    await audit(tx, { accountId, userId, siteId: site.id, action: 'site.update', target: site.id, meta: { name, hostnames, slug, alertEmail } });
  });
}

/**
 * 删除站点：软删除。站点行、策略版本、事件都留着以备审计，但对外的所有查询都不再返回它。
 * slug 随即释放，别的站点可以马上用；siteKey 永不复用，旧网页里残留的 siteKey 不会再指向任何站点。
 */
export async function deleteSite(db: Db, site: SiteRow, userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const { rowCount } = await tx.query('UPDATE sites SET deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL', [site.id]);
    if (rowCount === 0) throw notFound('站点');
    await tx.query('DELETE FROM site_hostnames WHERE site_id = $1', [site.id]);
    await audit(tx, { accountId: site.account_id, userId, siteId: site.id, action: 'site.delete', target: site.id, meta: { name: site.name } });
  });
}

export async function getSiteOrigin(db: Queryable, siteId: string) {
  return getOrigin(db, siteId);
}
