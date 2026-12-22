/**
 * 一键跑完全部验证，每一步一行结论。改了代码、发版之前跑一遍。
 *
 *   pnpm verify              类型检查、核心包测试、API 测试、示例比对、构建脚本、真实浏览器端到端、构建控制台
 *   pnpm verify -- --smoke   再加控制台界面冒烟（需要本地 API 在 4787、预览在 4173，见 README「本地开发」）
 *   pnpm verify -- --release 再加打包和发布包检查（发布包检查会真连 .env.prod 里配置的数据库：建一个测试站点，测完删掉）
 *
 * 每一步的完整输出写在 %TEMP%\opencode\mshield-verify\<步骤>.log，这里只打印退出码、用时和关键数字。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = new Set(process.argv.slice(2));
const LOG_DIR = join(tmpdir(), 'opencode', 'mshield-verify');
mkdirSync(LOG_DIR, { recursive: true });

const steps = [
  { id: 'typecheck', name: '类型检查（全部包）', cmd: 'pnpm -r run typecheck', pick: /error TS|钩子写在了|Elapsed|Done/i },
  { id: 'core', name: '核心包测试', cmd: 'pnpm --filter @mshield/shield-core run test', pick: /^# (tests|pass|fail)|^\s*not ok/ },
  { id: 'api', name: 'API 测试（进程内 Postgres）', cmd: 'pnpm --filter @mshield/api run test', pick: /^# (tests|pass|fail)|^\s*not ok/ },
  { id: 'examples', name: '接入示例代码比对', cmd: 'pnpm examples', pick: /示例代码检查|^\s*FAIL/ },
  { id: 'sdk', name: '构建浏览器脚本', cmd: 'pnpm sdk', pick: /\.js\s|error/i },
  { id: 'e2e', name: '真实浏览器端到端', cmd: 'pnpm e2e', pick: /通过$|^\s*FAIL\s|截图/ },
  { id: 'console', name: '构建控制台（含钩子顺序检查）', cmd: 'pnpm build', pick: /钩子顺序检查|built in|error/i },
];
if (args.has('--smoke')) steps.push({ id: 'smoke', name: '控制台界面冒烟', cmd: 'pnpm smoke', pick: /界面检查|页面脚本错误|^\s*FAIL\s/ });
if (args.has('--release')) {
  steps.push({ id: 'release', name: '打发布包（用 sh 实际加载配置比对）', cmd: 'pnpm --filter @mshield/api run release', pick: /mshield\.env|发布包|证书|失败|Error/ });
  steps.push({ id: 'release-smoke', name: '发布包检查（真连配置里的数据库）', cmd: 'pnpm --filter @mshield/api exec node scripts/release-smoke.mjs', pick: /通过$|^\s*FAIL\s|冷启动|database=/ });
}

const results = [];
for (const step of steps) {
  const started = Date.now();
  const r = spawnSync(step.cmd, { encoding: 'utf8', shell: true, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, FORCE_COLOR: '0' } });
  const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  writeFileSync(join(LOG_DIR, `${step.id}.log`), out);
  const lines = out.split(/\r?\n/).filter((l) => step.pick.test(l)).map((l) => l.trim().replace(/^.*?FullyQualifiedErrorId.*$/m, '').slice(0, 160)).filter(Boolean);
  // 去掉 PowerShell 把原生命令的普通输出当成错误时加的噪声。
  const clean = [...new Set(lines.filter((l) => !/CategoryInfo|FullyQualifiedErrorId|^\+ ~|^\+\s|所在位置|node\.exe : /.test(l)))];
  const ok = r.status === 0;
  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${step.name}（${seconds} 秒，退出码 ${r.status}）`);
  for (const l of clean.slice(0, ok ? 6 : 14)) console.log(`       ${l}`);
  results.push({ id: step.id, name: step.name, ok, seconds });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 步通过${failed.length ? `；没通过：${failed.map((f) => f.name).join('、')}` : ''}`);
console.log(`每一步的完整输出：${LOG_DIR}`);
if (failed.length > 0) process.exit(1);
