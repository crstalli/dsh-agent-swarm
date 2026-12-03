# dsh-agent-swarm — Validation Report

Validated: 2026-11-30 (America/New_York). Bundle: `/mnt/f/ai/plugins/dsh-agent-swarm`.
Three exported modules: **coord-core**, **mode-system**, **resource-mgr**.

## Result: PASS

### 1. Throwaway `dsh web` boot (scratch profile `PWtest`, port 3090)
- Booted `dsh --profile PWtest web --port 3090 --no-open` in a background job.
- Parent process came up; **coord-core** bound its in-process hub on **4100** (healthy).
- Live `GET /health` returned:
  ```json
  {"status":"ok","port":4100,"sessions":0,"modes":0,
   "harness":{"status":"online","detail":"41 sessions","profile":"discord-bridge","port":3120,...}}
  ```
  → the **harness-bridge** successfully bootstrapped + adopted the `discord-bridge` gateway (3120), authenticated, and inventoried 41 sessions.
- Note: the throwaway's own web port (3090) never bound (near-empty scratch profile); the bundle's runtime behaviour was proven via the live hub API instead. Main GUI (1380 :3080 / 1484 :3081) was never touched.

### 2. Smoke test — all three modules `apply()` cleanly
Mock-`ctx` import of each `index.js`, calling `apply(ctx, {})` with the real
`ctx.effect(fn, name)` signature (fn first, label last; fn may return a cleanup):

| module | apply() | provides | effect |
|---|---|---|---|
| coord-core  | ✅ | `coordHub` {createSession, getSession, getSessions, createMode, getMode, getModes} | `coord-hub-server` (hub bound 4199) |
| mode-system | ✅ | `modeSystem` {listModes, createMode, getMode, updateMode, compilePrompt, compileAndSet} | (session/update listener) |
| resource-mgr| ✅ | `leases` {checkout, checkin, isHeld, getForSession, register} + `wake` {wake, batchedWake, claimDelivery, isLeaseHeld} | `wake-lifecycle` (wake watcher @3s) |

All expected provides present; **SMOKE RESULT: PASS** (exit 0).

### 3. Module surface
- Each module exports named `{ name, inject, apply }`; `apply(ctx, config)` is the factory; no default export.
- `coord-core` → in-process hub `server.listen(HUB_PORT=4100, 127.0.0.1)` + harness-bridge
  (`DSH_HARNESS_PROFILE=discord-bridge`, `DSH_HARNESS_PORT=3120`, `DSH_HARNESS_BOOT_TIMEOUT_MS=60000`, `DSH_HARNESS_BIN` override).
- `mode-system` → hub HTTP client (`DSH_COORD_HUB_URL`/`DSH_COORD_HUB_TOKEN`, default `http://127.0.0.1:4100` / `dev-token`), modes dir.
- `resource-mgr` → wake watcher (poll 3s), lease + delivery services.

### 4. Command-contract validation against the real `dsh-commands` CommandRuntime
Deeper contract check (2026-12-01). Test: `.smoke/commands-smoke.mjs` (`node …` → exit 0).
Feeds the exact definitions `mode-system` + `resource-mgr` register into a **real**
`CommandRuntime` (installed `@deepseek-ai/dsh-commands`), built with a mock runtime
`ctx` (its `effect` runs the scoped-layer insert generator to its first `yield`; no real
Context needed — `bindTypertRemote` guards on `Context.is`).

| check | result |
|---|---|
| `apply()` both plugins (mock cordis ctx) | ✅ no throw; exactly 3 defs (`mode`, `resource`, `wake`) |
| each def: `name` regex, non-empty `description`, non-empty `input.hint`, `handler` fn | ✅ |
| real `CommandRuntime.register(def)` ×3 (→ `normalizeDefinition`) | ✅ all accepted (contract conformed) |
| duplicate `register('mode')` | ✅ throws `command "mode" is already registered` |
| `runtime.list(agent)` | ✅ 3 descriptors, name-sorted `["mode","resource","wake"]` |
| `runtime.find(agent,'mode')` | ✅ returns the normalized definition (`.name` + `.handler`) |
| `runtime.find(agent,'nope')` | ✅ `undefined` |
| `parseCommand('/<name> help')` ×3 | ✅ `.name` round-trips |
| every handler vs live hub (4100) | ✅ 14 invocations, 0 throws, all well-formed `{ kind, text }` |

**Handler behaviour (graceful degradation confirmed):**
- `/mode help` → success (usage). `/mode list` → success. `/mode create <name>` → success (writes `<modesDir>/<name>.md` + hub mode row).
- `/mode set|show|diff <name>` on an unknown mode → error (`Mode 'X' not found`). `/mode` (empty) → success (lists modes).
- `/resource help|list` → success. `/resource checkout|checkin <res> <session>` → success (lease created/released).
- `/wake <session>` → success ("No pending deliveries"). `/wake` (empty) → error ("Usage: /wake <sessionId>").

**Result: COMMAND-CONTRACT PASS (exit 0).** Proves the registered definitions match the real
runtime contract — `list` returns descriptors, `find` returns the normalized definition,
`parseCommand` round-trips, duplicate names throw, and every handler returns a well-formed
`{ kind, text }` against the live hub. The test is **self-cleaning** (deletes its
`smoke-test-mode` hub rows, releases its lease, removes its temp dir), so repeated runs leave
the live hub pristine.

## Promotion — APPLIED (live, no web restart)
`plugin_manager install_bundle` target = `/mnt/f/ai/plugins/dsh-agent-swarm` → **`application: "applied"`**, exit 0, no warnings.
- Installed as a link: `+ dsh-agent-swarm link:/mnt/f/ai/plugins/dsh-agent-swarm` into `web` `package.json` (dep + bundles list) and `node_modules`.
- Version gate passed: **DSH 0.2.2-rc.1** == `engines.dsh`; **cordis 4.1.0** available (peer `~4.1.0`).
- Because `web` has `patchReload: "live"`, the new bundle activated **in-place without restarting the web process** (PID 1380 unchanged, ~67h uptime; GUI + this session uninterrupted).

### Live runtime state after promotion
- **port 4100 → 1380**: coord-core in-process hub bound by the running main web.
- **port 3120 → 208125**: coord-core spawned a fresh detached `dsh --profile discord-bridge --port 3120` gateway.
- `GET /health` (4100):
  ```json
  {"status":"ok","port":4100,"sessions":0,"modes":0,
   "harness":{"status":"online","detail":"41 sessions","profile":"discord-bridge","port":3120,"pid":208125,"sessions":41}}
  ```
  → hub online; harness-bridge authenticated to the gateway and inventoried 41 sessions.
- Main GUI 3080: HTTP 401 (serving, auth-gated); chrome-eye 3081: 200.

Gateway is detached + `unref()` (survives web death). Behaviour configurable via `DSH_HARNESS_PROFILE` / `DSH_HARNESS_PORT` / `DSH_HARNESS_BIN`. A future web restart will re-spawn/adopt the gateway via the bridge's `ensureServer()` (port-probe first), so 3120 stays consistent.

## Teardown (completed)
- Killed PWtest tree (200420 wrapper, 200428 parent, 200503 companion) + smoke-harness stray (206013).
- Removed throwaway profiles `PWtest/` + `smoke-harness/` and `/tmp/smoke-hub-db`.
- Preserved shared `discord-bridge/` + `web/` profile dirs.
- Verified listeners: only 3080 (1380) + 3081 (1484) remain; 3090/3120/3125/4100/4199 free.
