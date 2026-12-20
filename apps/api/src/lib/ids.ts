import { randomUUID } from 'node:crypto';

/** 生成带前缀的 id，例如 site_3f2a…。前缀只用小写字母，方便在日志里一眼认出类型。 */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '')}`;
}
