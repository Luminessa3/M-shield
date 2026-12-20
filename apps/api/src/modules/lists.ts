import type { CreateListEntryBody, ListEntriesDto, ListEntryDto } from '@mshield/protocol';
import type { Db, Queryable } from '../db/db';
import { audit } from '../lib/audit';
import { invalid, notFound } from '../lib/errors';
import { normalizeAsn, normalizeCidr, normalizeIp } from '../lib/ip';
import { newId } from '../lib/ids';
import type { SiteRow } from './sites';
import type { UserRow } from './auth';

export interface ListEntryRow {
  id: string;
  site_id: string;
  action: 'block' | 'allow';
  selector_type: 'ip' | 'cidr' | 'asn' | 'ja3';
  selector_value: string;
  note: string | null;
  expires_at: Date | null;
  revoked_at: Date | null;
  created_by: string | null;
  created_by_email: string | null;
  created_at: Date;
}

const LIST_SELECT = `
  SELECT l.id, l.site_id, l.action, l.selector_type, l.selector_value, l.note, l.expires_at, l.revoked_at, l.created_by, l.created_at,
         u.email AS created_by_email
  FROM list_entries l LEFT JOIN users u ON u.id = l.created_by`;

export function toListEntryDto(row: ListEntryRow): ListEntryDto {
  return {
    id: row.id,
    siteId: row.site_id,
    action: row.action,
    selectorType: row.selector_type,
    selectorValue: row.selector_value,
    note: row.note,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
    createdByEmail: row.created_by_email,
  };
}

const ACTIVE = "l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > now())";

export async function listEntries(db: Queryable, siteId: string): Promise<ListEntriesDto> {
  const active = await db.query<ListEntryRow>(`${LIST_SELECT} WHERE l.site_id = $1 AND ${ACTIVE} ORDER BY l.created_at DESC`, [siteId]);
  const history = await db.query<ListEntryRow>(
    `${LIST_SELECT} WHERE l.site_id = $1 AND NOT (${ACTIVE}) ORDER BY l.created_at DESC LIMIT 100`,
    [siteId],
  );
  return { active: active.rows.map(toListEntryDto), history: history.rows.map(toListEntryDto) };
}

/** 当前有效的名单，供网关配置使用。 */
export async function activeListEntries(db: Queryable, siteId: string): Promise<ListEntryDto[]> {
  const { rows } = await db.query<ListEntryRow>(`${LIST_SELECT} WHERE l.site_id = $1 AND ${ACTIVE} ORDER BY l.created_at DESC`, [siteId]);
  return rows.map(toListEntryDto);
}

function normalizeSelector(type: 'ip' | 'cidr' | 'asn' | 'ja3', value: string): string {
  const trimmed = value.trim();
  if (type === 'ip') {
    const ip = normalizeIp(trimmed);
    if (!ip) throw invalid('IP 地址格式不对', { value });
    return ip;
  }
  if (type === 'cidr') {
    const cidr = normalizeCidr(trimmed);
    if (!cidr) throw invalid('网段格式不对，应形如 203.0.113.0/24', { value });
    return cidr;
  }
  if (type === 'ja3') {
    const ja3 = trimmed.toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(ja3)) throw invalid('JA3 指纹应是 32 位十六进制', { value });
    return ja3;
  }
  const asn = normalizeAsn(trimmed);
  if (!asn) throw invalid('ASN 格式不对，应形如 AS4134', { value });
  return asn;
}

export async function createListEntry(db: Db, site: SiteRow, user: Pick<UserRow, 'id'>, body: CreateListEntryBody): Promise<ListEntryDto> {
  const selectorValue = normalizeSelector(body.selectorType, body.selectorValue);
  const expiresAt = body.ttlMinutes ? new Date(Date.now() + body.ttlMinutes * 60_000) : null;
  const id = newId('le');
  return db.transaction(async (tx) => {
    const { rows } = await tx.query<ListEntryRow>(
      `INSERT INTO list_entries (id, site_id, action, selector_type, selector_value, note, expires_at, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now()) RETURNING id`,
      [id, site.id, body.action, body.selectorType, selectorValue, body.note?.trim() || null, expiresAt, user.id],
    );
    await audit(tx, {
      accountId: site.account_id,
      userId: user.id,
      siteId: site.id,
      action: 'list.create',
      target: id,
      meta: { action: body.action, selectorType: body.selectorType, selectorValue, ttlMinutes: body.ttlMinutes ?? null, note: body.note ?? null },
    });
    const fresh = await tx.query<ListEntryRow>(`${LIST_SELECT} WHERE l.id = $1`, [rows[0]?.id ?? id]);
    const row = fresh.rows[0];
    if (!row) throw new Error('创建名单条目失败');
    return toListEntryDto(row);
  });
}

export async function revokeListEntry(db: Db, site: SiteRow, user: Pick<UserRow, 'id'>, id: string): Promise<ListEntryDto> {
  return db.transaction(async (tx) => {
    const { rows } = await tx.query<ListEntryRow>(`${LIST_SELECT} WHERE l.id = $1 AND l.site_id = $2`, [id, site.id]);
    const row = rows[0];
    if (!row) throw notFound('名单条目');
    if (!row.revoked_at) {
      await tx.query('UPDATE list_entries SET revoked_at = now() WHERE id = $1', [id]);
      await audit(tx, { accountId: site.account_id, userId: user.id, siteId: site.id, action: 'list.revoke', target: id, meta: { selector: row.selector_value } });
    }
    const fresh = await tx.query<ListEntryRow>(`${LIST_SELECT} WHERE l.id = $1`, [id]);
    const updated = fresh.rows[0];
    if (!updated) throw new Error('撤销名单条目失败');
    return toListEntryDto(updated);
  });
}
