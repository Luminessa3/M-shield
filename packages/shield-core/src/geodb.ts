/**
 * 离线 IP 库（DB-IP Lite 的国家库 / ASN 库）的构建与查询。纯函数、不依赖 Node，方便单测。
 *
 * 为什么要有它：平台边缘只在部分请求上透传国家/ASN 头，没有头的时候自定义规则里的「国家」「ASN」
 * 条件就永远不命中，等于摆设。把公开的离线库随发布包带上，判定就不依赖边缘给不给头了。
 *
 * 数据格式（DB-IP Lite，CC BY 4.0，没有表头）：
 *   国家库：ip_start,ip_end,country
 *   ASN 库：ip_start,ip_end,asn,"organization"
 * 两个库都按起点排好序、区间互不重叠（2026-12 版实测 overlap=0），所以用二分查找。
 *
 * 实现上为「每次冷启动都要解析 120 万行」做的取舍：
 *   - 不 split 整行、不逐字符解析 CSV：IP 字段永远不含逗号和引号，用 indexOf 定位前两个逗号后原地解析；
 *     只有机构名（可能带逗号、被引号包着）才单独切出来。
 *   - IPv6 不用 bigint：拆成 4 个 32 位字放进 Uint32Array，比较按字典序逐字比。bigint 每个地址要分配堆对象，慢且占内存。
 *   - 结果存类型化数组（每条区间 IPv4 16 字节、IPv6 40 字节），解析过程的中间数组在 buildGeoIndex 返回后可回收。
 */

export interface GeoEntry {
  asn: number | null;
  org: string | null;
  country: string | null;
}

export interface GeoIndex {
  lookup(ip: string): GeoEntry | null;
  /** 一共多少条区间（两个库、IPv4+IPv6 合计），给日志和测试看。 */
  size: number;
}

/** 点分 IPv4 变成 32 位无符号整数。只读 text[from, to)。不是 IPv4 返回 null。 */
export function parseIpv4(text: string, from: number, to: number): number | null {
  let pos = from;
  let value = 0;
  for (let k = 0; k < 4; k += 1) {
    const octet = readDec(text, pos, to);
    if (!octet) return null;
    value = value * 256 + octet.value;
    pos = octet.end;
    if (k < 3) {
      if (pos >= to || text.charCodeAt(pos) !== 46) return null;
      pos += 1;
    }
  }
  return pos === to ? value : null;
}

/** 把点分 IPv4 变成 32 位无符号整数；不是 IPv4 返回 null。 */
export function ipv4ToNumber(ip: string): number | null {
  return parseIpv4(ip, 0, ip.length);
}

/** 解析 IPv6 时暂存 8 个分组的场所。解析是同步的，复用一块避免每次分配。 */
const GROUPS = new Uint16Array(8);
/** 查询时暂存 IPv6 四个字的场所。 */
const QUERY_WORDS = new Uint32Array(4);

/** 从 text[from, to) 读一段十进制数字（IPv4 的一段）。没有数字或超过 255 返回 null。 */
function readDec(text: string, from: number, to: number): { value: number; end: number } | null {
  let v = 0;
  let n = 0;
  let i = from;
  while (i < to) {
    const ch = text.charCodeAt(i);
    if (ch < 48 || ch > 57) break;
    v = v * 10 + (ch - 48);
    n += 1;
    i += 1;
    if (n > 3) return null;
  }
  return n === 0 || v > 255 ? null : { value: v, end: i };
}

/**
 * 把 text[from, to) 里的 IPv6 写成 4 个 32 位字到 out[off..off+3]。
 * 支持 :: 缩写、大写十六进制、末段的 IPv4 点分写法（::ffff:1.2.3.4）。不合法返回 false。
 */
export function ipv6Words(text: string, from: number, to: number, out: Uint32Array, off: number): boolean {
  const g = GROUPS;
  let count = 0;
  /** '::' 落在第几个分组之前；-1 表示没有 '::'。 */
  let gap = -1;
  let i = from;
  // 开头的 '::'：先吃掉，后面的循环只处理「分组之后」的分隔符。
  if (i + 1 < to && text.charCodeAt(i) === 58 && text.charCodeAt(i + 1) === 58) {
    gap = 0;
    i += 2;
  }
  while (i < to) {
    // 读一组十六进制。
    const groupStart = i;
    let value = 0;
    let digits = 0;
    while (i < to) {
      const c = text.charCodeAt(i);
      let d: number;
      if (c <= 57) {
        if (c < 48) break;
        d = c - 48;
      } else if (c >= 97 && c <= 102) d = c - 87;
      else if (c >= 65 && c <= 70) d = c - 55;
      else break;
      value = value * 16 + d;
      digits += 1;
      i += 1;
      if (digits > 4) return false;
    }
    if (i < to && text.charCodeAt(i) === 46) {
      // '.':这一组其实是 IPv4 尾巴的第一段（十进制，刚才按十六进制读的不算数），接着读 .b.c.d。
      const first = readDec(text, groupStart, to);
      if (!first || count > 6) return false;
      const octets = [first.value, 0, 0, 0];
      let pos = first.end;
      for (let k = 1; k < 4; k += 1) {
        if (pos >= to || text.charCodeAt(pos) !== 46) return false;
        const octet = readDec(text, pos + 1, to);
        if (!octet) return false;
        octets[k] = octet.value;
        pos = octet.end;
      }
      if (pos !== to) return false; // IPv4 尾巴只能出现在末尾。
      g[count++] = (octets[0]! << 8) | octets[1]!;
      g[count++] = (octets[2]! << 8) | octets[3]!;
      break;
    }
    if (digits === 0) return false; // 空分组不合法（'::' 在下面单独处理）。
    if (count >= 8) return false;
    g[count++] = value;
    if (i >= to) break;
    if (text.charCodeAt(i) !== 58) return false; // ':'
    i += 1;
    if (i < to && text.charCodeAt(i) === 58) {
      // '::'
      if (gap >= 0) return false;
      gap = count;
      i += 1;
      if (i >= to) break;
    } else if (i >= to) {
      return false; // 以单个 ':' 结尾不合法。
    }
  }
  const fill = 8 - count;
  // 没有 '::' 必须正好 8 组；有 '::' 时它至少代表一组零，所以显式分组最多 7 组。
  if (gap < 0 ? count !== 8 : fill < 1) return false;
  // 展开并打包：[0,gap) 是 '::' 前的分组，[gap, gap+fill) 补零，[gap+fill, 8) 是 '::' 后的分组。
  const tailAt = gap >= 0 ? gap + fill : 8;
  let src = 0;
  let word = 0;
  for (let k = 0; k < 8; k += 1) {
    const v = gap >= 0 && k >= gap && k < tailAt ? 0 : g[src++]!;
    word = ((word << 16) | v) >>> 0;
    if ((k & 1) === 1) {
      out[off + (k >> 1)] = word;
      word = 0;
    }
  }
  return true;
}

/** 把 IPv6 变成 128 位整数。给测试和脚本用；查询的热路径用 ipv6Words，不分配。 */
export function ipv6ToBigInt(ip: string): bigint | null {
  if (!ipv6Words(ip, 0, ip.length, QUERY_WORDS, 0)) return null;
  let value = 0n;
  for (let k = 0; k < 4; k += 1) value = (value << 32n) | BigInt(QUERY_WORDS[k]!);
  return value;
}

/** 解析一行 CSV（字段可能被双引号包着、里面有逗号和转义的引号）。只有机构名用得上。 */
export function splitCsv(line: string): string[] {
  if (!line.includes('"')) return line.split(',');
  const out: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      out.push(field);
      field = '';
    } else {
      field += ch;
    }
  }
  out.push(field);
  return out;
}

/** 一族（IPv4 或 IPv6）有序区间：start/end 各存一份，IPv6 每条区间占 4 个字。payload 是每条区间对应的值。 */
interface Family<P> {
  start: Uint32Array;
  end: Uint32Array;
  /** 区间条数。 */
  count: number;
  /** IPv4 是 1，IPv6 是 4：start/end 里每条区间占几个元素。 */
  stride: number;
  payload: P;
}

const EMPTY_WORDS = new Uint32Array(0);

/** 解析中转：IPv4 用 start/end 两个数，IPv6 用 8 个字（起点 4 个 + 终点 4 个）。复用一个对象避免每行分配。 */
const RAW = { v4: false, start: 0, end: 0, words: new Uint32Array(8), c2: 0 };

/** 读出一行的区间。两个 IP 字段里不会有逗号和引号，所以前两个逗号就是字段边界。读不出来返回 false。 */
function readRange(line: string): boolean {
  const c1 = line.indexOf(',');
  const c2 = c1 < 0 ? -1 : line.indexOf(',', c1 + 1);
  if (c2 < 0) return false;
  RAW.c2 = c2;
  const s4 = parseIpv4(line, 0, c1);
  if (s4 !== null) {
    const e4 = parseIpv4(line, c1 + 1, c2);
    if (e4 === null) return false;
    RAW.v4 = true;
    RAW.start = s4;
    RAW.end = e4;
    return true;
  }
  if (!ipv6Words(line, 0, c1, RAW.words, 0)) return false;
  if (!ipv6Words(line, c1 + 1, c2, RAW.words, 4)) return false;
  RAW.v4 = false;
  return true;
}

/** 解析过程中的中转容器：普通数组 push，最后一次性转成类型化数组。 */
interface RawFamily {
  start: number[];
  end: number[];
  payload: number[];
  stride: number;
}

function pushRaw(target: RawFamily, payload: number): void {
  if (RAW.v4) {
    target.start.push(RAW.start);
    target.end.push(RAW.end);
  } else {
    for (let k = 0; k < 4; k += 1) {
      target.start.push(RAW.words[k]!);
      target.end.push(RAW.words[4 + k]!);
    }
  }
  target.payload.push(payload);
}

function finishFamily<P>(raw: RawFamily, convert: (payload: number[]) => P): Family<P> {
  return {
    start: Uint32Array.from(raw.start),
    end: Uint32Array.from(raw.end),
    count: raw.payload.length,
    stride: raw.stride,
    payload: convert(raw.payload),
  };
}

/** 去掉行尾的 \r（Windows 行尾的文件）。 */
function chomp(line: string): string {
  return line.length > 0 && line.charCodeAt(line.length - 1) === 13 ? line.slice(0, -1) : line;
}

/** 在一族区间里找包含该地址的区间下标；没有返回 -1。要求按起点排序、互不重叠。 */
function findIndex(family: Family<unknown>, v4: number, words: Uint32Array | null): number {
  const { start, end, count, stride } = family;
  let lo = 0;
  let hi = count - 1;
  if (words) {
    // IPv6：逐字比较。cmp > 0 表示地址大于该起点。
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const base = mid * stride;
      let cmp = 0;
      for (let k = 0; k < 4 && cmp === 0; k += 1) cmp = words[k]! - start[base + k]!;
      if (cmp < 0) hi = mid - 1;
      else lo = mid + 1;
    }
    if (hi < 0) return -1;
    const base = hi * stride;
    for (let k = 0; k < 4; k += 1) {
      const d = words[k]! - end[base + k]!;
      if (d < 0) return hi;
      if (d > 0) return -1;
    }
    return hi;
  }
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (start[mid]! > v4) hi = mid - 1;
    else lo = mid + 1;
  }
  return hi >= 0 && end[hi]! >= v4 ? hi : -1;
}

/** ASN 库每条区间的值：ASN 号（0 表示没有）+ 机构名在字符串表里的下标（-1 表示没有）。 */
interface AsnPayload {
  asn: Uint32Array;
  org: Int32Array;
}

/**
 * 构建 ASN + 国家的合并索引。两个库各按行传入（不含表头；DB-IP Lite 没有表头）。
 * 传惰性的行迭代器（而不是先 split 成大数组）可以让第一个文件的文本在解析第二个文件前就被回收。
 */
export function buildGeoIndex(asnLines: Iterable<string>, countryLines: Iterable<string>): GeoIndex {
  // ---- ASN 库 ----
  const orgIds = new Map<string, number>();
  const orgTable: string[] = [];
  const asnV4: RawFamily = { start: [], end: [], payload: [], stride: 1 };
  const asnV6: RawFamily = { start: [], end: [], payload: [], stride: 4 };
  for (const rawLine of asnLines) {
    if (!rawLine) continue;
    const line = chomp(rawLine);
    if (!readRange(line)) continue;
    // 第 3 个字段是 ASN 号，第 4 个字段起是机构名（可能带逗号，被引号包着）。
    const c3 = line.indexOf(',', RAW.c2 + 1);
    const asnText = line.slice(RAW.c2 + 1, c3 < 0 ? line.length : c3);
    // ASN 是 32 位无符号数；解析不出来或超出的一律当「没有」（真实 ASN 远小于这个上限，这里只防脏数据撑坏下面的打包）。
    const asnParsed = /^\d{1,10}$/.test(asnText) ? Number(asnText) : 0;
    const asn = asnParsed > 0xffff_ffff ? 0 : asnParsed;
    let orgId = -1;
    if (c3 >= 0) {
      const fields = splitCsv(line.slice(c3 + 1));
      const org = (fields[0] ?? '').trim();
      if (org) {
        const existing = orgIds.get(org);
        if (existing === undefined) {
          orgId = orgTable.length;
          orgTable.push(org);
          orgIds.set(org, orgId);
        } else {
          orgId = existing;
        }
      }
    }
    // payload 先把两个值拼成一个数：ASN 最多 32 位，机构下标最多 21 位，加起来不超过 2^53。
    pushRaw(RAW.v4 ? asnV4 : asnV6, asn * 2 ** 21 + (orgId + 1));
  }
  const toAsn = (payload: number[]): AsnPayload => {
    const asn = new Uint32Array(payload.length);
    const org = new Int32Array(payload.length);
    for (let i = 0; i < payload.length; i += 1) {
      const packed = payload[i]!;
      asn[i] = Math.floor(packed / 2 ** 21);
      org[i] = (packed % 2 ** 21) - 1;
    }
    return { asn, org };
  };
  const asnF4 = finishFamily(asnV4, toAsn);
  const asnF6 = finishFamily(asnV6, toAsn);

  // ---- 国家库 ----
  const ccTable: string[] = [];
  const ccIds = new Map<string, number>();
  const ccV4: RawFamily = { start: [], end: [], payload: [], stride: 1 };
  const ccV6: RawFamily = { start: [], end: [], payload: [], stride: 4 };
  for (const rawLine of countryLines) {
    if (!rawLine) continue;
    const line = chomp(rawLine);
    if (!readRange(line)) continue;
    const country = line.slice(RAW.c2 + 1).trim().toUpperCase();
    // ZZ 是 DB-IP 的「未知」，和没有国家一样，不存。
    if (country.length !== 2 || country === 'ZZ') continue;
    let id = ccIds.get(country);
    if (id === undefined) {
      id = ccTable.length;
      ccTable.push(country);
      ccIds.set(country, id);
    }
    pushRaw(RAW.v4 ? ccV4 : ccV6, id);
  }
  const toCc = (payload: number[]): Uint16Array => Uint16Array.from(payload);
  const ccF4 = finishFamily(ccV4, toCc);
  const ccF6 = finishFamily(ccV6, toCc);

  const size = asnF4.count + asnF6.count + ccF4.count + ccF6.count;
  const asnAt = (family: Family<AsnPayload>, index: number): { asn: number | null; org: string | null } => {
    if (index < 0) return { asn: null, org: null };
    const asn = family.payload.asn[index]!;
    const orgId = family.payload.org[index]!;
    return { asn: asn === 0 ? null : asn, org: orgId < 0 ? null : orgTable[orgId] ?? null };
  };
  const countryAt = (family: Family<Uint16Array>, index: number): string | null =>
    index < 0 ? null : ccTable[family.payload[index]!] ?? null;

  return {
    size,
    lookup(ip: string): GeoEntry | null {
      let v4 = parseIpv4(ip, 0, ip.length);
      let words: Uint32Array | null = null;
      if (v4 === null) {
        if (!ipv6Words(ip, 0, ip.length, QUERY_WORDS, 0)) return null;
        // IPv4 映射的 IPv6（::ffff:a.b.c.d）就是 IPv4，按 IPv4 查库。
        if (QUERY_WORDS[0] === 0 && QUERY_WORDS[1] === 0 && QUERY_WORDS[2] === 0xffff) v4 = QUERY_WORDS[3]!;
        else words = QUERY_WORDS;
      }
      const isV4 = words === null;
      const asnFamily = isV4 ? asnF4 : asnF6;
      const ccFamily = isV4 ? ccF4 : ccF6;
      const asnPart = asnAt(asnFamily, findIndex(asnFamily, v4 ?? 0, words));
      const country = countryAt(ccFamily, findIndex(ccFamily, v4 ?? 0, words));
      if (asnPart.asn === null && asnPart.org === null && country === null) return null;
      return { asn: asnPart.asn, org: asnPart.org, country };
    },
  };
}

/** 空索引：没有带库的时候用，查询永远返回 null。 */
export function emptyGeoIndex(): GeoIndex {
  return { size: 0, lookup: () => null };
}
