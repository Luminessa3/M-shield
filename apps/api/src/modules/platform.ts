import type { Db, Queryable } from '../db/db';
import { randomBytes } from 'node:crypto';
import { invalid } from '../lib/errors';

/**
 * 平台设置：开放注册、邀请码、默认站点上限。存在 platform_settings 表里，一行一项，值是 JSON。
 * 不做缓存：用到它的只有注册、发验证码、建站这几条本来就限了速的路径，每次读一次库的代价可以接受，
 * 换来的是管理员改完立刻生效，不用操心多实例之间的缓存失效。
 */

export interface PlatformSettings {
  registrationOpen: boolean;
  inviteRequired: boolean;
  inviteCode: string | null;
  defaultSiteLimit: number;
}

export const DEFAULT_SITE_LIMIT = 10;
/** defaultSiteLimit 允许的范围，和协议里 AdminSettingsDto 的范围一致。 */
export const SITE_LIMIT_RANGE = { min: 1, max: 1000 } as const;

const KEYS = ['registration_open', 'invite_required', 'invite_code', 'default_site_limit'] as const;

export async function getPlatformSettings(db: Queryable): Promise<PlatformSettings> {
  const { rows } = await db.query<{ key: string; value: unknown }>('SELECT key, value FROM platform_settings WHERE key = ANY($1::text[])', [[...KEYS]]);
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const limit = byKey.get('default_site_limit');
  return {
    registrationOpen: byKey.get('registration_open') === true,
    inviteRequired: byKey.get('invite_required') === true,
    inviteCode: typeof byKey.get('invite_code') === 'string' ? (byKey.get('invite_code') as string) : null,
    // 库里的值被手工改坏时退回默认，别让建站整个挂掉。
    defaultSiteLimit: clampLimit(limit),
  };
}

function clampLimit(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) ? Math.min(SITE_LIMIT_RANGE.max, Math.max(SITE_LIMIT_RANGE.min, value)) : DEFAULT_SITE_LIMIT;
}

/** 邀请码的格式：xxxx-xxxx-xxxx（十六进制，小写），和迁移里初始化的那个一致。好念、好抄，不会和 0/O、1/l 较劲。 */
export function newInviteCode(): string {
  return randomBytes(6).toString('hex').match(/.{4}/g)?.join('-') ?? randomBytes(6).toString('hex');
}

function sameInviteCode(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * 注册的准入检查：没开放注册就一律不行；要求邀请码时，邀请码必须对得上。
 * 返回 null 表示可以注册。发验证码和正式注册都先过这一关，没资格注册的人不给发信。
 */
export async function checkRegistrationGate(db: Queryable, inviteCode: string | undefined): Promise<null | 'REGISTRATION_CLOSED' | 'INVITE_CODE_INVALID'> {
  const settings = await getPlatformSettings(db);
  if (!settings.registrationOpen) return 'REGISTRATION_CLOSED';
  if (settings.inviteRequired) {
    if (!settings.inviteCode || inviteCode === undefined || !sameInviteCode(inviteCode, settings.inviteCode)) return 'INVITE_CODE_INVALID';
  }
  return null;
}

export interface PlatformSettingsPatch {
  registrationOpen: boolean;
  inviteRequired: boolean;
  defaultSiteLimit: number;
  /** true：生成一个新的邀请码，旧的立刻作废。 */
  rotateInviteCode: boolean;
}

/** 最终要写进库的四项。 */
export interface PlatformSettingsValues {
  registrationOpen: boolean;
  inviteRequired: boolean;
  defaultSiteLimit: number;
  inviteCode: string;
}

/** 校验补丁并算出最终要写的值（包括要不要换邀请码）。不写库。 */
export async function resolvePlatformSettings(db: Queryable, patch: PlatformSettingsPatch): Promise<PlatformSettingsValues> {
  if (!Number.isInteger(patch.defaultSiteLimit) || patch.defaultSiteLimit < SITE_LIMIT_RANGE.min || patch.defaultSiteLimit > SITE_LIMIT_RANGE.max) {
    throw invalid(`默认站点上限必须是 ${SITE_LIMIT_RANGE.min} 到 ${SITE_LIMIT_RANGE.max} 之间的整数`);
  }
  const current = patch.rotateInviteCode ? null : (await getPlatformSettings(db)).inviteCode;
  return {
    registrationOpen: patch.registrationOpen,
    inviteRequired: patch.inviteRequired,
    defaultSiteLimit: patch.defaultSiteLimit,
    inviteCode: current ?? newInviteCode(),
  };
}

/**
 * 把四项设置写进库。传事务里的 tx 时，它和调用方自己的写入（比如审计记录）同生共死。
 * 库里从来没有邀请码时（老库被手工改过）顺手补一个，免得「需要邀请码」开着却没有码可用。
 */
export async function writePlatformSettings(tx: Queryable, values: PlatformSettingsValues): Promise<void> {
  for (const [key, value] of [
    ['registration_open', values.registrationOpen],
    ['invite_required', values.inviteRequired],
    ['default_site_limit', values.defaultSiteLimit],
    ['invite_code', values.inviteCode],
  ] as const) {
    await tx.query('INSERT INTO platform_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, JSON.stringify(value)]);
  }
}

/** 改平台设置（不记审计，自己一个事务）。调用方要记审计的话用 resolvePlatformSettings + writePlatformSettings。 */
export async function updatePlatformSettings(db: Db, patch: PlatformSettingsPatch): Promise<PlatformSettings> {
  const values = await resolvePlatformSettings(db, patch);
  await db.transaction((tx) => writePlatformSettings(tx, values));
  return getPlatformSettings(db);
}
