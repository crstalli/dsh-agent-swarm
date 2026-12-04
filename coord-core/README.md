# coord-core — the hub

The coordination hub: a REST API + built-in HTML dashboard over a JSON file store, with the
live-DSH **harness bridge** running in-process. It is the single source of truth for sessions,
modes, broadcasts, subscriptions, leases, and deliveries.

## Entry points

- **As a DSH plugin** — `module.exports.apply(ctx, config)` ([`index.js#L27`](index.js#L27)).
  Called by the DSH plugin loader; resolves config from the environment, starts the hub, and
  inits the harness bridge (`harnessBridge.init` at [`index.js#L215`](index.js#L215)).
- **Standalone** — `node coord-core/index.js` (guarded at
  [`index.js#L1072`](index.js#L1072)); launched by the top-level [`../start-hub.sh`](../start-hub.sh).

## What it exposes

- **REST API** — see [`../docs/API.md`](../docs/API.md) for the full route table.
  Routes are served on both `/api/*` and the bare path (`/api/sessions` ≡ `/sessions`).
- **HTML dashboard** — `GET /` and `GET /ui/*` (no auth needed to view).
- **`/harness/*`** — proxied into the in-process harness bridge, which drives a real DSH gateway.
- **`/health`** — no auth; returns status + a `harness` snapshot.

## The store

JSON files under `DASH_HUB_DB_DIR` (default `~/.dsh-hub/coord`): `sessions.json`, `modes.json`,
`broadcasts.json`, `subscriptions.json`, `leases.json`, `deliveries.json` (live queue),
`state.json`. The store is loaded once at startup and `saveAll()`d on every mutation, so
**hand-editing the files only sticks while the hub is stopped**. A legacy CWD store
(`.dsh-coord-hub`) is migrated once on first run. See [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md).

## The harness bridge (in-process)

[`harness-bridge.js`](harness-bridge.js) is the live-DSH half. Its `init()`
([`harness-bridge.js#L1033`](harness-bridge.js#L1033)) spawns a real DSH gateway
(`ensureServer` → `dsh --profile <profile> --port 3120 --no-open`), then runs three `.unref()`
loops (`startLoops` at [`harness-bridge.js#L1005`](harness-bridge.js#L1005)):

- **inventory** — mirrors gateway sessions into hub topics;
- **tail** — pulls new events and fans out to subscribers;
- **delivery** — the retry → backoff → dead-letter engine (see
  [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md#the-delivery-engine-retry--backoff--dead-letter)).

## Auth (read before deploying)

The JSON routes require a Bearer token, **but** `checkAuth`
([`index.js#L402`](index.js#L402)) also accepts a request with **no** `Authorization` header,
and `/health` + `/ui*` need none. Fine on loopback; a known gap for anything non-local. See
[`../docs/STATUS.md`](../docs/STATUS.md) and [`../docs/ENV.md`](../docs/ENV.md#auth-note).

## Files

| File | Role |
|------|------|
| `index.js` | Hub: server, store, REST routes, dashboard, bridge init + proxy. |
| `harness-bridge.js` | Spawns the DSH gateway; inventory/tail/delivery loops; `/harness/*`. |
| `start-harness.sh` | Standalone gateway launcher (the thing the bridge spawns, run by hand). |
| `cordis.patch.yml` | Standalone single-entry plugin manifest. |

## Env

See [`../docs/ENV.md`](../docs/ENV.md#hub-coord-coreindexjs) and
[`../docs/ENV.md`](../docs/ENV.md#delivery-engine-coord-coreharness-bridgejs) for the full list
and defaults. Key: `DSH_COORD_HUB_PORT` (4100), `DSH_COORD_HUB_TOKEN` (env or hub-token file, no default; see lib/hub-token.cjs),
`DASH_HUB_DB_DIR` (~/.dsh-hub/coord), `DSH_HARNESS_PORT` (3120).
