import { translate, type Locale } from '../i18n';

/**
 * 数字和时间的统一格式化。所有页面都从这里取，保证口径一致。
 *
 * 语言从 setFmtLocale() 拿：这些函数被几十个页面、图表配置和表格列直接调用，
 * 每个都改成 hook 或者加一个 locale 参数的话，调用点要全改一遍，还容易漏。
 * Provider 在渲染时同步把当前语言写进来，所以这里读到的和界面上是同一秒的语言。
 * 数字/日期一律走 Intl：千分位、月份和日的顺序、24 小时制都由语言决定，不自己拼。
 */
let locale: Locale = 'zh-CN';

export function setFmtLocale(next: Locale): void {
  locale = next;
}

const isZh = (): boolean => locale === 'zh-CN' || locale === 'zh-TW';

function num(n: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale, options).format(n);
}

export function fmtInt(n: number | null | undefined): string {
  return n == null ? '—' : num(n);
}

/**
 * 大数缩写。中文习惯用「万 / 亿」，别的语言用 Intl 的紧凑写法（12K、1.2M）：
 * 硬把「万」翻成 "ten thousand" 又长又难读，而 1.2M 在英语/德语/法语里都是通行的。
 */
export function fmtCompact(n: number | null | undefined): string {
  if (n == null) return '—';
  const abs = Math.abs(n);
  if (isZh()) {
    if (abs >= 100_000_000) return `${trimZero((n / 100_000_000).toFixed(2))} ${translate(locale, '亿')}`;
    if (abs >= 10_000) return `${trimZero((n / 10_000).toFixed(1))} ${translate(locale, '万')}`;
    return fmtInt(n);
  }
  return num(n, { notation: 'compact', maximumFractionDigits: 1 });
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
  const shown = value >= 100 || i === 0 ? Math.round(value) : Number(value.toFixed(1));
  return `${num(shown)} ${unit}`;
}

/** 接受 0–1 之间的比例。 */
export function fmtPct(ratio: number | null | undefined, digits = 1): string {
  if (ratio == null) return '—';
  return num(ratio, { style: 'percent', minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function fmtMs(ms: number | null | undefined): string {
  if (ms == null) return '—';
  // 单位走翻译表而不是 Intl 的 unit 格式：Intl 在中文里会输出「850毫秒」（没有空格），
  // 和界面上其它地方的写法不一致。
  return ms < 1000
    ? `${num(ms)} ${translate(locale, '毫秒')}`
    : `${num(Number((ms / 1000).toFixed(1)))} ${translate(locale, '秒')}`;
}

/** 一天之内的时间点：时:分:秒，24 小时制（日志类界面用 12 小时制会分不清上午下午）。 */
export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(iso));
}

/** 跨天的列表：月-日 + 时间。 */
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(iso));
}

export function fmtFullDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat(locale, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(iso));
}

/** 「3 分钟前」这类相对时间。超过一天就显示日期。 */
export function fmtRelative(iso: string | null | undefined): string {
  if (!iso) return '—';
  const diff = Date.now() - new Date(iso).valueOf();
  if (diff < 60_000) return translate(locale, '刚刚');
  if (diff < 3_600_000) return translate(locale, '{n} 分钟前', { n: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return translate(locale, '{n} 小时前', { n: Math.floor(diff / 3_600_000) });
  if (diff < 7 * 86_400_000) return translate(locale, '{n} 天前', { n: Math.floor(diff / 86_400_000) });
  return new Intl.DateTimeFormat(locale, { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

/** 到期时间的展示：长期有效、还剩多久、或已过期。 */
export function fmtExpiry(iso: string | null | undefined): { text: string; tone: 'normal' | 'warning' | 'danger' } {
  if (!iso) return { text: translate(locale, '长期有效'), tone: 'normal' };
  const at = new Date(iso);
  const left = at.valueOf() - Date.now();
  const stamp = new Intl.DateTimeFormat(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(at);
  if (left <= 0) return { text: translate(locale, '已过期（{at}）', { at: stamp }), tone: 'danger' };
  const text =
    left < 3_600_000
      ? translate(locale, '{n} 分钟后', { n: Math.max(1, Math.floor(left / 60_000)) })
      : left < 86_400_000
        ? translate(locale, '{n} 小时后', { n: Number((left / 3_600_000).toFixed(1)) })
        : translate(locale, '{n} 天后', { n: Math.floor(left / 86_400_000) });
  return { text: translate(locale, '{text}（{at}）', { text, at: stamp }), tone: left < 600_000 ? 'warning' : 'normal' };
}

/** 截断过长的字符串，中间用省略号。 */
export function ellipsis(text: string, max = 48): string {
  return text.length <= max ? text : `${text.slice(0, Math.ceil(max / 2))}…${text.slice(-Math.floor(max / 2))}`;
}
