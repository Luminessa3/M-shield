/**
 * 多语言覆盖率 / 缺失 key 报告。只读文件，不改任何东西。
 *
 *   node scripts/i18n-report.mjs                 每个语言文件覆盖了多少 key
 *   node scripts/i18n-report.mjs <语言> <输出文件>  把某个语言缺的 key 导出成 JSON 数组
 *
 * key 的来源是从 src/**\/*.ts(x) 里扫出的所有 t('…') 字面量——也就是「页面上真正会用到的 key」。
 * 语言文件里的 key 也是用同样的方式反解出来的（中文原文即 key，够用且不引依赖）。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, '../src');
const locales = resolve(src, 'i18n/locales');

/** 收集源码里出现过的所有 key。 */
function collectKeys(dir, out = new Set()) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) collectKeys(full, out);
    else if (/\.tsx?$/.test(name)) {
      const text = readFileSync(full, 'utf8');
      const re = /\bt\(\s*'((?:[^'\\]|\\.)*)'/g;
      let m;
      while ((m = re.exec(text))) out.add(m[1]);
    }
  }
  return out;
}

/** 语言文件里已经写了哪些 key（'key': 或 中文标识符: 两种写法）。 */
function collectExisting(file) {
  const text = readFileSync(file, 'utf8');
  const re = /^\s{2}('((?:[^'\\]|\\.)*)'|([^:\n]+?))\s*:/gm;
  const out = new Set();
  let m;
  while ((m = re.exec(text))) out.add(m[2] ?? m[3]);
  return out;
}

const keys = [...collectKeys(src)].sort();
const [, , only, outFile] = process.argv;

if (only && outFile) {
  const file = join(locales, `${only}.ts`);
  const have = collectExisting(file);
  const missing = keys.filter((k) => !have.has(k));
  writeFileSync(outFile, JSON.stringify(missing), 'utf8');
  console.log(`${only}: 共 ${keys.length} 条 key，缺 ${missing.length} 条 → ${outFile}`);
} else {
  console.log(`共 ${keys.length} 条 key（来自源码里的 t('…')）`);
  for (const name of readdirSync(locales).filter((f) => f.endsWith('.ts')).sort()) {
    const have = collectExisting(join(locales, name));
    const covered = keys.filter((k) => have.has(k)).length;
    const missing = keys.length - covered;
    console.log(`  ${name.padEnd(10)} ${String(covered).padStart(4)} / ${keys.length}  缺 ${String(missing).padStart(4)}  ${((covered / keys.length) * 100).toFixed(1)}%`);
  }
}
