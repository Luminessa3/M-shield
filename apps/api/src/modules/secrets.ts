import type { Queryable } from '../db/db';
import { decryptSecret, encryptSecret, randomToken } from '../lib/crypto';
import { newId } from '../lib/ids';

/** 每个站点有三把密钥。token 是对外的「站点密钥」，用来签发给浏览器的令牌，客户的后端用它校验；pow 用来签发工作量证明；origin 是回源签名。 */
export type SecretName = 'token' | 'pow' | 'origin';

export const SECRET_NAMES: readonly SecretName[] = ['token', 'pow', 'origin'];

export type SiteSecrets = Record<SecretName, string>;

interface SecretRow {
  key_id: string;
  ciphertext: string;
}

export interface SiteSecretsInfo {
  values: SiteSecrets;
  /** 每把密钥当前的编号。 */
  keyIds: Record<SecretName, string>;
}

/** 建站时生成三把密钥并加密入库，返回明文。明文只在这次调用里出现。 */
export async function createSiteSecrets(tx: Queryable, masterKey: Buffer, siteId: string): Promise<SiteSecretsInfo> {
  const values: Partial<SiteSecrets> = {};
  const keyIds: Partial<Record<SecretName, string>> = {};
  for (const name of SECRET_NAMES) {
    const value = randomToken(32);
    const keyId = newKeyId();
    await tx.query(
      'INSERT INTO site_secrets (site_id, name, key_id, ciphertext, created_at) VALUES ($1, $2, $3, $4, now())',
      [siteId, name, keyId, encryptSecret(masterKey, value)],
    );
    values[name] = value;
    keyIds[name] = keyId;
  }
  return { values: values as SiteSecrets, keyIds: keyIds as Record<SecretName, string> };
}

/** 取出明文。只给内部接口和连通性检测用，不能经控制台的对外接口返回。 */
export async function getSiteSecrets(db: Queryable, masterKey: Buffer, siteId: string): Promise<SiteSecrets> {
  const { rows } = await db.query<SecretRow & { name: SecretName }>('SELECT name, key_id, ciphertext FROM site_secrets WHERE site_id = $1', [siteId]);
  const secrets: Partial<SiteSecrets> = {};
  for (const row of rows) {
    secrets[row.name] = decryptSecret(masterKey, row.ciphertext);
  }
  for (const name of SECRET_NAMES) {
    if (!secrets[name]) throw new Error(`站点 ${siteId} 缺少密钥 ${name}`);
  }
  return secrets as SiteSecrets;
}

/** 轮换一把密钥，返回新的编号和明文。旧密钥立即作废。 */
export async function rotateSiteSecret(db: Queryable, masterKey: Buffer, siteId: string, name: SecretName): Promise<{ keyId: string; secret: string }> {
  const secret = randomToken(32);
  const keyId = newKeyId();
  await db.query(
    `INSERT INTO site_secrets (site_id, name, key_id, ciphertext, created_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (site_id, name) DO UPDATE SET key_id = EXCLUDED.key_id, ciphertext = EXCLUDED.ciphertext, created_at = now()`,
    [siteId, name, keyId, encryptSecret(masterKey, secret)],
  );
  return { keyId, secret };
}

export async function getSecretKeyId(db: Queryable, siteId: string, name: SecretName): Promise<string | null> {
  const { rows } = await db.query<{ key_id: string }>('SELECT key_id FROM site_secrets WHERE site_id = $1 AND name = $2', [siteId, name]);
  return rows[0]?.key_id ?? null;
}

/** 密钥编号：key_ 加 12 位十六进制。写进回源签名里，源站据此找到该用哪把密钥。 */
export function newKeyId(): string {
  return newId('key').slice(0, 16);
}
