# Contributing

Thanks for looking. A few things that will make a patch easy to accept:

1. **Open an issue first** for anything larger than a typo or a doc fix. The
   design constraints here are unusual (zero budget, single process, no proxy),
   and it is cheaper to agree on the shape before writing code.
2. **Keep the tests green.** Before pushing:
   ```bash
   pnpm -r run typecheck
   pnpm test
   pnpm sdk && pnpm e2e        # needs a local Edge/Chrome
   ```
   If you touch the console UI, also run `pnpm build && pnpm preview` and
   `pnpm smoke` (with `pnpm seed` first).
3. **No `any`.** The repo is typed end to end; use the existing schemas.
4. **Chinese comments explain *why*.** The codebase reads like a lab notebook:
   constants carry the measurement that produced them. Keep that style.
5. **New detection logic needs data.** If you add a threshold, include the
   distribution or the scenario that justifies it (see `packages/shield-core/test`
   for examples). "Looks reasonable" is not enough.
6. **Security-sensitive changes** (tokens, challenge judging, rate limits) need a
   test for the failure path, not only the happy path.

## Files that are generated

- `apps/sdk/dist/**` — `pnpm sdk`
- `apps/api/assets/**` — `pnpm assets` (wallpaper download + glyph rendering)
- `apps/api/release/**` — `pnpm release`

Do not edit them by hand.

## Commit messages

Short imperative subject, then a body explaining what changed and what you
measured. Chinese or English are both fine.
