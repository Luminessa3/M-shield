/**
 * 数据库迁移。只许追加，不许修改已经发布过的条目。
 * 语句逐条执行，整次迁移在一个事务里，失败时整体回滚。
 */
export interface Migration {
  id: string;
  name: string;
  statements: string[];
}

export const MIGRATIONS: readonly Migration[] = [
  {
    id: '0001-init',
    name: '初始表结构',
    statements: [
      `CREATE TABLE accounts (
         id text PRIMARY KEY,
         name text NOT NULL,
         created_at timestamptz NOT NULL
       )`,
      `CREATE TABLE users (
         id text PRIMARY KEY,
         account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
         email text NOT NULL UNIQUE,
         password_hash text NOT NULL,
         role text NOT NULL DEFAULT 'owner',
         created_at timestamptz NOT NULL
       )`,
      `CREATE TABLE sessions (
         id text PRIMARY KEY,
         user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         created_at timestamptz NOT NULL,
         expires_at timestamptz NOT NULL,
         last_seen_at timestamptz
       )`,
      `CREATE INDEX sessions_user_idx ON sessions(user_id)`,
      `CREATE TABLE sites (
         id text PRIMARY KEY,
         account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
         name text NOT NULL,
         created_at timestamptz NOT NULL,
         updated_at timestamptz NOT NULL,
         deleted_at timestamptz
       )`,
      `CREATE UNIQUE INDEX sites_name_idx ON sites(account_id, name) WHERE deleted_at IS NULL`,
      `CREATE TABLE site_hostnames (
         hostname text PRIMARY KEY,
         site_id text NOT NULL REFERENCES sites(id) ON DELETE CASCADE
       )`,
      `CREATE TABLE origins (
         site_id text PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
         kind text NOT NULL,
         url text NOT NULL,
         require_signature boolean NOT NULL,
         key_id text NOT NULL,
         key_created_at timestamptz NOT NULL,
         updated_at timestamptz NOT NULL
       )`,
      `CREATE TABLE site_secrets (
         site_id text NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
         name text NOT NULL,
         key_id text NOT NULL,
         ciphertext text NOT NULL,
         created_at timestamptz NOT NULL,
         PRIMARY KEY (site_id, name)
       )`,
      `CREATE TABLE policy_versions (
         site_id text NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
         version integer NOT NULL,
         document jsonb NOT NULL,
         note text,
         created_by text,
         created_at timestamptz NOT NULL,
         PRIMARY KEY (site_id, version)
       )`,
      `CREATE TABLE site_policy_state (
         site_id text PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
         active_version integer NOT NULL,
         expires_at timestamptz,
         revert_to_version integer,
         updated_at timestamptz NOT NULL
       )`,
      `CREATE TABLE list_entries (
         id text PRIMARY KEY,
         site_id text NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
         action text NOT NULL,
         selector_type text NOT NULL,
         selector_value text NOT NULL,
         note text,
         expires_at timestamptz,
         revoked_at timestamptz,
         created_by text,
         created_at timestamptz NOT NULL
       )`,
      `CREATE INDEX list_entries_site_idx ON list_entries(site_id, created_at DESC)`,
      `CREATE TABLE events (
         id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
         site_id text NOT NULL,
         ts timestamptz NOT NULL,
         kind text NOT NULL,
         mode text NOT NULL,
         action text NOT NULL,
         would_action text,
         reasons text[] NOT NULL DEFAULT '{}',
         score integer NOT NULL DEFAULT 0,
         ip text NOT NULL DEFAULT '',
         ip_prefix text,
         asn text,
         country text,
         method text,
         path text,
         status integer,
         ua text,
         has_token boolean NOT NULL DEFAULT false,
         device text,
         challenge_type text,
         challenge_outcome text,
         challenge_ms integer,
         attempts integer,
         bytes integer NOT NULL DEFAULT 0,
         trace jsonb
       )`,
      `CREATE INDEX events_site_ts_id_idx ON events(site_id, ts DESC, id DESC)`,
      `CREATE TABLE rollups_1m (
         site_id text NOT NULL,
         bucket timestamptz NOT NULL,
         requests integer NOT NULL DEFAULT 0,
         passed integer NOT NULL DEFAULT 0,
         silent integer NOT NULL DEFAULT 0,
         light integer NOT NULL DEFAULT 0,
         interactive integer NOT NULL DEFAULT 0,
         blocked integer NOT NULL DEFAULT 0,
         would_challenge integer NOT NULL DEFAULT 0,
         would_block integer NOT NULL DEFAULT 0,
         ch_passed integer NOT NULL DEFAULT 0,
         ch_failed integer NOT NULL DEFAULT 0,
         ch_timeout integer NOT NULL DEFAULT 0,
         challenge_hist integer[] NOT NULL DEFAULT ARRAY[0,0,0,0,0,0,0,0,0,0,0]::int[],
         bytes bigint NOT NULL DEFAULT 0,
         PRIMARY KEY (site_id, bucket)
       )`,
      `CREATE TABLE ip_reputation (
         key text PRIMARY KEY,
         score integer NOT NULL DEFAULT 50,
         failed integer NOT NULL DEFAULT 0,
         passed integer NOT NULL DEFAULT 0,
         blocked integer NOT NULL DEFAULT 0,
         updated_at timestamptz NOT NULL
       )`,
      `CREATE TABLE audit_log (
         id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
         account_id text NOT NULL,
         user_id text,
         site_id text,
         action text NOT NULL,
         target text,
         meta jsonb,
         ts timestamptz NOT NULL
       )`,
      `CREATE INDEX audit_log_site_idx ON audit_log(site_id, ts DESC)`,
    ],
  },
  {
    id: '0002-shield',
    name: '防护盾：站点标识、限速计数、防重放',
    statements: [
      `ALTER TABLE sites ADD COLUMN slug text`,
      `ALTER TABLE sites ADD COLUMN site_key text`,
      // 已有的站点补上 slug 和 site_key。slug 取 id 的一段，site_key 用随机哈希，不会和将来的撞。
      `UPDATE sites
       SET slug = 's' || substr(md5(id), 1, 10),
           site_key = 'sk_' || substr(md5(random()::text || id), 1, 20)
       WHERE slug IS NULL OR site_key IS NULL`,
      `ALTER TABLE sites ALTER COLUMN slug SET NOT NULL`,
      `ALTER TABLE sites ALTER COLUMN site_key SET NOT NULL`,
      // slug 在未删除的站点里唯一，删掉的站点的 slug 可以再给别人用。
      `CREATE UNIQUE INDEX sites_slug_idx ON sites(slug) WHERE deleted_at IS NULL`,
      `CREATE UNIQUE INDEX sites_site_key_idx ON sites(site_key)`,
      // 速率计数：按分钟桶。每次判定upsert 一次，实例重启或休眠都不影响。
      `CREATE TABLE rate_counters (
         site_id text NOT NULL,
         key text NOT NULL,
         bucket timestamptz NOT NULL,
         count integer NOT NULL DEFAULT 0,
         PRIMARY KEY (site_id, key, bucket)
       )`,
      `CREATE INDEX rate_counters_bucket_idx ON rate_counters(bucket)`,
      // 用过的挑战编号。工作量证明和交互题的凭证只能用一次。
      `CREATE TABLE used_challenges (
         id text PRIMARY KEY,
         site_id text NOT NULL,
         expires_at timestamptz NOT NULL
       )`,
      `CREATE INDEX used_challenges_exp_idx ON used_challenges(expires_at)`,
    ],
  },
];
