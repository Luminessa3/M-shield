import { invalid } from './errors';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** 向下取整到分钟。所有一分钟粒度的聚合桶都用它算。 */
export function startOfMinute(date: Date): Date {
  return new Date(Math.floor(date.getTime() / MINUTE_MS) * MINUTE_MS);
}

export interface DateRange {
  from: Date;
  to: Date;
}

/**
 * 解析接口上的时间范围。两端都可省略：省略 to 表示到现在，省略 from 表示往前推 defaultHours。
 * 范围写反了或者时间格式不对时抛 422。
 */
export function resolveRange(from?: string, to?: string, defaultHours = 24): DateRange {
  const now = new Date();
  const toDate = parseDate(to, 'to') ?? now;
  const fromDate = parseDate(from, 'from') ?? new Date(toDate.getTime() - defaultHours * HOUR_MS);
  if (fromDate.getTime() >= toDate.getTime()) {
    throw invalid('时间范围无效：from 必须早于 to', { from: fromDate.toISOString(), to: toDate.toISOString() });
  }
  return { from: fromDate, to: toDate };
}

function parseDate(value: string | undefined, field: string): Date | null {
  if (value === undefined || value === '') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw invalid(`${field} 不是合法的时间`);
  return d;
}
