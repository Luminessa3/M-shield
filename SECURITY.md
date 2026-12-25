# Security policy

## Reporting a vulnerability

Please email **admin@sam03.org** with:

- what you found and where (URL, endpoint, or file),
- how to reproduce it (requests, screenshots, or a script),
- the impact you believe it has.

Do **not** open a public issue for a vulnerability. I will acknowledge within a
few days and tell you whether I can reproduce it. If it is a real issue in this
repository, I will fix it and credit you unless you ask me not to.

## Scope

In scope:

- bypasses of the challenge/token design that let a bot obtain a valid token
  without solving the challenge it was given,
- ways to replay or transfer a token across sites, visitors, or actions,
- ways to make a visitor's browser send something it should not (XSS in the
  widget or widget-originated request forgery),
- leaks of other accounts' data through the console API.

Out of scope (documented limitations, not vulnerabilities):

- solving the challenges with a human, a CAPTCHA farm, or a purpose-built
  browser + vision harness;
- reading the answer from the page payload — the client must render the puzzle,
  so the answer is in the payload by construction. The design goal is to make
  *using* it expensive, not to hide it;
- not being a CDN, not filtering L3/L4 traffic;
- the hosted demo being a free single instance (availability, cold starts).

## What I already know

The honest limit list lives in [docs/使用说明.md](docs/使用说明.md) under
"已知限制（如实说明）". If your finding is in that list, it is still welcome —
I would rather have the numbers than the claim.
