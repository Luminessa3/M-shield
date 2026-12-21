/**
 * 检查 React 钩子的调用顺序：组件里有没有把钩子写在「提前返回」之后。
 *
 *   pnpm --filter @mshield/console run check:hooks
 *
 * 背景：页面常见写法是「数据加载中就先 return <Loading />」。如果某个钩子写在这个 return 之后，
 * 加载中和加载完的两次渲染调用的钩子数量就不一样，React 内部的状态会错位——线上表现是无限渲染
 * （Minified React error #310），而且从别的页面点进来（数据有缓存）时不会出现，只有直接打开或刷新才崩。
 * ESLint 的 react-hooks/rules-of-hooks 能查这个；这里不引入 ESLint，用自己的扫描兜底。
 * 扫描是按缩进做的近似判断，有漏判的可能，所以「不要把钩子写在提前返回之后」仍然靠人遵守。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 默认检查 apps/console/src；也可以在命令行里指定一个目录（自测用）。
const root = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../src', import.meta.url));
const files = [];
(function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else if (/\.tsx$/.test(entry.name)) files.push(p);
  }
})(root);

/** 组件函数里的一个语句行：`const x = useX(`、`const x = Form.useWatch(`、`[a, b] = useState(`。 */
const HOOK = /^\s*(?:const|let)\s+(?:\[[^\]]*\]|\{[^}]*\}|\w+)\s*=\s*((?:\w+\.)*use[A-Z]\w*)\(/;
const COMPONENT = /^(?:export\s+)?function\s+([A-Z]\w*)\s*\(|^(?:export\s+)?const\s+([A-Z]\w*)\s*=\s*(?:memo\()?\(/;

const suspects = [];
for (const file of files) {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    const m = COMPONENT.exec(line);
    if (!m) return;
    const name = m[1] ?? m[2];
    const base = line.match(/^\s*/)[0].length;
    let earlyReturnAt = -1;
    for (let i = index + 1; i < lines.length && i < index + 400; i += 1) {
      const text = lines[i];
      const trimmed = text.trim();
      const indent = text.match(/^\s*/)[0].length;
      if (indent === base && /^}/.test(text)) break;
      if (indent !== base + 2) continue;
      const returnsEarly = (/^return\b/.test(trimmed) && !/^return\s*\(/.test(trimmed)) || /^if\s*\(.*\)\s*return\b/.test(trimmed);
      if (returnsEarly && earlyReturnAt < 0) earlyReturnAt = i + 1;
      const hook = HOOK.exec(text);
      if (hook && earlyReturnAt >= 0) suspects.push(`${relative(root, file)}:${i + 1}  ${name}  ${hook[1]} 写在了第 ${earlyReturnAt} 行的提前返回之后`);
    }
  });
}

if (suspects.length > 0) {
  console.error('钩子写在了提前返回之后（会无限渲染，React error #310）：\n  ' + suspects.join('\n  '));
  process.exit(1);
}
const target = 'apps/console/src/pages/site/ChallengeAppearancePage.tsx';
console.log(`钩子顺序检查通过：${files.length} 个文件（这条检查是因为 ${target} 出过 React error #310 才加的）`);
