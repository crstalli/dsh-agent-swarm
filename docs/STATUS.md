# Status & Known Limitations

What is built, what is actually verified, the open items, and what is deliberately out of
scope. Written to be checked against the source.

## Built & verified

| Area | State | Evidence |
|------|-------|----------|
| Hub REST API + built-in HTML UI | **Built + exercised** | Raw `http` server at [`index.js#L407`](../coord-core/index.js#L407); routes confirmed live. |
| JSON file store (+ legacy migration) | **Built + verified** | `store` at [`index.js#L76`](../coord-core/index.js#L76); `DASH_HUB_DB_DIR` default `~/.dsh-hub/coord` with one-time CWD migration. |
| Harness bridge (spawn gateway + `/harness/*` + poll) | **Built + verified** | Live DSH sessions created and queried via `POST /harness/sessions` / `GET /harness/sessions`. |
| **Delivery engine (retry → backoff → dead-letter)** | **Built + proven end-to-end** | A busy session (its `session.lock` held) drove 5 failed submits with 2/4/8/16/30 s backoff, then dead-letter at ≈ t₀ + 36 s. Evidence: `/mnt/f/ai/probe-busy.txt`, `/mnt/f/ai/hubdb-demo/deliveriesAcked.json`. |
| Discord mirror bot | **Built** | `discord-bot.js`; reads `DISCORD_TOKEN` from env (token scrubbed, gitignored). |
| mode-system (run modes + prompt layers) | **Built** | `/modes` routes; mode store; prompt-layer composition. |
| resource-mgr (leases + wake) | **Built** | `/leases` routes; lease TTL; wake poll. |

> **Docs-truth note.** An earlier documentation set (22 files) contained stale
> "100% verified" claims. It was removed; the current docs in this folder are the
> replacement and every claim points at source.

## Component status

| Component | Built | Verified | Notes |
|-----------|:-----:|:--------:|-------|
| `coord-core` (hub + store + delivery) | ✅ | ✅ | Core; the delivery path is proven. |
| `coord-core` harness-bridge | ✅ | ✅ | Spawn + poll + delivery loops verified. |
| `mode-system` | ✅ | ◑ | Routes verified; prompt-layer composition not exercised in a live run. |
| `resource-mgr` | ✅ | ◑ | Leases/wake built; delivery mutation path is partial (see open items). |
| `channel-ui/discord` | ✅ | ◑ | Bot built; a live Discord round-trip needs a real token + guild. |
| `tests/` | ✅ | — | Probe + integration + UI test harness. |

## Resolved (T1 — token + auth hardening, branch `t01-token-auth`)

1. **Auth hardening.** [`checkAuth`](../coord-core/index.js) now requires an exact
   `Authorization: Bearer <token>` header for every JSON API route — an absent or wrong
   header gets `401`. Only `/health` and `GET /ui*` remain public (frozen decision #3).
   The UI receives the token via a server-side-injected `window.__HUB_TOKEN__` (never in
   the URL). There is **no default token**: the hub and every consumer (discord bot,
   mode-system, resource-mgr, test scripts) resolve through [`lib/hub-token.cjs`](../lib/hub-token.cjs)
   — env `DSH_COORD_HUB_TOKEN`, else the 0600 `<hub-data-dir>/hub-token` file the hub
   creates on first boot. The old `dev-token` default is gone from all code and docs.

2. **Hub-token consistency (bot ↔ hub).** Guaranteed by construction now: all components
   resolve the same token via `lib/hub-token.cjs`, so an unset env can never desync them.

## Open items (checkable)

3. **resource-mgr delivery mutation is partial.** `claimDelivery` / `deadLetter` reach the
   hub via `PUT /deliveries/:id`; the claim/dead-letter semantics are not yet fully
   tightened to match the delivery engine's own dead-letter path.

4. **Store is loaded once and file-clobbered.** The hub loads the store at startup and
   `saveAll()`s on each mutation, so **hand-editing the JSON files only sticks while the hub
   is stopped**. (Intentional for now; a watcher is not implemented.)

5. **Backoff values were previously mis-documented.** They are **2/4/8/16/30 s** (cap
   `Math.min(30000, 1000 * 2 ** retry_count)`), not "1/2/4/8/30". [ENV.md](ENV.md) records
   the true values.

## Out of scope

Per the earlier scope decision, these are **not** part of this plugin:

- Card 05, card 07, card 08, card 10.
- **A PWA.** There is no PWA. The "Discord channel" is a standalone Discord **bot**, not a
  web app. Any doc claiming a PWA is obsolete.

## Ports / defaults (quick recap)

| Thing | Value | Controlled by |
|-------|-------|---------------|
| Hub port | `4100` | `DSH_COORD_HUB_PORT` |
| Gateway port | `3120` | `DSH_HARNESS_PORT` |
| Hub token | env, else 0600 `hub-token` file | `DSH_COORD_HUB_TOKEN` / `lib/hub-token.cjs` |
| Store dir | `~/.dsh-hub/coord` | `DASH_HUB_DB_DIR` |
| Dead-letter after | 5 failures | `DASH_HUB_DELIVERY_MAX_RETRIES` |
