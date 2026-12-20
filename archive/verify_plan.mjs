// 校验已归档的旧计划 PLAN-cloudflare-platform-v0.2.md（「类 Cloudflare 平台」方向）：
//   1) UTF-8 无 BOM、无替换字符
//   2) 附录 A（MAP-START/MAP-END 之间）的条目分级数字与预期一致
//   3) 官方目录的每个条目在附录 A 中恰好出现一次
//
// 用法：
//   node archive/verify_plan.mjs                  离线校验（内置官方条目名）
//   node archive/verify_plan.mjs --html <path>    额外用一份官方目录页 HTML 比对新增/下线条目
//   node archive/verify_plan.mjs --online         直接抓取官方目录（失败时用 curl.exe 走代理保存 HTML 后改用 --html）
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const planPath = join(here, "PLAN-cloudflare-platform-v0.2.md");
const DIRECTORY_URL = "https://developers.cloudflare.com/products/";

// 官方目录条目名，2026-12-19 核对，共 142 个。
const OFFICIAL = [
  "1.1.1.1", "Access", "Account", "Agent Lee", "Agent Memory", "Agent Readiness", "Agents", "AI",
  "AI controls", "AI Crawl Control", "AI Gateway", "AI Search", "Analytics", "API documentation",
  "API Shield", "Argo Smart Routing", "Artifacts", "Automatic Platform Optimization", "Basin",
  "Basin Catalog", "Basin Pipelines", "Basin SQL", "Billing", "Bots", "Browser Isolation",
  "Browser Run", "BYOIP", "Cache", "Cache Reserve", "CASB", "Challenges", "China Network",
  "Client-side security", "Cloud Workload Security", "Cloudflare CLI", "Cloudflare for Platforms",
  "Cloudflare for SaaS", "Cloudflare Fundamentals", "Cloudflare Images", "Cloudflare Mesh",
  "Cloudflare Network Firewall", "Cloudflare Oblivious HTTP Suite", "Cloudflare Observability",
  "Cloudflare OHTTP Gateway", "Cloudflare OHTTP Relay", "Cloudflare One", "Cloudflare One Appliance",
  "Cloudflare One Client", "Cloudflare Tunnel", "Cloudflare Tunnel for SASE", "Cloudflare Wallets",
  "Cloudflare WAN", "Cloudflare Web Analytics", "Containers", "D1", "Data Localization Suite",
  "Data Loss Prevention", "DDoS Protection", "Digital Experience Monitoring", "DMARC Management",
  "DNS", "DNS Firewall", "Durable Objects", "Dynamic Workers", "Email security", "Email Service",
  "Flagship", "Fraud Detection", "Gateway", "Geo Key Manager",
  "Google tag gateway for advertisers", "GraphQL Analytics API", "Health Checks", "Hyperdrive",
  "Internal DNS", "K2", "Key Transparency Auditor", "Keyless SSL", "KV",
  "Leaked credentials detection", "Learning Paths", "Load Balancing", "Log Explorer", "Logs",
  "Magic Transit", "Monetization Gateway", "MoQ", "Network", "Network Error Logging",
  "Network Flow", "Network Interconnect", "Network Quality", "Network visibility", "Notifications",
  "OAuth documentation", "Pages", "Posture checks", "Privacy Pass", "Privacy Proxy",
  "Public to private", "Pulumi", "Queues", "R2", "Radar", "Randomness Beacon", "Rate limiting",
  "Realtime", "Realtime SFU", "RealtimeKit", "Reference Architecture", "Registrar",
  "Resource Tagging", "Rules", "Ruleset Engine", "Sandboxes", "Secrets Store", "Security Center",
  "Smart Shield", "Spectrum", "Speed", "SSL/TLS", "Stream", "Support", "Tenant", "Terraform",
  "Time Services", "TURN Service", "Turnstile", "Vectorize", "Version Management", "WAF",
  "Waiting Room", "WARP Client", "Web Search API", "Web3", "Workers", "Workers AI",
  "Workers Analytics Engine", "Workers for Platforms", "Workers VPC", "Workflows", "Zaraz",
];

// 预期分级数字（与 PLAN.md 第 0 节、2.2 节保持一致）。
const EXPECT = { total: 142, A: 23, B: 59, C: 53, D: 6, "?": 1 };

let failed = false;
const ok = (msg) => console.log("ok    " + msg);
const fail = (msg) => { failed = true; console.log("FAIL  " + msg); };

// ---------- 1) 编码 ----------
const bytes = readFileSync(planPath);
if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) fail("PLAN.md 带 BOM");
else ok("PLAN.md 无 BOM");

let text;
try {
  text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  ok("PLAN.md UTF-8 解码通过");
} catch (e) {
  fail("PLAN.md 不是合法 UTF-8：" + e.message);
  process.exit(1);
}
if (text.includes("\uFFFD")) fail("PLAN.md 存在替换字符 U+FFFD");
else ok("PLAN.md 无替换字符");

// ---------- 2) 附录 A 区域 ----------
const start = text.indexOf("<!-- MAP-START -->");
const end = text.indexOf("<!-- MAP-END -->");
if (start < 0 || end < 0 || end < start) {
  fail("找不到 MAP-START / MAP-END 标记");
  process.exit(1);
}
const region = text.slice(start, end);

const counts = { A: 0, B: 0, C: 0, D: 0, "?": 0 };
const seen = new Map();
const tagRe = /^- (.+?) \[([ABCD?])\]/gm;
let m;
while ((m = tagRe.exec(region))) {
  const name = m[1].trim();
  counts[m[2]]++;
  seen.set(name, (seen.get(name) || 0) + 1);
}
const total = Object.values(counts).reduce((a, b) => a + b, 0);

const summary = `共 ${total} 条：A ${counts.A} / B ${counts.B} / C ${counts.C} / D ${counts.D} / 待调研 ${counts["?"]}`;
if (total !== EXPECT.total) fail("条目总数与预期不符：" + summary);
for (const k of ["A", "B", "C", "D", "?"]) {
  if (counts[k] !== EXPECT[k]) fail(`分级 ${k} 数量 ${counts[k]} 与预期 ${EXPECT[k]} 不符`);
}
if (!failed) ok("分级数字与预期一致：" + summary);

// ---------- 3) 逐条比对 ----------
const officialSet = new Set(OFFICIAL);
for (const name of OFFICIAL) {
  const n = seen.get(name) || 0;
  if (n === 0) fail("附录 A 缺少条目：" + name);
  else if (n > 1) fail(`附录 A 条目重复 ${n} 次：${name}`);
}
for (const name of seen.keys()) {
  if (!officialSet.has(name)) fail("附录 A 出现了非官方条目名：" + name);
}
if (!failed) ok("官方 " + OFFICIAL.length + " 个条目在附录 A 中各出现一次");

// ---------- 4) 可选：与官方目录页比对 ----------
function parseDirectory(html) {
  const re = /<div data-directory-cell data-name="[^"]*"[^>]*>[\s\S]*?<a href="([^"]*)" class="group\/card[\s\S]*?<strong[^>]*>([\s\S]*?)<\/strong><\/p>/g;
  const names = new Map();
  let x;
  while ((x = re.exec(html))) {
    names.set(x[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim(), x[1]);
  }
  return names;
}

const args = process.argv.slice(2);
let html = null;
if (args[0] === "--html" && args[1]) {
  html = readFileSync(args[1], "utf8");
} else if (args[0] === "--online") {
  try {
    const res = await fetch(DIRECTORY_URL, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    html = await res.text();
  } catch (e) {
    fail("在线抓取官方目录失败：" + e.message + "（可改用 curl.exe -x http://127.0.0.1:1828 保存后走 --html）");
  }
}
if (html) {
  const live = parseDirectory(html);
  const added = [...live.keys()].filter((k) => !officialSet.has(k));
  const removed = OFFICIAL.filter((k) => !live.has(k));
  ok(`官方目录当前 ${live.size} 条（内置清单 ${OFFICIAL.length} 条）`);
  if (added.length) fail("官方目录新增条目（PLAN.md 未收录）：" + added.join(", "));
  if (removed.length) fail("官方目录已无以下条目：" + removed.join(", "));
  if (!added.length && !removed.length) ok("官方目录与内置清单一致");
}

console.log(failed ? "\n结果：未通过" : "\n结果：全部通过");
process.exit(failed ? 1 : 0);
