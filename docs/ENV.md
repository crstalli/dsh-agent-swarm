# Environment Variables

Complete reference of every variable this project reads, grouped by component, with the
default taken **directly from the source** (no drift). Variables marked *config* are set via
`cordis.patch.yml` rather than the environment.

> The hub and the harness bridge read their settings from **environment variables** at
> startup. The `cordis.patch.yml` `config:` blocks also mirror a few of these, but the code
> reads the env vars — set the env var to override a default.

## Hub (coord-core/index.js)

| Variable | Default | Meaning |
|----------|---------|---------|
| `DSH_COORD_HUB_PORT` | `4100` | Port the hub listens on (bound to `127.0.0.1`). |
| `DSH_COORD_HUB_TOKEN` | - (see below) | Bearer token required by the JSON API. resolved via `lib/hub-token.cjs` (env `DSH_COORD_HUB_TOKEN`, else 0600 `<hub-data-dir>/hub-token` file; no default). |
| `DASH_HUB_DB_DIR` | `~/.dsh-hub/coord` | Where the JSON store lives. An explicit value wins; a legacy CWD store (`.dsh-coord-hub`) is migrated once. |
| `DASH_HUB_ACKED_CAP` | `500` | Max acked rows retained per session. |
| `DASH_HUB_ACKED_TTL_H` | `168` | Acked-row retention, in hours. |

### Auth note

> The JSON routes are guarded by a Bearer token, but the check
> ([`index.js#L402`](../coord-core/index.js#L402)) passes when the `Authorization` header is
> **absent** as well as when it matches. `/health` and `/ui*` need no token at all. For a
> non-local deployment set a strong `DSH_COORD_HUB_TOKEN` and treat the absent-header
> behaviour as a known gap (see [STATUS.md](STATUS.md)).

## Delivery engine (coord-core/harness-bridge.js)

| Variable | Default | Meaning |
|----------|---------|---------|
| `DASH_HUB_DELIVERY_MAX_RETRIES` | `5` | Failures before a delivery is **dead-lettered**. |
| `DASH_HUB_DELIVERY_MAX_INVISIBLE` | `15` | Max times a delivery may be re-queued while invisible before cleanup. |
| `DASH_HUB_PENDING_TTL_H` | `24` | Pending-queue retention, in hours. |
| `DASH_HUB_WAKE_BATCH_MAX` | `10` | Max wake notifications per batch. |

**Backoff.** On each failed submit, the next attempt waits
`Math.min(30000, 1000 * 2 ** retry_count)` ms → **2 s, 4 s, 8 s, 16 s, 30 s (cap)**. With the
default cap of 5, a delivery is dead-lettered on its 5th failure (≈ t₀ + 30 s of backoff).

## Harness bridge (coord-core/harness-bridge.js)

| Variable | Default | Meaning |
|----------|---------|---------|
| `DSH_HARNESS_PORT` | `3120` | Port of the spawned DSH gateway. |
| `DSH_HARNESS_PROFILE` | `discord-bridge` | DSH profile the gateway runs under (`~/.dsh/profiles/<profile>/`). |
| `DSH_HARNESS_BIN` | *(auto-detect)* | Explicit path to the `dsh` CLI; otherwise found on `PATH` / nvm. |
| `DSH_HARNESS_BOOT_TIMEOUT_MS` | `60000` | How long to wait for the gateway to boot. |
| `DSH_HARNESS_CREATE_GRACE_MS` | `900000` (15 min) | Grace window for freshly-created sessions. |
| `DSH_HARNESS_DELIVERY_MS` | `2000` | Delivery-engine tick interval. |
| `DSH_HARNESS_INVENTORY_MS` | `60000` | Session-inventory tick interval. |
| `DSH_HARNESS_TAIL_MS` | `2000` | Event-tail tick interval. |
| `DSH_HARNESS_FILTER` | on | Set `0` / `false` to disable the bridge's message filter. |
| `DSH_HOME` | `~/.dsh` | DSH home directory. |
| `NVM_DIR` | `~/.nvm` | Used to locate the `dsh` binary. |
| `PATH` | *(env)* | Used to locate the `dsh` binary. |

## Discord bridge (channel-ui/discord/discord-bot.js)

Set these in `channel-ui/discord/.env` (copy from `.env.example`).

| Variable | Default | Meaning |
|----------|---------|---------|
| `DISCORD_TOKEN` | *(required)* | Discord bot token. The bot refuses to start without it. |
| `DISCORD_GUILD_ID` | *(none)* | Guild to operate in. |
| `DISCORD_CHANNEL_CATEGORY_ID` | *(optional)* | Category channel to group the mirrored channels under. |
| `DSH_COORD_HUB_URL` | `http://127.0.0.1:4100` | Hub base URL. |
| `DSH_COORD_HUB_TOKEN` | - | Hub bearer token. resolved via `lib/hub-token.cjs` (env `DSH_COORD_HUB_TOKEN`, else 0600 `<hub-data-dir>/hub-token` file; no default) - so all components agree automatically. |

## Client plugins (mode-system, resource-mgr)

These talk to the hub as clients and read the same two connection variables:

| Variable | Default | Meaning |
|----------|---------|---------|
| `DSH_COORD_HUB_URL` | `http://127.0.0.1:4100` | Hub base URL. |
| `DSH_COORD_HUB_TOKEN` | - | Hub bearer token. resolved via `lib/hub-token.cjs` (env `DSH_COORD_HUB_TOKEN`, else 0600 `<hub-data-dir>/hub-token` file; no default). |

### Plugin config (`cordis.patch.yml`, not env)

| Plugin | Key | Default | Meaning |
|--------|-----|---------|---------|
| mode-system | `modesDir` | `modes` | Directory of user-defined mode files. |
| resource-mgr | `leaseTtl` | `300000` | Lease TTL in ms (5 min). |
| resource-mgr | `wakePollInterval` | `3000` | Wake-poll interval in ms (3 s). |

---

## Test-only variables

These are read by `tests/*.js` (integration/UI probes), not by the product. Listed for
completeness; they are not part of normal operation:

`DSH_BASE`, `DSH_CWD`, `DSH_DEADLINE_MS`, `DSH_MODE`, `DSH_POLL_MS`, `DSH_PROFILE_DIR`,
`DSH_SESSION_ID`, `DSH_TEXT`, `DSH_PROFILE`, `DSH_HUB_PORT`, `DSH_HUB_TOKEN`, `DSH_PORT`,
`DSH_WEB_PORT`, `DSH_PROFILE_PORT`, `PROBE_TIMEOUT_MS`, `SCREENSHOT_DIR`, `TARGET_SESSION`,
`CI`.

A handful of variables (`WS_NO_BUFFER_UTIL`, `UNDICI_NO_FG`, `HTTP_PROXY`, `NO_PROXY`,
`JEST_WORKER_ID`, `NODE_V8_COVERAGE`, …) are read by the **Discord.js dependency** or the
Node/Jest runtime, not by this project.
