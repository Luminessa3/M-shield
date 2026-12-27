# M-Shield

**Embedded bot protection + CAPTCHA for any website.** One script tag, one backend token check. No DNS change, no reverse proxy.

[中文说明](README.zh-CN.md) · [Docs](docs/使用说明.md) · [Design notes](PLAN.md) · Live demo: <https://m-shield.traesite.cn>

<p align="center">
  <img src="docs/images/captcha-widget-en-2x.png" alt="M-Shield CAPTCHA widget" width="520" height="104">
</p>

## Why another CAPTCHA?

Because 2026 bots are not 2019 bots. A headless browser with a stealth plugin can pass a passive JS challenge. A vision model can read a static image. A human farm can solve anything that only asks "are you human?" once.

M-Shield attacks the part that is actually expensive to fake: **time**. Some challenges are judged against the server's clock, not the browser's:

| Challenge | What it measures | Measured result (local, headless Edge) |
|---|---|---|
| **Hold** | Release when a marker crosses a zone; pointer position is a function of *server* time | A 1 s-latency agent: **0/300**. 300 ms: passes (window physics) |
| **Relay** | Three chained glyph clicks, 15 s total, each step unlocked by the server | Agent that only sees the previous screen: **6/500** |
| **Flash** | Prompt visible for 1.2 s, then removed from the DOM; submit within 6 s | Scribbling without reading: **0/500** |
| **Click-text** | Per-challenge warped glyphs, ink-mask scoring, click trail/rhythm | Straight-line uniform agent: blocked 3/3 |
| **Slider** | Edge-textured piece, blurred gap, drag trail analysis | — |

Plus the boring-but-necessary parts: custom WAF rules (50/site, ordered) with **country / ASN conditions that work for every visitor** thanks to an offline IP database shipped with the service (DB-IP Lite — no third-party lookups, the IP never leaves the box), block/allow lists by IP, CIDR, ASN or TLS fingerprint, per-path per-IP rate limits, attack alert emails, per-request decision traces, 10-day raw events / 90-day rollups.

Also included: **10 UI languages** (zh-CN, zh-TW, en, ja, ko, es, pt-BR, fr, de, ru) selected from `navigator.language`, `data-lang` or `setLang()`; server-side **arrival-time floors** per challenge type; optional per-click reporting that compares the server's arrival gaps with the client's claimed timeline; and a zero-budget reputation layer (cross-site failure memory, datacenter/cloud detection by ASN organization name — 47 brands plus generic hosting keywords, validated against all 74k org names in the database —, Tor/scan-UA subsets, request-header-order fingerprint).

## What it is not

- Not a CDN, not an L3/L4 DDoS filter, not a WAF rule marketplace.
- Not a reverse proxy. There is no "route your traffic through us" mode by design: your requests never leave your origin.
- Not magic. A determined human, or a purpose-built browser + vision harness, will get through. We publish the numbers and the limits ([docs/使用说明.md](docs/使用说明.md#已知限制如实说明)).

## Quick start

```html
<!-- 1. the shield: silent clearance, cookie + backend check -->
<script src="https://m-shield.traesite.cn/shield/cdn/stable/shield.js"
        data-sitekey="sk_xxxxxxxx"></script>
```

```html
<!-- 2. the widget: put it in your login / signup form -->
<div class="mshield-captcha" data-sitekey="sk_xxxxxxxx" data-action="login"></div>
<script src="https://m-shield.traesite.cn/shield/cdn/stable/captcha.js" async defer></script>
```

```js
// 3. verify on your server (one-time, action-bound)
const res = await fetch('https://m-shield.traesite.cn/shield/api/v1/captcha/siteverify', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    secret: process.env.MSHIELD_SECRET,
    response: token,
    action: 'login',
    remoteip: req.ip,
  }),
});
if (!(await res.json()).success) return res.status(403).end();
```

Or run everything yourself. See [Local development](#local-development).

## Architecture

```
visitor ──► your page ──► /shield/cdn/stable/*.js  (static, cached)
                 │
                 └──► /shield/api/v1/*  (challenge, verify, token)
                                │
your backend ◄── token ─────────┘  (verify with site secret, online or offline)
```

- **Single process** (Fastify) serving the console SPA, the shield API and the widget assets.
- **Postgres** for sites, policies, events, rollups (Supabase free tier in the hosted demo; anything Postgres works).
- **No third-party trackers.** IP/UA/path are stored for 10 days, aggregates for 90.

## Repository layout

| Path | What |
|---|---|
| `apps/api` | Control plane + shield engine + challenge services |
| `apps/console` | React console (sites, policies, events, realtime, admin) |
| `apps/sdk` | Browser scripts: shield page, embedded shield, captcha widget |
| `packages/shield-core` | Decision logic: tokens, PoW, IP parsing, scoring, trail analysis, hold/chain/flash timing |
| `packages/protocol` | Shared schemas (TypeBox) |
| `docs/` | User guide, examples, design notes, comparison |

## Local development

```bash
pnpm install
pnpm sdk && pnpm assets          # browser scripts + puzzle assets
cp apps/api/.env.example apps/api/.env   # set bootstrap email/password
pnpm dev                          # API :4787 + console :5173
pnpm seed                         # demo sites + 2h traffic + an attack burst
```

Requires Node 20.19+, pnpm 11+, a local Edge/Chrome (used by browser tests instead of downloading one).

## Tests

| Command | What |
|---|---|
| `pnpm test` | Core 96 + API 284 (incl. offline IP database and ASN list end-to-end) |
| `pnpm e2e` | 36 real-browser scenarios (needs `pnpm sdk`) |
| `pnpm smoke` | Console UI: 239 checks (needs `build`, `preview`, `seed`) |
| `pnpm examples` | 20 checks: Node/Python/Go token verification |
| `pnpm verify` | Everything above, one line per step |

CI runs typecheck + unit/integration tests. Browser tests run locally because they need a real Edge.

## Security

- Tokens: HS256, site-scoped, bound to network prefix + UA hash, one-time for captcha (via `siteverify`), action-bound (`act`).
- Clearance: cookie, sliding renewal, per-token request budget, key rotation invalidates everything.
- Reports: see [SECURITY.md](SECURITY.md). Please do not open public issues for vulnerabilities.

## License

MIT — see [LICENSE](LICENSE).

The offline IP database in `apps/api/assets/geo/` is **DB-IP Lite** (country and ASN editions, <https://db-ip.com/db/lite.php>), licensed under **CC BY 4.0**; the attribution lives in `apps/api/assets/geo/LICENSE.txt`. If you redistribute M-Shield, keep that file with the data. Update it monthly with `pnpm --filter @mshield/api geoip`.
