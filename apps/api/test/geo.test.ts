import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { before, describe, it } from 'node:test';
import { firstMatchingRule, hostingOrgName, ipv4ToNumber, networkIntelSignals, splitCsv } from '@mshield/shield-core';
import { loadGeoIndex } from '../src/shield/geo';
import { visitorFromRequest } from '../src/shield/visitor';

/**
 * 离线 IP 库（DB-IP Lite，CC BY 4.0）。文件在 apps/api/assets/geo/ 下，由 scripts/fetch-geoip.ts 每月更新。
 * 这里用真实文件测：解析是否成功、常见地址能否查到、规则里的 ASN/国家条件在没有边缘头时是否还能命中。
 *
 * 写死的具体值（8.8.8.8 → AS15169 / US、1.1.1.1 → AS13335 / AU、2400:3200::1 → AS37963 / CN、机房的命中面）
 * 来自 2026-12 版。换了月份的库之后如果这几条变了，先去 db-ip.com 核对新数据是对的，再改这里的期望值——
 * 这不是「测试不稳定」，是数据真的变了。
 */
describe('离线 IP 库', () => {
  const dir = resolve(import.meta.dirname, '..', 'assets', 'geo');
  let geo = loadGeoIndex(dir);

  before(() => {
    geo = loadGeoIndex(dir);
  });

  it('真实文件能加载，区间数量在合理范围', () => {
    assert.equal(geo.loaded, true, `没有找到 DB-IP Lite 文件：${dir}`);
    assert.ok(geo.size > 500_000, `区间数太少：${geo.size}`);
    assert.ok(geo.size < 3_000_000, `区间数异常：${geo.size}`);
    assert.ok(geo.ms < 5_000, `解析耗时 ${geo.ms}ms，超过 5 秒会影响冷启动`);
  });

  it('常见地址能查到 ASN、机构名和国家', () => {
    const cf = geo.index.lookup('1.1.1.1');
    assert.equal(cf?.asn, 13335);
    assert.match(cf?.org ?? '', /cloudflare/i);
    assert.equal(cf?.country, 'AU');

    const google = geo.index.lookup('8.8.8.8');
    assert.equal(google?.asn, 15169);
    assert.match(google?.org ?? '', /google/i);
    assert.equal(google?.country, 'US');

    // 阿里云的公共 DNS（IPv6）：IPv6 也要能查。
    const ali = geo.index.lookup('2400:3200::1');
    assert.equal(ali?.asn, 37963);
    assert.match(ali?.org ?? '', /alibaba/i);
    assert.equal(ali?.country, 'CN');
  });

  it('内网地址、保留地址查不到；空索引永远返回 null', () => {
    assert.equal(geo.index.lookup('127.0.0.1'), null);
    assert.equal(geo.index.lookup('10.0.0.1'), null);
    assert.equal(geo.index.lookup('192.168.1.1'), null);
    assert.equal(geo.index.lookup('::1'), null);
  });

  it('没有边缘头时，规则里的 ASN / 国家条件靠离线库也能命中', () => {
    const visitor = visitorFromRequest(
      {
        headers: { 'x-forwarded-for': '8.8.8.8, 150.139.140.77, 10.97.94.208', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131 Safari/537.36' },
        method: 'GET',
        url: '/',
        socketAddress: '127.0.0.1',
        trustedHops: 2,
      },
      geo.index,
    );
    assert.equal(visitor.ip, '8.8.8.8');
    assert.equal(visitor.asn, 15169, 'ASN 来自离线库');
    assert.equal(visitor.country, 'US', '国家来自离线库');
    assert.match(visitor.asnOrg ?? '', /google/i);

    const request = { asn: visitor.asn, country: visitor.country, ua: visitor.ua, method: visitor.method, path: visitor.path, ip: visitor.ip };
    const hit = firstMatchingRule([{ id: 'r1', action: 'challenge', conditions: { asn: 15169 } }], request);
    assert.ok(hit, 'ASN 条件应命中');
    const countryHit = firstMatchingRule([{ id: 'r2', action: 'pass', conditions: { country: 'US' } }], request);
    assert.ok(countryHit, '国家条件应命中');
  });

  it('机房识别：用真实机构名判定，覆盖面在合理范围（防止正则改坏后要么全不命中、要么全命中）', () => {
    const hosting = (ip: string): string | null => {
      const org = geo.index.lookup(ip)?.org ?? null;
      const s = networkIntelSignals(ip, 'Mozilla/5.0', org).find((x) => x.key === 'net.hosting');
      return s?.hit ? s.detail ?? '' : null;
    };
    assert.match(hosting('8.8.8.8') ?? '', /Google Cloud/, 'Google 的 DNS 段');
    assert.match(hosting('1.1.1.1') ?? '', /Cloudflare/);
    assert.match(hosting('223.5.5.5') ?? '', /阿里云/, '阿里云的公共 DNS');
    assert.equal(hosting('114.114.114.114'), null, '中国电信的公共 DNS 不是机房');
    // Apple 的段：开了 iCloud 私密中继的 Safari 用户从这里出去，是真人，不能算机房。
    assert.equal(hosting('17.0.0.1'), null, `Apple：${geo.index.lookup('17.0.0.1')?.org}`);
    assert.equal(hosting('17.57.160.1'), null, `Apple：${geo.index.lookup('17.57.160.1')?.org}`);

    // 全量统计：对 ASN 库里每个机构名跑一遍，命中的机构数和地址总量都要落在合理区间。
    // 2026-12 版的基线：71,733 个 IPv4 机构名里，品牌层命中 102 家（3.72 亿地址）、通用词层命中 1,135 家（1,490 万地址），
    // 合计约占库内 31.3 亿 IPv4 的 12.4%。数值随月份版本略有浮动，区间放宽了留余量。见 shield-core 的 intel.ts。
    const asnFile = readdirSync(dir).find((f) => f.startsWith('dbip-asn-lite-') && f.endsWith('.csv.gz'));
    assert.ok(asnFile, '应有 ASN 库文件');
    const orgs = new Map<string, number>();
    for (const line of gunzipSync(readFileSync(join(dir, asnFile!))).toString('utf8').split('\n')) {
      if (!line) continue;
      const parts = splitCsv(line);
      const start = ipv4ToNumber(parts[0] ?? '');
      const org = (parts[3] ?? '').trim();
      if (start === null || !org) continue;
      const end = ipv4ToNumber(parts[1] ?? '');
      if (end !== null) orgs.set(org, (orgs.get(org) ?? 0) + (end - start + 1));
    }
    let flaggedOrgs = 0;
    let flaggedV4 = 0;
    for (const [org, size] of orgs) {
      if (!hostingOrgName(org)) continue;
      flaggedOrgs += 1;
      flaggedV4 += size;
    }
    assert.ok(flaggedOrgs > 300, `命中机构太少（${flaggedOrgs}），正则可能坏了`);
    assert.ok(flaggedOrgs < 30_000, `命中机构太多（${flaggedOrgs}/${orgs.size}），正则可能匹配到一切`);
    assert.ok(flaggedV4 > 250_000_000, `命中的 IPv4 地址太少（${flaggedV4}）`);
    assert.ok(flaggedV4 < 450_000_000, `命中的 IPv4 地址太多（${flaggedV4}）`);
  });
});
