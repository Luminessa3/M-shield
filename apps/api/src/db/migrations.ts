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
  {
    id: '0003-accounts',
    name: '多用户：系统管理员、站点上限、站点暂停、平台设置、邮箱验证码',
    statements: [
      // system_role 是平台层面的角色：admin 是系统管理员，null 是普通用户。
      // 它和 users.role（账号内的 owner/admin/member）不是一回事：一个账号目前只有一个用户，role 用处不大；
      // 系统管理员要能跨账号管理所有用户和站点，所以另立一列。
      `ALTER TABLE users ADD COLUMN system_role text`,
      // 被系统管理员停用的时间。停用后不能登录，已有会话全部作废。
      `ALTER TABLE users ADD COLUMN disabled_at timestamptz`,
      // 这个用户最多能建几个站点。null 表示用平台默认值（platform_settings.default_site_limit）。
      `ALTER TABLE users ADD COLUMN site_limit integer`,
      `ALTER TABLE users ADD COLUMN last_login_at timestamptz`,
      // 会话是从哪台机器、哪个浏览器登录的。用户在「登录设备」里靠这些认出可疑会话。
      `ALTER TABLE sessions ADD COLUMN ip text`,
      `ALTER TABLE sessions ADD COLUMN user_agent text`,
      // 被系统管理员暂停的时间。暂停期间防护盾把这个站点当作「没有开启防护」处理。
      `ALTER TABLE sites ADD COLUMN paused_at timestamptz`,
      // 平台设置：开放注册、邀请码、默认站点上限。值是 JSON，一行一项。
      `CREATE TABLE platform_settings (
         key text PRIMARY KEY,
         value jsonb NOT NULL
       )`,
      // 邮箱验证码。只存哈希；同一个邮箱同一种用途同时只有一个有效的码（主键），重新发送会覆盖旧的。
      // attempts 是这个码被填错了几次，到了上限就作废，免得被人把六位数穷举出来。
      `CREATE TABLE email_codes (
         email text NOT NULL,
         purpose text NOT NULL,
         code_hash text NOT NULL,
         expires_at timestamptz NOT NULL,
         created_at timestamptz NOT NULL,
         attempts integer NOT NULL DEFAULT 0,
         PRIMARY KEY (email, purpose)
       )`,
      `CREATE INDEX email_codes_expires_idx ON email_codes(expires_at)`,
      // 按时间查或清理分钟聚合（管理后台的 24 小时统计、定时清理）以前只能全表扫，补一个按时间桶的索引。
      `CREATE INDEX rollups_1m_bucket_idx ON rollups_1m(bucket)`,
      // 已经在用的库：把现有的那个用户（admin@sam03.org；找不到就取最早注册的那个）提升为系统管理员。
      // 否则这次升级之后没有任何人能进管理后台。全新的库在这一步没有用户，第一个用户由启动时的 bootstrap 建立，那边会直接给管理员。
      `UPDATE users
       SET system_role = 'admin'
       WHERE id = COALESCE(
         (SELECT id FROM users WHERE lower(email) = 'admin@sam03.org' ORDER BY created_at, id LIMIT 1),
         (SELECT id FROM users WHERE system_role IS DISTINCT FROM 'admin' ORDER BY created_at, id LIMIT 1)
       )`,
      // 初始是「开放注册 + 需要邀请码」（2026-12-22 定的）：别人凭管理员发的邀请码自助注册，不怕被批量注册。
      // 管理员随时可以在系统管理里关掉注册，或者改成不需要邀请码。
      // 邀请码用数据库的随机数生成（gen_random_uuid 是 PostgreSQL 13 起内置的，不依赖扩展），格式 xxxx-xxxx-xxxx。
      `INSERT INTO platform_settings (key, value) VALUES
         ('registration_open', 'true'::jsonb),
         ('invite_required', 'true'::jsonb),
         ('invite_code', to_jsonb(
           substr(md5(gen_random_uuid()::text), 1, 4) || '-' ||
           substr(md5(gen_random_uuid()::text), 1, 4) || '-' ||
           substr(md5(gen_random_uuid()::text), 1, 4))),
         ('default_site_limit', '10'::jsonb)
       ON CONFLICT (key) DO NOTHING`,
    ],
  },
   {
     id: '0004-click-trail',
     name: '点字题的轨迹特征采样（用真人数据校准阈值）',
     statements: [
       // 每交一次卷记一行，只记「特征数值 + 结论」，不记 IP、不记 UA、不记坐标、不记是哪个字：
       // 目的是拿真人的真实分布来校准判定阈值，而不是靠合成数据猜。
       // reaction_ms：题目画好到第一次点击；samples：两次点击之间的指针采样数（取最小的那段）；
       // max_dev_px：最直的那段里采样点到连线的最大垂直偏差；uniform_cv：最匀的那段的步长变异系数；
       // rhythm_delta_ms：两段点击间隔的差（绝对值）。
       `CREATE TABLE click_trail_samples (
          id bigserial PRIMARY KEY,
          site_id text NOT NULL,
          at timestamptz NOT NULL DEFAULT now(),
          human boolean NOT NULL,
          outcome text NOT NULL,
          reaction_ms integer,
          samples integer,
          max_dev_px numeric,
          uniform_cv numeric,
          rhythm_delta_ms integer,
          touch boolean NOT NULL DEFAULT false,
          keyboard boolean NOT NULL DEFAULT false,
          reasons text[] NOT NULL DEFAULT '{}'
        )`,
       `CREATE INDEX click_trail_samples_site_at_idx ON click_trail_samples(site_id, at)`,
       `CREATE INDEX click_trail_samples_at_idx ON click_trail_samples(at)`,
     ],
   },
   {
     id: '0005-avatar',
     name: '头像',
     statements: [
       // 预设 emoji（preset:🐱）或小的图片 data URL（≤150KB，在接口里校验）。没设就是 null。
       `ALTER TABLE users ADD COLUMN avatar text`,
     ],
   },
   {
     id: '0006-alert-email',
     name: '攻击告警的接收邮箱',
     statements: [
       // 每个站点一个收件地址，null 表示不发告警。放在站点上而不是策略版本里：
       // 收件人是「这个站归谁管」的运维信息，不该跟着策略回退换来换去。
       `ALTER TABLE sites ADD COLUMN alert_email text`,
     ],
   },
];
