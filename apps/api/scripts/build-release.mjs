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
 *   certs/          校验外部数据库服务器用的根证书（公开的 CA 证书，见 apps/api/certs/README.md）
 *   run.sh          启动脚本；build.sh 是平台部署时跑的：装 PGlite，再把文件挪到 dist/
 *   mshield-release.zip  上传给平台用的压缩包
 *   本地验证用的 node_modules/（平台禁止源码包带它，上传前的目录里不放）
 *
 * 用环境变量 MESHIELD_RELEASE_ENV 指定用哪份配置（默认 apps/api/.env.prod）。
 */
import { execFileSync } from 'node:child_process';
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
// 校验外部数据库用的根证书。不是密钥，但 MESHIELD_DATABASE_URL 会按相对路径引用它，所以必须和 server.mjs 放在一起。
const certsDir = join(apiRoot, 'certs');
if (existsSync(certsDir)) {
  cpSync(certsDir, join(release, 'certs'), { recursive: true });
  console.log(`certs/            ${(sizeOf(join(release, 'certs')) / 1024).toFixed(1)} KB`);
}

// ---------- 3. 依赖声明、配置、脚本 ----------
const apiPkg = JSON.parse(readFileSync(join(apiRoot, 'package.json'), 'utf8'));
// node_modules 不进发布包（平台禁止）。PGlite 由平台在构建阶段安装，见 build.sh。
writeFileSync(
  join(release, 'package.json'),
  JSON.stringify({ name: 'mshield', version: apiPkg.version, private: true, type: 'module', dependencies: { '@electric-sql/pglite': apiPkg.dependencies['@electric-sql/pglite'] } }, null, 2),
);

const env = readFileSync(envFile, 'utf8');
// 配置不写成点开头的 .env：平台的打包器会不会带上这种文件没有验证过。改成普通文件名，run.sh 启动时加载。
const envLines = env
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line !== '' && !line.startsWith('#'))
  .map((line) => (/^[A-Za-z_][A-Za-z0-9_]*=/.test(line) ? line : `# ${line}`));
if (!envLines.some((line) => line.startsWith('NODE_ENV='))) envLines.push('NODE_ENV=production');
else envLines[envLines.findIndex((line) => line.startsWith('NODE_ENV='))] = 'NODE_ENV=production';
// 配置里的连接串如果用 sslrootcert 指定了根证书（相对路径，相对运行目录），发布包里必须有这个文件，否则线上启动时连不上数据库。
const sslRoot = env.match(/sslrootcert=([^&\s"']+)/);
if (sslRoot && !/^[a-zA-Z]:[\\/]|^\//.test(sslRoot[1]) && !existsSync(join(release, ...sslRoot[1].split('/')))) {
  console.error(`MESHIELD_DATABASE_URL 引用了根证书 ${sslRoot[1]}，但发布包里没有它。把证书放进 apps/api/certs/ 再打包。`);
  process.exit(1);
}
writeFileSync(join(release, 'mshield.env'), [`# M-Shield 生产配置。由 scripts/build-release.mjs 从 ${envFile} 生成。`, ...envLines, ''].join('\n'));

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
console.log(`mshield-release.zip  ${entries.length} 项，${(readFileSync(zip).length / 1024 / 1024).toFixed(1)} MB`);
console.log(`\n发布包已生成：${release}`);
console.log('本地验证：cd apps/api/release && PORT=4788 node server.mjs');
