import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { buildGeoIndex, emptyGeoIndex, type GeoIndex } from '@mshield/shield-core';

/**
 * 启动时把离线 IP 库读进内存。文件放在素材目录的 geo/ 下：
 *   dbip-asn-lite-YYYY-MM.csv.gz      ASN + 机构名
 *   dbip-country-lite-YYYY-MM.csv.gz  国家代码
 * 来源是 DB-IP Lite（CC BY 4.0，见同目录的 LICENSE.txt），用 scripts/fetch-geoip.ts 每月更新。
 *
 * 没有文件就返回空索引：判定照常跑，只是「国家/ASN」规则和云厂商识别退化成「只认边缘透传的头」。
 * 只在启动时做一次（120 万行），之后每次查询是二分查找，微秒级。
 */
export interface GeoLoadResult {
  index: GeoIndex;
  loaded: boolean;
  ms: number;
  size: number;
  /** 构建前后堆的差值（MB，含尚未回收的垃圾，只给日志看）。 */
  heapDeltaMb: number;
  /** 用到的文件名（不带目录）。 */
  files: string[];
  /** 文件合计字节数。 */
  bytes: number;
  /** 两个文件的月份不一致时为 true（不应该发生，发生了要在日志里看见）。 */
  monthMismatch: boolean;
}

/**
 * 逐行产出 gz 里的文本。按需解压：第一个文件解析完、文本被回收后才轮到第二个。
 * 不 split 成大数组（国家库 71 万行，数组本身也要占几十 MB），用 indexOf 逐行切，行字符串是短命的。
 */
function* linesOf(file: string): Generator<string> {
  const text = gunzipSync(readFileSync(file)).toString('utf8');
  const length = text.length;
  let start = 0;
  while (start < length) {
    const nl = text.indexOf('\n', start);
    if (nl < 0) {
      yield text.slice(start);
      return;
    }
    yield text.slice(start, nl);
    start = nl + 1;
  }
}

function latest(files: string[], prefix: string): string | null {
  const matches = files.filter((f) => f.startsWith(prefix) && f.endsWith('.csv.gz')).sort();
  return matches[matches.length - 1] ?? null;
}

const MONTH_RE = /\d{4}-\d{2}/;

export function loadGeoIndex(dir: string): GeoLoadResult {
  const started = Date.now();
  const empty: GeoLoadResult = { index: emptyGeoIndex(), loaded: false, ms: 0, size: 0, heapDeltaMb: 0, files: [], bytes: 0, monthMismatch: false };
  if (!existsSync(dir)) return empty;
  const files = readdirSync(dir);
  const asnFile = latest(files, 'dbip-asn-lite-');
  const countryFile = latest(files, 'dbip-country-lite-');
  if (!asnFile && !countryFile) return { ...empty, ms: Date.now() - started };

  const heapBefore = process.memoryUsage().heapUsed;
  const index = buildGeoIndex(
    asnFile ? linesOf(join(dir, asnFile)) : [],
    countryFile ? linesOf(join(dir, countryFile)) : [],
  );
  const heapAfter = process.memoryUsage().heapUsed;
  const used = [asnFile, countryFile].filter((f): f is string => f !== null);
  return {
    index,
    loaded: true,
    ms: Date.now() - started,
    size: index.size,
    heapDeltaMb: (heapAfter - heapBefore) / 1048576,
    files: used,
    bytes: used.reduce((sum, f) => sum + statSync(join(dir, f)).size, 0),
    monthMismatch: !!asnFile && !!countryFile && MONTH_RE.exec(asnFile)?.[0] !== MONTH_RE.exec(countryFile)?.[0],
  };
}
