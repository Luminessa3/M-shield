import type { Db } from '../db/db';
import type { Mailer } from './email';

/**
 * 攻击告警邮件。定时维护里跑：最近 5 分钟被拒绝的比例 ≥ 50% 且拒绝数 ≥ 100 时，给站点设置的
 * 「告警接收邮箱」发一封。同一站点 30 分钟内只发一封（内存记录，进程重启后重新计）。
 *
 * 判定读的是分钟聚合表 rollups_1m，不扫原始事件：被攻击时原始事件正是最多的时候，
 * 报表口径的数字本来也是从聚合算出来的。只有「主要来源 Top 3」要按 IP/国家分组，才去查事件表——
 * 那是一段按 (site_id, ts) 索引扫描的窄查询，不是全表扫。
 *
 * 阈值和实时页的「正在被攻击」是同一个量级（5 分钟窗口、占一半），只是这里看的是「被拒绝」而不是「被挑战 + 被拒绝」：
 * 告警要的是「已经在大量拦截」这个事实，被挑战说明还在放人进来。
 */

/** 统计窗口。 */
export const ALERT_WINDOW_MS = 5 * 60_000;
/** 窗口内至少拒绝这么多次才告警：太少的话半夜的扫描器也会发信。 */
export const ALERT_MIN_BLOCKED = 100;
/** 拒绝数占请求数的比例下限。 */
export const ALERT_MIN_RATIO = 0.5;
/** 同一站点的发信冷却。 */
export const ALERT_COOLDOWN_MS = 30 * 60_000;

/** 上次发信的时刻（毫秒）。只在这个进程里有效，多实例部署时每个实例各发各的。 */
const lastSentAt = new Map<string, number>();

/** 测试用：清空冷却记录。 */
export function resetAttackAlertCooldown(): void {
  lastSentAt.clear();
}

export interface AttackSource {
  ip: string;
  country: string | null;
  hits: number;
}

export interface AttackSnapshot {
  siteId: string;
  siteName: string;
  alertEmail: string;
  requests: number;
  blocked: number;
  /** 窗口起点（分钟对齐）和终点。 */
  from: Date;
  to: Date;
  sources: AttackSource[];
}

const MINUTE_MS = 60_000;

/** 窗口起点：当前这一分钟和前面 4 个整分钟，一共 5 个聚合桶。 */
export function alertWindowStart(now: Date): Date {
  const current = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
  return new Date(current - (ALERT_WINDOW_MS / MINUTE_MS - 1) * MINUTE_MS);
}

/** 这一份统计够不够格告警。 */
export function isUnderAttack(snapshot: Pick<AttackSnapshot, 'requests' | 'blocked'>): boolean {
  return snapshot.blocked >= ALERT_MIN_BLOCKED && snapshot.blocked / Math.max(snapshot.requests, 1) >= ALERT_MIN_RATIO;
}

export interface AlertLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface AttackAlertDeps {
  db: Db;
  mailer: Mailer;
  /** 控制台地址。用来拼「去控制台看」的链接，没有就只写路径。 */
  publicUrl: string | null;
  now?: Date;
  log?: AlertLogger;
}

export interface AttackAlertResult {
  /** 发出去了的站点。 */
  sent: string[];
  /** 够格但在冷却期内的站点。 */
  cooled: string[];
  /** 发信失败的站点（已记日志，不影响别的站点）。 */
  failed: string[];
}

interface SiteAlertRow {
  id: string;
  name: string;
  alert_email: string;
}

interface RollupSumRow {
  requests: number | string;
  blocked: number | string;
}

interface SourceRow {
  ip: string;
  country: string | null;
  hits: number | string;
}

/** 拼控制台里这个站点的主页地址。 */
export function consoleSiteUrl(publicUrl: string | null, siteId: string): string {
  const base = publicUrl?.trim().replace(/\/+$/, '') ?? '';
  const path = `/sites/${encodeURIComponent(siteId)}`;
  return base ? `${base}${path}` : path;
}

/** 把一份统计写成邮件。纯函数，测试里直接比对正文。 */
export function attackAlertEmail(snapshot: AttackSnapshot, publicUrl: string | null): { to: string; subject: string; text: string; html: string } {
  const ratio = snapshot.requests > 0 ? snapshot.blocked / snapshot.requests : 0;
  const percent = `${(ratio * 100).toFixed(1)}%`;
  const windowText = `${formatTime(snapshot.from)} 至 ${formatTime(snapshot.to)}`;
  const url = consoleSiteUrl(publicUrl, snapshot.siteId);
  const sources = snapshot.sources;
  const sourceLines = sources.map((s, i) => `  ${i + 1}. ${s.ip}${s.country ? `（${s.country}）` : ''}：${s.hits} 次`);
  const subject = `[M-Shield] 站点「${snapshot.siteName}」最近 5 分钟大量请求被拒绝`;
  const text = [
    `站点「${snapshot.siteName}」的防护盾刚刚拦下了大量请求。`,
    '',
    `时间窗口：${windowText}（最近 5 分钟）`,
    `请求数：${snapshot.requests}`,
    `拒绝数：${snapshot.blocked}（${percent}）`,
    '',
    sources.length > 0 ? '主要来源：' : '主要来源：暂时没有可用于统计的原始事件。',
    ...sourceLines,
    '',
    `去控制台查看：${url}`,
    '',
    '—— M-Shield（这封邮件由系统自动发出，5 分钟内最多一封，同一站点 30 分钟内只发一封）',
  ].join('\n');
  const sourceHtml = sources.length > 0
    ? `<ul style="margin:0 0 16px;padding-left:20px;color:#4b5563">${sources
        .map((s) => `<li>${escapeHtml(s.ip)}${s.country ? `（${escapeHtml(s.country)}）` : ''}：${s.hits} 次</li>`)
        .join('')}</ul>`
    : '<p style="margin:0 0 16px;color:#6b7280;font-size:14px">暂时没有可用于统计的原始事件。</p>';
  const html = `<!doctype html>
<html lang="zh-CN">
<body style="margin:0;padding:24px 16px;background:#f4f6fa;font:15px/1.7 -apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei','Segoe UI',Roboto,sans-serif;color:#1a1d23">
  <div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:28px 24px">
    <p style="margin:0 0 12px">站点<strong>${escapeHtml(snapshot.siteName)}</strong>的防护盾刚刚拦下了大量请求。</p>
    <table style="width:100%;border-collapse:collapse;margin:0 0 16px;font-size:14px">
      <tr><td style="padding:4px 0;color:#6b7280">时间窗口</td><td style="padding:4px 0">${escapeHtml(windowText)}</td></tr>
      <tr><td style="padding:4px 0;color:#6b7280">请求数</td><td style="padding:4px 0">${snapshot.requests}</td></tr>
      <tr><td style="padding:4px 0;color:#6b7280">拒绝数</td><td style="padding:4px 0"><strong>${snapshot.blocked}</strong>（${escapeHtml(percent)}）</td></tr>
    </table>
    <p style="margin:0 0 8px;color:#6b7280;font-size:14px">主要来源</p>
    ${sourceHtml}
    <p style="margin:0 0 16px"><a href="${escapeHtml(url)}" style="color:#3b6cf6">去控制台查看</a></p>
    <hr style="border:0;border-top:1px solid #e5e7eb;margin:20px 0 12px">
    <p style="margin:0;color:#9ca3af;font-size:12px">M-Shield · 5 分钟内最多一封，同一站点 30 分钟内只发一封</p>
  </div>
</body>
</html>`;
  return { to: snapshot.alertEmail, subject, text, html };
}

function formatTime(date: Date): string {
  // 用 UTC 写明时区，免得收信人把时间看成自己本地的。
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

/** 算一份统计。导出来给测试和将来的「告警历史」用。 */
export async function attackSnapshot(db: Db, row: SiteAlertRow, now = new Date()): Promise<AttackSnapshot> {
  const from = alertWindowStart(now);
  const sum = await db.query<RollupSumRow>('SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(blocked), 0) AS blocked FROM rollups_1m WHERE site_id = $1 AND bucket >= $2', [row.id, from]);
  const requests = Number(sum.rows[0]?.requests ?? 0);
  const blocked = Number(sum.rows[0]?.blocked ?? 0);
  const sources = await db.query<SourceRow>(
    `SELECT ip, country, COUNT(*)::int AS hits
     FROM events
     WHERE site_id = $1 AND kind = 'request' AND action = 'block' AND ts >= $2 AND ip <> ''
     GROUP BY ip, country ORDER BY hits DESC, ip ASC LIMIT 3`,
    [row.id, from],
  );
  return {
    siteId: row.id,
    siteName: row.name,
    alertEmail: row.alert_email,
    requests,
    blocked,
    from,
    to: now,
    sources: sources.rows.map((s) => ({ ip: s.ip, country: s.country, hits: Number(s.hits) })),
  };
}

/**
 * 跑一轮告警判定。每个站点独立处理，一个站点出错不影响别的。
 * 发信失败只记日志；冷却只在发信成功之后才开始算，所以发信服务恢复后下一轮（5 分钟后）还会再试。
 */
export async function runAttackAlerts(deps: AttackAlertDeps): Promise<AttackAlertResult> {
  const now = deps.now ?? new Date();
  const result: AttackAlertResult = { sent: [], cooled: [], failed: [] };
  const { rows } = await deps.db.query<SiteAlertRow>("SELECT id, name, alert_email FROM sites WHERE deleted_at IS NULL AND alert_email IS NOT NULL AND btrim(alert_email) <> ''");
  for (const row of rows) {
    const email = row.alert_email.trim();
    if (!email) continue;
    try {
      const snapshot = await attackSnapshot(deps.db, { ...row, alert_email: email }, now);
      if (!isUnderAttack(snapshot)) continue;
      const last = lastSentAt.get(row.id);
      if (last !== undefined && now.getTime() - last < ALERT_COOLDOWN_MS) {
        result.cooled.push(row.id);
        continue;
      }
      try {
        await deps.mailer.send(attackAlertEmail(snapshot, deps.publicUrl));
        lastSentAt.set(row.id, now.getTime());
        result.sent.push(row.id);
        deps.log?.info({ siteId: row.id, requests: snapshot.requests, blocked: snapshot.blocked }, '攻击告警邮件已发送');
      } catch (err) {
        // 发信失败不能影响别的站点，也不能影响别的维护任务。
        result.failed.push(row.id);
        deps.log?.warn({ siteId: row.id, err: err instanceof Error ? err.message : String(err) }, '攻击告警邮件发送失败');
      }
    } catch (err) {
      result.failed.push(row.id);
      deps.log?.warn({ siteId: row.id, err: err instanceof Error ? err.message : String(err) }, '攻击告警判定失败');
    }
  }
  return result;
}
