# Booting

Three ways to start DSH Agent Swarm, the exact autostart chain, the port map, and how to
stop.

## The three boot paths

| # | Path | Command | What comes up |
|---|------|---------|---------------|
| 1 | **As a DSH plugin** (recommended) | `dsh plugin --profile <p> add "github:<org>/dsh-agent-swarm"` then `dsh --profile <p> web` | Hub + harness bridge (autostart). |
| 2 | **Standalone hub** | `./start-hub.sh` | Hub only (no plugin loader). |
| 3 | **Discord bridge** | `cd channel-ui/discord && cp .env.example .env && npm install && node discord-bot.js` | Discord bot (needs a running hub). |

Paths 1 and 2 both start the **hub** (and, via the hub, the **harness bridge** which spawns a
real DSH gateway). Path 3 is a separate process that talks to the hub over REST.

---

## The autostart chain (how path 1 really works)

When you run `dsh --profile <p> web` with the patch active in profile `<p>`:

```
dsh web (profile <p>)
  └─ cordis loader evaluates the active plugin entries
       └─ coord-core: module.exports.apply(ctx, config)          ← index.js#L27
            ├─ resolve HUB_PORT / HUB_TOKEN / HUB_DB_DIR (port default 4100; token: env or 0600 hub-token file, see lib/hub-token.cjs)
            ├─ harnessBridge.init({ baseDir, logger, store, saveAll })   ← index.js#L215
            │     ├─ ensureServer()  → spawn `dsh --profile <profile> --port 3120 --no-open`
            │     │                       (child process; token read from its boot log; auto-restart)
            │     └─ startLoops()  → setInterval: inventory + tail + delivery   ← harness-bridge.js#L1005
            ├─ http.createServer(...) ; server.listen(HUB_PORT, '127.0.0.1')  ← index.js#L915
            └─ ctx.provide('getHubInfo', ...)                                   ← index.js#L1064
```

So **one command** (`dsh --profile <p> web`) brings up:

- the hub on **`127.0.0.1:4100`** (REST + UI + `/harness/*`), and
- a spawned DSH **gateway** on **`127.0.0.1:3120`** (its own profile, default `discord-bridge`),
- the three background loops (inventory / tail / delivery).

Nothing else is required. The bridge is **self-contained** — it creates and manages its own
gateway; you do *not* have to run a gateway separately.

> **Requirements for autostart:** the `dsh` CLI must be reachable (on `PATH`, or set
> `DSH_HARNESS_BIN`), and the patch must be **active in the profile you boot**.

### Is autostart real?

**Yes — it is fully wired in the code** (the chain above is verbatim from the source).
However, it is *implemented* rather than *observed* in the currently-running local GUI: that
instance at <http://127.0.0.1:3080> was not booted with the patch active, so the hub is down
on `4100`. To see it live, install/activate the patch in a profile and reboot that profile's
`dsh web`, then `curl http://127.0.0.1:4100/health`.

---

## Standalone hub (path 2)

```bash
./start-hub.sh
```

[`start-hub.sh`](../start-hub.sh) sets defaults, checks that the port is free, and runs
`node coord-core/index.js` directly (the standalone path at
[`index.js#L1072`](../coord-core/index.js#L1072)). Override with:

```bash
DSH_COORD_HUB_PORT=4200 DSH_COORD_HUB_TOKEN=secret ./start-hub.sh
```

This is useful for trying the hub without the DSH plugin loader.

### `coord-core/start-harness.sh`

A smaller script that boots **just the DSH gateway** (the thing the bridge spawns) so you can
point the bridge at a specific profile/port manually. It is the standalone equivalent of
`ensureServer()`; not needed when using the plugin autostart.

---

## Discord bridge (path 3)

```bash
cd channel-ui/discord
cp .env.example .env        # set DISCORD_TOKEN, DISCORD_GUILD_ID (optional DISCORD_CHANNEL_CATEGORY_ID)
npm install
node discord-bot.js
```

The bot needs a **running hub** (default `http://127.0.0.1:4100`). It refuses to start if
`DISCORD_TOKEN` is unset. See [channel-ui/discord/README.md](../channel-ui/discord/README.md).

---

## Port map

| Port | Who | Bind | Controlled by |
|------|-----|------|---------------|
| `4100` | hub (REST + UI + `/harness/*`) | `127.0.0.1` | `DSH_COORD_HUB_PORT` |
| `3120` | spawned DSH gateway | `127.0.0.1` | `DSH_HARNESS_PORT` |

(3080 is the GUI's own port and is unrelated to the hub.)

---

## How to stop

| Started with | Stop with |
|--------------|-----------|
| `dsh --profile <p> web` (path 1) | Stop that `dsh web` process. The hub, the spawned gateway, and the loops all die with it. |
| `./start-hub.sh` (path 2) | `Ctrl-C` / kill the `node` process. |
| Discord bot (path 3) | `Ctrl-C` / kill `node discord-bot.js`. |

On a clean shutdown the harness bridge kills its child gateway (`SIGTERM`), so no orphaned
gateway lingers.
