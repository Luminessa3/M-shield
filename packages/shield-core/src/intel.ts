import { ipInCidr } from './ip';
import { signal, type Signal } from './types';

/**
 * 零预算版的「公开威胁情报」：三张小清单 + 三个信号。
 *
 * 我们没有商业 IP 信誉库，也不联网抓数据（线上构建不一定出得去，而且第三方库的来源许可说不清），
 * 所以这里放的是**可以在代码里人工维护的小清单**：
 *   1. 数据中心 / 云厂商的常见网段（来自各家公开的地址段登记，挑了用得最多的那些）；
 *   2. Tor 出口密集的网段；
 *   3. 已知扫描器的 UA。
 *
 * 必须说清楚的三条：
 *   - **这是子集，不是完整的 IP 库。** 每类都远少于真实规模，只覆盖最常见的那部分；没命中不代表清白。
 *   - 云厂商的网段会被转租给别人，Tor 出口天天在变，所以命中只**加分**（20–60），不直接拦。
 *   - 清单是静态常量：改它要发版。真要维护，应该换成从站点名单里加，这里只是「开箱即用的底噪」。
 */

/**
 * 数据中心 / 云厂商常见的网段。按厂商分组，方便以后按厂商调整。
 * 2026-12 从各家的公开地址段说明里挑的高频段；只收 /16 及以上粒度的、整段都属于该厂商的。
 */
export const DATACENTER_CIDRS: readonly string[] = [
  // Amazon AWS
  '52.0.0.0/8',
  '54.0.0.0/8',
  '18.128.0.0/9',
  '34.192.0.0/10',
  '35.152.0.0/13',
  // AWS CloudFront
  '13.32.0.0/15',
  '13.224.0.0/14',
  // Google Cloud
  '34.64.0.0/10',
  '35.184.0.0/13',
  '35.192.0.0/12',
  '35.224.0.0/12',
  '104.154.0.0/15',
  '104.196.0.0/14',
  '130.211.0.0/16',
  '146.148.0.0/17',
  // Microsoft Azure
  '13.64.0.0/11',
  '20.0.0.0/8',
  '40.64.0.0/10',
  '65.52.0.0/14',
  '104.40.0.0/13',
  '168.61.0.0/16',
  '191.232.0.0/13',
  // 阿里云
  '47.52.0.0/16',
  '47.74.0.0/15',
  '47.88.0.0/14',
  '47.96.0.0/12',
  '59.110.0.0/16',
  '106.14.0.0/16',
  '120.24.0.0/14',
  // 腾讯云
  '43.128.0.0/10',
  '118.24.0.0/14',
  '119.28.0.0/16',
  '129.226.0.0/16',
  '132.232.0.0/16',
  '150.109.0.0/16',
  // 华为云
  '119.3.0.0/16',
  '121.36.0.0/16',
  // DigitalOcean
  '45.55.0.0/16',
  '46.101.0.0/16',
  '68.183.0.0/16',
  '104.131.0.0/16',
  '138.197.0.0/16',
  '142.93.0.0/16',
  '143.110.0.0/16',
  '157.245.0.0/16',
  '159.203.0.0/16',
  '161.35.0.0/16',
  '164.90.0.0/16',
  '165.227.0.0/16',
  '167.71.0.0/16',
  '167.99.0.0/16',
  '174.138.0.0/17',
  '178.62.0.0/16',
  '188.166.0.0/16',
  '206.189.0.0/16',
  // Hetzner
  '5.9.0.0/16',
  '49.12.0.0/16',
  '65.108.0.0/16',
  '78.46.0.0/15',
  '88.198.0.0/16',
  '91.107.0.0/16',
  '94.130.0.0/16',
  '95.216.0.0/16',
  '116.202.0.0/16',
  '116.203.0.0/16',
  '128.140.0.0/17',
  '135.181.0.0/16',
  '138.201.0.0/16',
  '142.132.0.0/16',
  '144.76.0.0/16',
  '148.251.0.0/16',
  '157.90.0.0/16',
  '159.69.0.0/16',
  '162.55.0.0/16',
  '167.235.0.0/16',
  '168.119.0.0/16',
  '176.9.0.0/16',
  '188.40.0.0/16',
  '195.201.0.0/16',
  // OVH
  '51.38.0.0/16',
  '51.68.0.0/16',
  '51.75.0.0/16',
  '51.83.0.0/16',
  '51.89.0.0/16',
  '51.91.0.0/16',
  '51.161.0.0/16',
  '51.178.0.0/16',
  '51.195.0.0/16',
  '51.210.0.0/16',
  '51.254.0.0/16',
  '54.36.0.0/14',
  '91.121.0.0/16',
  '94.23.0.0/16',
  '135.125.0.0/16',
  '137.74.0.0/16',
  '141.94.0.0/16',
  '145.239.0.0/16',
  '146.59.0.0/16',
  '147.135.0.0/16',
  '149.202.0.0/16',
  '151.80.0.0/16',
  '164.132.0.0/16',
  '176.31.0.0/16',
  '178.32.0.0/15',
  // Vultr
  '45.32.0.0/16',
  '45.63.0.0/16',
  '45.76.0.0/16',
  '66.42.0.0/16',
  '95.179.0.0/16',
  '104.156.0.0/16',
  '108.61.0.0/16',
  '136.244.0.0/16',
  '139.180.0.0/16',
  '144.202.0.0/16',
  '149.28.0.0/16',
  '155.138.0.0/16',
  '158.247.0.0/16',
  '167.179.0.0/16',
  '207.246.64.0/18',
  '209.250.0.0/16',
  // Linode / Akamai
  '45.33.0.0/16',
  '45.56.0.0/16',
  '45.79.0.0/16',
  '50.116.0.0/16',
  '66.175.208.0/20',
  '69.164.192.0/18',
  '96.126.96.0/19',
  '139.162.0.0/16',
  '172.104.0.0/15',
  '173.255.192.0/18',
  '176.58.96.0/19',
  '178.79.128.0/18',
  '192.155.80.0/20',
  '198.74.48.0/20',
  // Oracle Cloud
  '129.146.0.0/16',
  '132.145.0.0/16',
  '140.91.0.0/16',
  '150.136.0.0/16',
  '152.67.0.0/16',
  '158.101.0.0/16',
  '168.138.0.0/16',
  '193.122.0.0/16',
];

/**
 * Tor 出口密集的网段（子集）。Tor 出口每天在变，这份清单只是「公开统计里最常见的几段」，
 * 不做完整覆盖，也不能当作「不在名单里就不是 Tor」。真正要拦 Tor 得用平台给的 ASN/地理信息或专用出口名单。
 */
export const TOR_EXIT_CIDRS: readonly string[] = [
  // F3 Netze e.V.：公开统计里 Tor 出口最密集的一段。
  '185.220.100.0/22',
  // DFRI：同样以大量 Tor 出口著称。
  '171.25.193.0/24',
  // torservers.net 的常用网段。
  '176.10.104.0/21',
];

/**
 * 已知扫描器 / 漏洞扫描工具的 UA 片段（子集）。这些名字出现在 UA 里基本没有正常访客的可能，
 * 但一个会改 UA 的扫描器就绕开了——所以它只是「免费的一层」，真正的拦截面在蜜罐路径和扫描特征上。
 */
export const SCANNER_UA_PATTERNS: ReadonlyArray<{ re: RegExp; name: string }> = [
  { re: /sqlmap/i, name: 'sqlmap' },
  { re: /nikto/i, name: 'Nikto' },
  { re: /nmap\s*scripting\s*engine|nsr\/\d/i, name: 'Nmap NSE' },
  { re: /masscan/i, name: 'masscan' },
  { re: /zgrab/i, name: 'zgrab' },
  { re: /nuclei/i, name: 'Nuclei' },
  { re: /xray\/|xpoc/i, name: 'xray' },
  { re: /nessus/i, name: 'Nessus' },
  { re: /openvas|greenbone/i, name: 'OpenVAS' },
  { re: /acunetix|netsparker|invicti/i, name: '商业扫描器' },
  { re: /wpscan/i, name: 'WPScan' },
  { re: /dirbuster|gobuster|feroxbuster|ffuf|wfuzz|dirb\//i, name: '目录爆破工具' },
  { re: /censys|shodan|zoomeye|binaryedge|expanse|internet-measurement/i, name: '测绘引擎' },
];

/** UA 命中已知扫描器时返回它的名字。 */
export function scannerUaName(ua: string): string | null {
  const hit = SCANNER_UA_PATTERNS.find((p) => p.re.test(ua));
  return hit ? hit.name : null;
}

/** IP 是不是落在一组 CIDR 里（任何一条命中就算）。 */
export function ipInAny(ip: string | null, cidrs: readonly string[]): string | null {
  if (!ip) return null;
  return cidrs.find((cidr) => ipInCidr(ip, cidr)) ?? null;
}

/**
 * 公开名单对应的信号。三条都是「便宜的加分项」，加起来 20 + 35 + 60，单独任何一条都到不了拒绝阈值。
 * 不命中时也留在列表里（weight 保留、hit 为 false），控制台能看到查过了。
 *
 * asnOrg 来自离线 IP 库（DB-IP Lite 的机构名），有它时「机房」按机构名认，比静态网段清单准得多；
 * 没有库时才退回网段清单。
 */
export function networkIntelSignals(ip: string | null, ua: string, asnOrg: string | null = null): Signal[] {
  const hostingCidr = ipInAny(ip, DATACENTER_CIDRS);
  const hosting = hostingOrgName(asnOrg);
  const hostingDetail = hosting
    ? `${asnOrg} 是${hosting.label}的登记名`
    : hostingCidr
      ? `${ip} 落在数据中心/云厂商的网段 ${hostingCidr}`
      : null;
  const tor = ipInAny(ip, TOR_EXIT_CIDRS);
  const scanner = scannerUaName(ua);
  return [
    signal('net.hosting', 20, hostingDetail !== null, hostingDetail ?? undefined),
    signal('net.tor', 35, tor !== null, tor ? `${ip} 落在 Tor 出口密集的网段 ${tor}` : undefined),
    signal('ua.scan', 60, scanner !== null, scanner ? `UA 是已知扫描器：${scanner}` : undefined),
  ];
}

/**
 * 从 ASN 机构名里认出「数据中心 / 云厂商」。两层：
 *   1. 品牌：按各家在 RIR 的登记名写的关键字，命中后能说出是哪家（事件详情里看着明白）。
 *   2. 通用词：hosting / data center / cloud / server / vps / colocation / dedicated / idc。
 *      全世界有一千多家小机房，品牌表列不完，它们的名字里几乎都带这几个词——而便宜的 VPS 正是脚本最常出没的地方。
 *
 * 这套规则是 2026-12 拿 DB-IP Lite 的全部 7.4 万个机构名逐条核对出来的，几处容易误伤的写法都收窄了：
 *   - amazon：只认 Amazon.com / Amazon Data|Web|Technologies|Cloud，不认巴西亚马逊州（Amazonas）的法院、银行、小运营商；
 *   - aws：必须是独立的词（"PAWS" 不算）；
 *   - azure：必须是独立的词（波兰人名 Mazurek 不算）；ucloud：必须是独立的词（JiuCloud 不算）；
 *   - constant：只认 Vultr 的登记名 "The Constant Company"（罗马尼亚康斯坦察港、各种人名不算）；
 *   - oracle：只认 Oracle Corporation / Svenska / International / Cloud。
 * 有意不算机房的大户：Apple（iCloud 私密中继的用户从它的地址段出去，是真人）、各家家宽运营商、骨干网、企业和校园网。
 * 仍然只是启发式：命中只加分，不直接拦；没命中不代表清白。
 */
const HOSTING_BRANDS: ReadonlyArray<{ re: RegExp; name: string }> = [
  { re: /\bamazon\.com\b|\bamazon (data|web|technologies|cloud)\b|\baws\b/i, name: 'Amazon AWS' },
  { re: /\bgoogle llc\b|\bgoogle cloud\b|\bgcp\b/i, name: 'Google Cloud' },
  { re: /\bmicrosoft\b|\bazure\b/i, name: 'Microsoft Azure' },
  { re: /\balibaba\b|\baliyun\b|阿里云/i, name: '阿里云' },
  { re: /\btencent\b|腾讯云/i, name: '腾讯云' },
  { re: /\bhuawei\b|华为云/i, name: '华为云' },
  { re: /\bbytedance\b|\bvolcano engine\b|\bvolcengine\b|字节跳动|火山引擎/i, name: '字节跳动云 / 火山引擎' },
  { re: /\bbaidu\b|百度云/i, name: '百度云' },
  { re: /\bjingdong\b|\bjd cloud\b|京东云/i, name: '京东云' },
  { re: /\bkingsoft\b|\bksyun\b|金山云/i, name: '金山云' },
  { re: /\bucloud\b|优刻得/i, name: 'UCloud' },
  { re: /\bqiniu\b|七牛云/i, name: '七牛云' },
  { re: /\bdigitalocean\b/i, name: 'DigitalOcean' },
  { re: /\bhetzner\b/i, name: 'Hetzner' },
  { re: /\bovh\b|\bovhcloud\b/i, name: 'OVH' },
  { re: /\bvultr\b|\bconstant company\b/i, name: 'Vultr' },
  { re: /\blinode\b|\bakamai\b/i, name: 'Linode / Akamai' },
  { re: /\boracle (corporation|svenska|international|cloud)\b/i, name: 'Oracle Cloud' },
  { re: /\bcloudflare\b/i, name: 'Cloudflare' },
  { re: /\bleaseweb\b/i, name: 'LeaseWeb' },
  { re: /\bchoopa\b/i, name: 'Choopa' },
  { re: /\bcontabo\b/i, name: 'Contabo' },
  { re: /\bscaleway\b|\bonline s\.a\.s\b|\bdedibox\b/i, name: 'Scaleway' },
  { re: /\bibm cloud\b|\bsoftlayer\b/i, name: 'IBM Cloud' },
  { re: /\bgodaddy\b/i, name: 'GoDaddy' },
  { re: /\brackspace\b/i, name: 'Rackspace' },
  { re: /\bg-core\b/i, name: 'G-Core Labs' },
  { re: /\bm247\b/i, name: 'M247' },
  { re: /\bdatacamp\b/i, name: 'Datacamp / CDNext' },
  { re: /\bzenlayer\b/i, name: 'Zenlayer' },
  { re: /\bnetcup\b/i, name: 'netcup' },
  { re: /\binfomaniak\b/i, name: 'Infomaniak' },
  { re: /\bclouvider\b/i, name: 'Clouvider' },
  { re: /\bionos\b|\b1&1 internet\b/i, name: 'IONOS / 1&1' },
  { re: /\bhostwinds\b/i, name: 'Hostwinds' },
  { re: /\bliquid web\b/i, name: 'Liquid Web' },
  { re: /\bunified layer\b|\bendurance (international|global)\b/i, name: 'Endurance / Unified Layer' },
  { re: /\bpsychz\b/i, name: 'Psychz Networks' },
  { re: /\bmultacom\b/i, name: 'Multacom' },
  { re: /\bkrypt technologies\b/i, name: 'Krypt Technologies' },
  { re: /\b21vianet\b|\b21 vianet\b/i, name: '世纪互联 21Vianet' },
  { re: /\binspur\b/i, name: '浪潮 Inspur' },
  { re: /\bnaver cloud\b|\bnhn ?cloud\b/i, name: 'Naver Cloud' },
  { re: /\byandex\.? ?cloud\b/i, name: 'Yandex Cloud' },
  { re: /\bdmit\b/i, name: 'DMIT' },
  { re: /\bcloudie\b/i, name: 'Cloudie' },
  { re: /\bhostinger\b/i, name: 'Hostinger' },
];

const HOSTING_GENERIC_RE = /\bhosting\b|\bhost\b(?!el)|\bdata ?cent(er|re)s?\b|\bcloud\b|\bservers?\b|\bvps\b|\bcolocation\b|\bco-location\b|\bdedicated\b|\bidc\b/i;
const HOSTING_GENERIC_LABEL = '数据中心 / 云厂商';

export interface HostingOrg {
  /** 给人看的名字：品牌名，或者通用的「数据中心 / 云厂商」。 */
  label: string;
  /** 认出它的是哪一层：品牌登记名，还是名字里的通用词。 */
  by: 'brand' | 'generic';
}

/** 机构名像是数据中心 / 云厂商时返回它的名字；没命中或没有机构名返回 null。 */
export function hostingOrgName(org: string | null | undefined): HostingOrg | null {
  if (!org) return null;
  const brand = HOSTING_BRANDS.find((p) => p.re.test(org));
  if (brand) return { label: brand.name, by: 'brand' };
  return HOSTING_GENERIC_RE.test(org) ? { label: HOSTING_GENERIC_LABEL, by: 'generic' } : null;
}
