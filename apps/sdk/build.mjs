// 把 src/entries 下的三个入口打成浏览器里直接能用的脚本，输出到 dist/。
//   shield-page.js  拦截式挑战页用（整站代理、托管挑战页）
//   shield.js       嵌入式防护盾（放在网站自己的页面里）
//   captcha.js      人机验证组件
// 每个文件有两个地址：带版本号的 dist/v/<build>/xxx.js（内容不变，缓存一年）和不带版本的 dist/xxx.js（每次向服务器确认）。
// 版本号是三个文件内容的哈希，内容不变版本号就不变。
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = dirname(fileURLToPath(import.meta.url));
const outdir = resolve(root, 'dist');
const entries = { 'shield-page': 'src/entries/page.ts', shield: 'src/entries/shield.ts', captcha: 'src/entries/captcha.ts' };

const result = await build({
  entryPoints: Object.fromEntries(Object.entries(entries).map(([name, file]) => [name, resolve(root, file)])),
  outdir,
  bundle: true,
  minify: true,
  sourcemap: false,
  format: 'iife',
  target: ['es2020'],
  charset: 'utf8',
  legalComments: 'none',
  banner: { js: '/* M-Shield client script. https://github.com/ (placeholder) */' },
  logLevel: 'warning',
  write: false,
});

const outputs = result.outputFiles.filter((f) => f.path.endsWith('.js'));
const hash = createHash('sha256');
for (const f of outputs.sort((a, b) => a.path.localeCompare(b.path))) hash.update(f.contents);
const buildId = hash.digest('hex').slice(0, 10);

rmSync(outdir, { recursive: true, force: true });
mkdirSync(join(outdir, 'v', buildId), { recursive: true });
for (const f of outputs) {
  const name = f.path.split(/[\\/]/).pop();
  writeFileSync(join(outdir, name), f.contents);
  writeFileSync(join(outdir, 'v', buildId, name), f.contents);
  console.log(`${name.padEnd(18)} ${(f.contents.length / 1024).toFixed(1)} KB`);
}
writeFileSync(join(outdir, 'build.json'), JSON.stringify({ build: buildId, files: outputs.map((f) => f.path.split(/[\\/]/).pop()) }, null, 2));
// public/ 下的静态文件（网站图标等）原样复制。
const publicDir = resolve(root, 'public');
if (existsSync(publicDir)) {
  for (const name of readdirSync(publicDir)) {
    copyFileSync(join(publicDir, name), join(outdir, name));
    console.log(`${name.padEnd(18)} (public)`);
  }
}
console.log(`build ${buildId} -> ${outdir}`);
