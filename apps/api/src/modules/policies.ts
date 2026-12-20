import type { ImpactDto, PolicyDocument, PolicyStateDto, PolicyVersionDto, SavePolicyBody } from '@mshield/protocol';
import { normalizePolicyDocument, validatePolicyDocument } from '@mshield/protocol';
import type { Db, Queryable } from '../db/db';
import { audit } from '../lib/audit';
import { invalid, notFound } from '../lib/errors';
import type { SiteRow } from './sites';
import type { UserRow } from './auth';

export interface PolicyStateRow {
  active_version: number;
  expires_at: Date | null;
  revert_to_version: number | null;
}

interface PolicyVersionRow {
  version: number;
  note: string | null;
  created_at: Date;
  created_by: string | null;
  created_by_email: string | null;
  document: Partial<PolicyDocument>;
}

/**
 * 读出当前生效的版本号。临时策略到期后，在这一步自动回退到上一个版本。
 * 回退用一条带条件的 UPDATE 完成，多个实例同时调用也不会出错。
 */
export async function resolvePolicyState(db: Queryable, siteId: string): Promise<PolicyStateRow> {
  await db.query(
    `UPDATE site_policy_state
     SET active_version = revert_to_version, revert_to_version = NULL, expires_at = NULL, updated_at = now()
     WHERE site_id = $1 AND expires_at IS NOT NULL AND expires_at <= now()`,
    [siteId],
  );
  const { rows } = await db.query<PolicyStateRow>('SELECT active_version, expires_at, revert_to_version FROM site_policy_state WHERE site_id = $1', [siteId]);
  const row = rows[0];
  if (!row) throw notFound('站点策略');
  return row;
}

/** 当前生效的版本号和策略文档。防护盾和网关配置用它。 */
export async function effectivePolicy(db: Queryable, siteId: string): Promise<{ version: number; document: PolicyDocument }> {
  const state = await resolvePolicyState(db, siteId);
  const { rows } = await db.query<{ document: unknown }>('SELECT document FROM policy_versions WHERE site_id = $1 AND version = $2', [siteId, state.active_version]);
  const row = rows[0];
  if (!row) throw notFound('策略版本');
  return { version: state.active_version, document: normalizePolicyDocument(row.document as Partial<PolicyDocument>) };
}

export async function getPolicyState(db: Queryable, siteId: string): Promise<PolicyStateDto> {
  const state = await resolvePolicyState(db, siteId);
  const { rows } = await db.query<PolicyVersionRow>(
    `SELECT v.version, v.note, v.created_at, v.created_by, v.document, u.email AS created_by_email
     FROM policy_versions v LEFT JOIN users u ON u.id = v.created_by
     WHERE v.site_id = $1 AND v.version = $2`,
    [siteId, state.active_version],
  );
  const v = rows[0];
  if (!v) throw notFound('策略版本');
  const document = normalizePolicyDocument(v.document);
  const temporary = state.expires_at !== null;
  return {
    siteId,
    activeVersion: state.active_version,
    revertToVersion: state.revert_to_version,
    expiresAt: state.expires_at ? state.expires_at.toISOString() : null,
    effective: document,
    current: {
      version: v.version,
      note: v.note,
      createdAt: v.created_at.toISOString(),
      createdByEmail: v.created_by_email,
      document,
      temporary,
      expiresAt: state.expires_at ? state.expires_at.toISOString() : null,
    },
  };
}

/**
 * 保存为新版本。传了将来时间的 expiresAt 就是临时策略：到期后自动回到保存前的版本。
 * 不传 expiresAt 表示长期生效，同时清掉可能还在生效的临时策略。
 */
export async function savePolicy(db: Db, site: SiteRow, user: Pick<UserRow, 'id'>, body: SavePolicyBody): Promise<PolicyStateDto> {
  const errors = validatePolicyDocument(body.document);
  if (errors.length > 0) throw invalid('策略不合法', errors);
  const expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
  if (expiresAt && expiresAt.getTime() <= Date.now()) throw invalid('临时策略的到期时间必须晚于现在');
  const note = body.note?.trim() || null;

  await db.transaction(async (tx) => {
    const { rows: locked } = await tx.query<PolicyStateRow>('SELECT active_version, expires_at, revert_to_version FROM site_policy_state WHERE site_id = $1 FOR UPDATE', [site.id]);
    const current = locked[0];
    if (!current) throw notFound('站点策略');
    const { rows: next } = await tx.query<{ version: number }>('SELECT COALESCE(MAX(version), 0) + 1 AS version FROM policy_versions WHERE site_id = $1', [site.id]);
    const version = next[0]?.version ?? 1;
    await tx.query('INSERT INTO policy_versions (site_id, version, document, note, created_by, created_at) VALUES ($1, $2, $3::jsonb, $4, $5, now())', [
      site.id,
      version,
      JSON.stringify(body.document),
      note,
      user.id,
    ]);
    await tx.query(
      'UPDATE site_policy_state SET active_version = $2, expires_at = $3, revert_to_version = $4, updated_at = now() WHERE site_id = $1',
      [site.id, version, expiresAt, expiresAt ? current.active_version : null],
    );
    await audit(tx, {
      accountId: site.account_id,
      userId: user.id,
      siteId: site.id,
      action: 'policy.save',
      target: `v${version}`,
      meta: { previousVersion: current.active_version, mode: body.document.mode, note, expiresAt: expiresAt ? expiresAt.toISOString() : null },
    });
  });

  return getPolicyState(db, site.id);
}

/** 回退到某个历史版本。做法是用旧文档再存一个新版本，历史保持线性、可追溯。 */
export async function rollbackPolicy(db: Db, site: SiteRow, user: Pick<UserRow, 'id'>, targetVersion: number, note?: string): Promise<PolicyStateDto> {
  const { rows } = await db.query<{ document: unknown }>('SELECT document FROM policy_versions WHERE site_id = $1 AND version = $2', [site.id, targetVersion]);
  const target = rows[0];
  if (!target) throw notFound('策略版本');
  return savePolicy(db, site, user, { document: normalizePolicyDocument(target.document as Partial<PolicyDocument>), note: note?.trim() || `回退到 v${targetVersion}` });
}

export async function listPolicyVersions(db: Queryable, siteId: string, limit = 100): Promise<PolicyVersionDto[]> {
  const state = await resolvePolicyState(db, siteId);
  const { rows } = await db.query<PolicyVersionRow>(
    `SELECT v.version, v.note, v.created_at, v.created_by, v.document, u.email AS created_by_email
     FROM policy_versions v LEFT JOIN users u ON u.id = v.created_by
     WHERE v.site_id = $1 ORDER BY v.version DESC LIMIT $2`,
    [siteId, limit],
  );
  return rows.map((v) => ({
    version: v.version,
    note: v.note,
    createdAt: v.created_at.toISOString(),
    createdByEmail: v.created_by_email,
    document: normalizePolicyDocument(v.document),
    temporary: v.version === state.active_version && state.expires_at !== null,
    expiresAt: v.version === state.active_version && state.expires_at ? state.expires_at.toISOString() : null,
  }));
}

/** 观察模式的影响预览：过去 hours 小时的流量，如果开启防护会被怎么处置。 */
export async function getImpact(db: Queryable, siteId: string, hours: number): Promise<ImpactDto> {
  const { rows } = await db.query<{ total: string; silent: string; light: string; interactive: string; block: string; humans: string }>(
    `SELECT
       COUNT(*) AS total,
       COUNT(*) FILTER (WHERE would_action = 'silent') AS silent,
       COUNT(*) FILTER (WHERE would_action = 'light') AS light,
       COUNT(*) FILTER (WHERE would_action = 'interactive') AS interactive,
       COUNT(*) FILTER (WHERE would_action = 'block') AS block,
       COUNT(DISTINCT e.ip) FILTER (
         WHERE would_action IN ('interactive', 'block') AND e.ip <> '' AND EXISTS (
           SELECT 1 FROM events p
           WHERE p.site_id = e.site_id AND p.kind = 'challenge' AND p.challenge_outcome = 'passed'
             AND p.ip = e.ip AND p.ts >= now() - interval '7 days'
         )
       ) AS humans
     FROM events e
     WHERE e.site_id = $1 AND e.kind = 'request' AND e.ts >= now() - make_interval(hours => $2)`,
    [siteId, Math.floor(hours)],
  );
  const r = rows[0];
  return {
    windowHours: Math.floor(hours),
    totalRequests: Number(r?.total ?? 0),
    wouldSilent: Number(r?.silent ?? 0),
    wouldLight: Number(r?.light ?? 0),
    wouldInteractive: Number(r?.interactive ?? 0),
    wouldBlock: Number(r?.block ?? 0),
    knownHumanAffected: Number(r?.humans ?? 0),
  };
}
