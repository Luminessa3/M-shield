/**
 * 打发布包：把控制面 + 防护盾服务、浏览器脚本、题目素材、控制台打成一个可以直接部署的目录。
 *
 *   pnpm release            会先检查三样东西在不在，缺了会告诉你先跑哪条命令
 *     pnpm sdk               浏览器脚本 → apps/sdk/dist
 *     pnpm assets            题目素材 → apps/api/assets
 *     pnpm build             控制台 → apps/console/dist
 *
 * 产物在 apps/api/release/：
 *   server.mjs      服务（esbuild 打成一个文件，面向 Node 20；pg 已打进去，只有 PGlite 留在外部）
 *   client/         浏览器脚本和图标
 *   assets/         题目素材
 *   console/        控制台的页面
 *   mshield.env     生产配置（含密钥，不进版本库），run.sh 启动时加载
 *                   （校验数据库服务器用的根证书不在这里：平台不允许源码包里有 .pem，公开的 CA 证书内置在 src/db/db.ts）
 *   run.sh          启动脚本；build.sh 是平台部署时跑的：装 PGlite，再把文件挪到 dist/
 *   mshield-release.zip  上传给平台用的压缩包
 *   本地验证用的 node_modules/（平台禁止源码包带它，上传前的目录里不放）
 *
 * 用环境变量 MESHIELD_RELEASE_ENV 指定用哪份配置（默认 apps/api/.env.prod）。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const apiRoot = resolve(here, '..');
const repo = resolve(apiRoot, '..', '..');
const sdkDist = join(repo, 'apps', 'sdk', 'dist');
const consoleDist = join(repo, 'apps', 'console', 'dist');
const assetsDir = join(apiRoot, 'assets');
const release = join(apiRoot, 'release');
const envFile = resolve(process.env.MESHIELD_RELEASE_ENV ?? join(apiRoot, '.env.prod'));

const need = (path, hint) => {
  if (!existsSync(path)) {
    console.error(`缺少 ${path}\n  先运行：${hint}`);
    process.exit(1);
  }
};
need(join(sdkDist, 'build.json'), 'pnpm sdk');
need(join(assetsDir, 'puzzles', 'index.json'), 'pnpm assets');
need(join(consoleDist, 'index.html'), 'pnpm build');
need(envFile, '准备一份生产配置（apps/api/.env.prod）');

rmSync(release, { recursive: true, force: true });
mkdirSync(release, { recursive: true });

// ---------- 1. 服务 ----------
const t0 = Date.now();
// pg 是纯 JS，直接打进去。只有 PGlite 留在外部：它带着十几兆的 WASM，没法打包，由平台在构建阶段（build.sh）安装。
// 平台不允许源码包里带 node_modules。装不上也不要紧：接了外部 Postgres 就用不到 PGlite。
await build({
  entryPoints: [join(apiRoot, 'src', 'main.ts')],
  outfile: join(release, 'server.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  legalComments: 'none',
  logLevel: 'warning',
  external: ['@electric-sql/pglite'],
  banner: {
    // 有的 CommonJS 依赖会在运行时动态 require（比如 pg 会试探性地加载 pg-native）。ESM 里没有 require，这里补一个。
    js: "import { createRequire as __mshieldCreateRequire } from 'node:module'; const require = __mshieldCreateRequire(import.meta.url);",
  },
});
console.log(`server.mjs        ${Math.round(readFileSync(join(release, 'server.mjs')).length / 1024)} KB（${Date.now() - t0} ms）`);

// ---------- 2. 静态部分 ----------
cpSync(sdkDist, join(release, 'client'), { recursive: true });
cpSync(assetsDir, join(release, 'assets'), { recursive: true });
cpSync(consoleDist, join(release, 'console'), { recursive: true });
const sizeOf = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .reduce((s, d) => s + readFileSync(join(d.parentPath ?? d.path, d.name)).length, 0);
console.log(`client/           ${(sizeOf(join(release, 'client')) / 1024).toFixed(0)} KB`);
console.log(`assets/           ${(sizeOf(join(release, 'assets')) / 1024 / 1024).toFixed(1)} MB`);
console.log(`console/          ${(sizeOf(join(release, 'console')) / 1024 / 1024).toFixed(1)} MB`);
// 校验数据库服务器用的根证书不进发布包：平台不允许源码包里出现 .pem 文件（2026-12-21 部署时被拒：
// HIGH_RISK_FILE: certs/supabase-root-2021-ca.pem）。公开的 CA 证书内置在 src/db/db.ts 里，连接串写 sslrootcert=builtin:<名字>。

// ---------- 3. 依赖声明、配置、脚本 ----------
const apiPkg = JSON.parse(readFileSync(join(apiRoot, 'package.json'), 'utf8'));
// node_modules 不进发布包（平台禁止）。PGlite 由平台在构建阶段安装，见 build.sh。
writeFileSync(
  join(release, 'package.json'),
  JSON.stringify({ name: 'mshield', version: apiPkg.version, private: true, type: 'module', dependencies: { '@electric-sql/pglite': apiPkg.dependencies['@electric-sql/pglite'] } }, null, 2),
);

const env = readFileSync(envFile, 'utf8');
// 配置不写成点开头的 .env：平台的打包器会不会带上这种文件没有验证过。改成普通文件名，run.sh 启动时加载。
// 每个值都加上单引号：run.sh 是用 POSIX shell「点进来」加载的，值里不加引号的话，连接串里的 & 会被 shell 当成「放到后台运行」，
// 变量就丢了（2026-12-21 线上就是这样：MESHIELD_DATABASE_URL 没生效，服务悄悄用回了临时库）。
const quoteForSh = (value) => "'" + value.replace(/'/g, "'\\''") + "'";
const envEntries = env
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line !== '' && !line.startsWith('#'))
  .map((line) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) return null;
    let value = m[2];
    // 源文件里带引号的值去掉引号（和 dotenv 的读法一致），输出时统一按 shell 的规则重新加引号。
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) value = value.slice(1, -1);
    return [m[1], value];
  })
  .filter((entry) => entry !== null);
const envMap = new Map(envEntries);
envMap.set('NODE_ENV', 'production');
const envLines = [...envMap].map(([key, value]) => `${key}=${quoteForSh(value)}`);
// 连接串里的 sslrootcert 只有三种写法能在线上跑：builtin:<名字>（内置证书）、绝对路径、发布包里确实有的相对路径。
// 本地能连上不代表线上能连上，所以在这里就拦住。
const sslRoot = /sslrootcert=([^&\s"']+)/.exec(env)?.[1];
if (sslRoot && !sslRoot.startsWith('builtin:') && !/^[a-zA-Z]:[\\/]|^\//.test(sslRoot) && !existsSync(join(release, ...sslRoot.split('/')))) {
  console.error(`MESHIELD_DATABASE_URL 引用了根证书 ${sslRoot}，但发布包里没有它（根证书文件不能进发布包）。改用内置的：sslrootcert=builtin:<名字>，见 src/db/db.ts。`);
  process.exit(1);
}
// 发布包里不该有任何证书、密钥文件：平台会拒绝整个部署。
for (const dir of [release]) {
  const bad = readdirSync(dir, { recursive: true }).map((d) => String(d)).filter((d) => /\.(pem|key|crt|cer|p12|pfx)$/i.test(d));
  if (bad.length > 0) {
    console.error(`发布包里有证书或密钥文件，平台会拒绝：${bad.join('、')}`);
    process.exit(1);
  }
}
writeFileSync(join(release, 'mshield.env'), [`# M-Shield 生产配置。由 scripts/build-release.mjs 从 ${envFile} 生成。`, '# 每个值都用单引号包着：run.sh 用 POSIX shell 加载这个文件，不加引号的话值里的 & 会让变量丢失。', ...envLines, ''].join('\n'));

// 光看文件不算数：用真实的 POSIX shell 按 run.sh 的方式加载一遍，逐个变量比对。本机没有 sh 就跳过并说明。
{
  const sh = ['sh', 'C:/Program Files/Git/bin/sh.exe', 'C:/Program Files/Git/usr/bin/sh.exe', '/bin/sh'].find((candidate) => {
    if (candidate === 'sh') {
      const found = spawnSync('sh', ['-c', 'true'], { encoding: 'utf8' });
      return found.status === 0;
    }
    return existsSync(candidate);
  });
  if (!sh) {
    console.warn('没有找到 POSIX sh，没法实际加载 mshield.env 验证。发布前请在有 sh 的机器上再打一次包。');
  } else {
    const keys = [...envMap.keys()];
    // 每个变量一行，用不会出现在值里的分隔标记隔开，免得值里的换行把输出弄乱。
    const script = ['set -e', 'set -a', '. ./mshield.env', 'set +a', ...keys.map((key) => `printf '%s\\000' "$${key}"`)].join('\n');
    const loaded = spawnSync(sh, ['-c', script], { cwd: release, encoding: 'utf8' });
    if (loaded.status !== 0) {
      console.error(`用 sh 加载 mshield.env 失败（退出码 ${loaded.status}）：${loaded.stderr.trim().slice(0, 400)}`);
      process.exit(1);
    }
    const values = loaded.stdout.split('\x00');
    const wrong = keys.filter((key, i) => values[i] !== envMap.get(key));
    if (wrong.length > 0) {
      console.error(`mshield.env 经 sh 加载后，这些变量的值不对（多半是值里有 shell 的特殊字符）：${wrong.join('、')}`);
      process.exit(1);
    }
    console.log(`mshield.env        ${keys.length} 项，已用 sh 实际加载并逐项比对`);
  }
}

// 平台在构建阶段执行 build.sh，把它输出的 dist/ 当作运行目录；运行时在 dist/ 里执行 ./run.sh。
// 这两个文件只能是 LF 行尾、纯 ASCII：平台的 shell 按字节读，CRLF 会让 shebang 失效。
const runSh = [
  '#!/bin/sh',
  '# M-Shield entry point. The platform runs ./run.sh from the directory that contains the files.',
  'set -e',
  'cd "$(dirname "$0")"',
  '# Load production config (KEY=value lines) into the environment.',
  'set -a',
  '. ./mshield.env',
  'set +a',
  'export NODE_ENV=production',
  'export HOST=0.0.0.0',
  '# The platform tells the port through _FAAS_RUNTIME_PORT; fall back to PORT or 8000.',
  'PORT="${PORT:-${_FAAS_RUNTIME_PORT:-8000}}"',
  'export PORT',
  'exec node server.mjs',
  '',
].join('\n');
const buildSh = [
  '#!/bin/sh',
  '# M-Shield build step on the platform: install the one dependency that cannot be bundled, then move everything into dist/.',
  'set -e',
  'echo "[mshield build] start pwd=$(pwd) node=$(node -v)"',
  '# PGlite is the in-process Postgres used only when no external database is configured.',
  '# It ships WASM files that cannot be bundled into server.mjs. If the install fails (no network), the service still',
  '# runs as long as MESHIELD_DATABASE_URL points to an external Postgres.',
  'if npm install --omit=dev --no-audit --no-fund --no-package-lock --ignore-scripts --loglevel=error --no-progress; then',
  '  echo "[mshield build] pglite installed"',
  'else',
  '  echo "[mshield build] WARN: npm install failed; PGlite is unavailable, an external Postgres is required"',
  '  rm -rf node_modules',
  'fi',
  'rm -rf dist',
  'mkdir -p dist',
  'find . -maxdepth 1 -mindepth 1 ! -name dist -exec cp -R {} dist/ \\;',
  'echo "[mshield build] done: $(ls -1 dist | tr "\\n" " ")"',
  '',
].join('\n');
writeFileSync(join(release, 'run.sh'), runSh);
writeFileSync(join(release, 'build.sh'), buildSh);

// zip 放在 release 外面，免得把自己打进去。
// 用 tar 来打：Windows 自带的是 bsdtar，按扩展名能直接出 zip，路径分隔符是 /，点开头的文件（.env）也不会漏。
// （PowerShell 的 Compress-Archive 在 5.1 里会用反斜杠当路径分隔符，解到 Linux 上文件名就坏了。）
const zip = join(apiRoot, 'mshield-release.zip');
rmSync(zip, { force: true });
execFileSync('tar', ['-a', '-c', '-f', zip, '-C', release, '.'], { stdio: 'inherit' });
const entries = execFileSync('tar', ['-t', '-f', zip], { encoding: 'utf8' }).split('\n').map((s) => s.trim()).filter(Boolean);
const has = (name) => entries.some((e) => e === name || e === `./${name}`);
for (const must of ['mshield.env', 'run.sh', 'build.sh', 'server.mjs', 'package.json', 'client/build.json', 'assets/puzzles/index.json', 'console/index.html']) {
  if (!has(must)) {
    console.error(`压缩包里缺少 ${must}`);
    process.exit(1);
  }
}
if (entries.some((e) => e.includes('\\'))) {
  console.error('压缩包里有反斜杠路径，解压到 Linux 上会坏');
  process.exit(1);
}
// 离线 IP 库（DB-IP Lite，CC BY 4.0）随素材目录走。有库就必须同时带上署名文件；没库不拦，只提醒。
const geoEntries = entries.filter((e) => /^\.\/?assets\/geo\/dbip-(asn|country)-lite-\d{4}-\d{2}\.csv\.gz$/.test(e));
if (geoEntries.length > 0 && !has('assets/geo/LICENSE.txt')) {
  console.error('离线 IP 库（DB-IP Lite，CC BY 4.0）在包里，但缺少署名文件 assets/geo/LICENSE.txt');
  process.exit(1);
}
if (geoEntries.length === 0) {
  console.log('提示：发布包里没有离线 IP 库，ASN / 国家规则和机房识别只认边缘透传的头。要带上就先执行 pnpm --filter @mshield/api geoip。');
} else {
  const months = new Set(geoEntries.map((e) => /\d{4}-\d{2}/.exec(e)?.[0]));
  console.log(`assets/geo/        离线 IP 库 ${[...months].join(' + ')}（DB-IP Lite，CC BY 4.0）`);
  if (months.size !== 1) console.error('注意：离线 IP 库两个文件的月份不一致，运行时以各自的最新月份为准');
}
console.log(`mshield-release.zip  ${entries.length} 项，${(readFileSync(zip).length / 1024 / 1024).toFixed(1)} MB`);
console.log(`\n发布包已生成：${release}`);
console.log('本地验证：cd apps/api/release && PORT=4788 node server.mjs');
