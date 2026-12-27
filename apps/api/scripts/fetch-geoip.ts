/**
 * 更新离线 IP 库（DB-IP Lite，CC BY 4.0）。
 *
 *   pnpm --filter @mshield/api geoip              # 本月；本月的文件还没发布（月初几天）就自动试上个月
 *   pnpm --filter @mshield/api geoip 2026-11     # 指定月份
 *
 * 下载 ASN 库和国家库两个 .csv.gz，删掉其它月份的旧文件。文件随发布包一起走
 * （发布包源码上限 250 MB，这两个文件共约 12 MB）。
 *
 * 下载之后会校验：能解压、行数够多、第一行是「地址,地址,…」的格式。校验不过就删掉文件、退出码 1——
 * 免得把一个 HTML 错误页当成数据库提交进仓库，到启动时才炸。
 *
 * 默认写到源码树的 apps/api/assets/geo/（随发布包走）；设了 MESHIELD_GEO_DIR（比如指向数据卷）就写到那里。
 * 需要代理时设 HTTPS_PROXY：Node 的 fetch 不读环境变量里的代理，所以直连失败后会用 curl 带代理重试。
 *
 * 许可：DB-IP Lite 是 CC BY 4.0，要求署名。见同目录的 LICENSE.txt、控制台的隐私页和使用说明。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

const dir = process.env.MESHIELD_GEO_DIR?.trim() || resolve(import.meta.dirname, '..', 'assets', 'geo');
mkdirSync(dir, { recursive: true });

const now = new Date();
const monthOf = (d: Date): string => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const arg = process.argv[2];
const candidates = arg ? [arg] : [monthOf(now), monthOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)))];
for (const m of candidates) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) {
    console.error(`月份不对：${m}，应形如 2026-11`);
    process.exit(1);
  }
}

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || '';
const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';

/** 下载一个文件。404 返回 'missing'（调用方据此换月份），其它失败返回 'error'，成功返回 'ok'。 */
async function download(url: string, target: string): Promise<'ok' | 'missing' | 'error'> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (res.ok) {
      writeFileSync(target, Buffer.from(await res.arrayBuffer()));
      return 'ok';
    }
    if (res.status === 404) return 'missing';
    console.error(`${url}: HTTP ${res.status}`);
  } catch (err) {
    console.error(`${url}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!proxy) return 'error';
  console.log(`用代理重试：${proxy}`);
  try {
    execFileSync(curl, ['-x', proxy, '-fsSL', '--max-time', '300', '-o', target, url], { stdio: 'inherit' });
    return 'ok';
  } catch (err) {
    console.error(`curl 也失败：${err instanceof Error ? err.message : String(err)}`);
    return 'error';
  }
}

/** 解压并校验行数和第一行的格式；不合法抛错。 */
function validate(file: string, name: string): number {
  const lines = gunzipSync(readFileSync(file)).toString('utf8').split('\n');
  const first = lines[0] ?? '';
  const ip = '(?:\\d{1,3}(?:\\.\\d{1,3}){3}|[0-9a-f:]{2,39})';
  if (!new RegExp(`^${ip},${ip},`).test(first)) throw new Error(`第一行不是地址区间：${JSON.stringify(first.slice(0, 80))}`);
  if (lines.length < 100_000) throw new Error(`只有 ${lines.length} 行，太少`);
  return lines.length;
}

let done = false;
for (const month of candidates) {
  const files = [`dbip-asn-lite-${month}.csv.gz`, `dbip-country-lite-${month}.csv.gz`];
  const results: Array<'ok' | 'missing' | 'error'> = [];
  for (const file of files) {
    const target = join(dir, file);
    const r = await download(`https://download.db-ip.com/free/${file}`, target);
    results.push(r);
    if (r !== 'ok') {
      rmSync(target, { force: true });
      break;
    }
    try {
      const lines = validate(target, file);
      console.log(`${file} 已下载：${lines} 行，${(statSync(target).size / 1048576).toFixed(1)} MB`);
    } catch (err) {
      console.error(`${file} 校验不过：${err instanceof Error ? err.message : String(err)}`);
      rmSync(target, { force: true });
      results.push('error');
      break;
    }
  }
  if (results.every((r) => r === 'ok') && results.length === 2) {
    for (const name of readdirSync(dir)) {
      if (/^dbip-(asn|country)-lite-\d{4}-\d{2}\.csv\.gz$/.test(name) && !name.endsWith(`-${month}.csv.gz`)) {
        rmSync(join(dir, name));
        console.log(`删掉旧文件：${name}`);
      }
    }
    console.log(`离线 IP 库已更新到 ${month}（DB-IP Lite，CC BY 4.0）。提交前跑一遍 pnpm --filter @mshield/api exec node --import tsx --test test/geo.test.ts`);
    done = true;
    break;
  }
  if (results.includes('missing') && candidates.indexOf(month) < candidates.length - 1) {
    console.log(`${month} 的文件还没发布，试上一个月`);
    continue;
  }
  break;
}
if (!done) {
  console.error(`下载失败。也可以手动从 https://db-ip.com/db/lite.php 下载后放到 ${dir}`);
  process.exit(1);
}
