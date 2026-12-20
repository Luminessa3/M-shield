import dayjs from 'dayjs';

/** 数字和时间的统一格式化。所有页面都从这里取，保证口径一致。 */

export function fmtInt(n: number | null | undefined): string {
  return n == null ? '—' : n.toLocaleString('zh-CN');
}

/** 大数用「万」「亿」缩写，小数原样。 */
export function fmtCompact(n: number | null | undefined): string {
  if (n == null) return '—';
  const abs = Math.abs(n);
  if (abs >= 100_000_000) return trimZero((n / 100_000_000).toFixed(2)) + ' 亿';
  if (abs >= 10_000) return trimZero((n / 10_000).toFixed(1)) + ' 万';
  return fmtInt(n);
}

function trimZero(text: string): string {
  return text.replace(/\.?0+$/, '');
}

export function fmtBytes(n: number | null | undefined): string {
  if (n == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = n;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  const unit = units[i] ?? 'B';
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

/** 接受 0–1 之间的比例。 */
export function fmtPct(ratio: number | null | undefined, digits = 1): string {
  return ratio == null ? '—' : `${(ratio * 100).toFixed(digits)}%`;
}

export function fmtMs(ms: number | null | undefined): string {
  if (ms == null) return '—';
  return ms < 1000 ? `${ms} 毫秒` : `${trimZero((ms / 1000).toFixed(1))} 秒`;
}

export function fmtTime(iso: string | null | undefined): string {
  return iso ? dayjs(iso).format('HH:mm:ss') : '—';
}

export function fmtDateTime(iso: string | null | undefined): string {
  return iso ? dayjs(iso).format('MM-DD HH:mm:ss') : '—';
}

export function fmtFullDateTime(iso: string | null | undefined): string {
  return iso ? dayjs(iso).format('YYYY-MM-DD HH:mm:ss') : '—';
}

/** 「3 分钟前」这类相对时间。超过一天就显示日期。 */
export function fmtRelative(iso: string | null | undefined): string {
  if (!iso) return '—';
  const diff = Date.now() - dayjs(iso).valueOf();
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return dayjs(iso).format('YYYY-MM-DD');
}

/** 到期时间的展示：长期有效、还剩多久、或已过期。 */
export function fmtExpiry(iso: string | null | undefined): { text: string; tone: 'normal' | 'warning' | 'danger' } {
  if (!iso) return { text: '长期有效', tone: 'normal' };
  const at = dayjs(iso);
  const left = at.valueOf() - Date.now();
  if (left <= 0) return { text: `已过期（${at.format('MM-DD HH:mm')}）`, tone: 'danger' };
  const text = left < 3_600_000 ? `${Math.max(1, Math.floor(left / 60_000))} 分钟后` : left < 86_400_000 ? `${trimZero((left / 3_600_000).toFixed(1))} 小时后` : `${Math.floor(left / 86_400_000)} 天后`;
  return { text: `${text}（${at.format('MM-DD HH:mm')}）`, tone: left < 600_000 ? 'warning' : 'normal' };
}

/** 截断过长的字符串，中间用省略号。 */
export function ellipsis(text: string, max = 48): string {
  return text.length <= max ? text : `${text.slice(0, Math.ceil(max / 2))}…${text.slice(-Math.floor(max / 2))}`;
}
