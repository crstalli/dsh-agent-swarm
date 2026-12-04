# DSH Agent Swarm

A **DeepSeek Harness (DSH) plugin** that adds a multi-agent *coordination layer* on
top of a running DSH instance: a central **hub** server that tracks sessions, broadcasts
messages, brokers **leases**, mirrors **live DSH gateway sessions** through a built-in
**harness bridge**, and exposes a **Discord mirror** so you can watch and drive your DSH
sessions from a phone.

It is written in plain Node.js (no build step, no framework) and is installed as a regular
DSH *cordis* plugin — when it is active in a profile, booting `dsh web` brings the whole
stack up automatically.

---

## What's in the box

| Component | Path | Role |
|-----------|------|------|
| **coord-core** (the hub) | [`coord-core/`](coord-core/) | REST API + tiny web UI + JSON-file store. The single source of truth for sessions, modes, broadcasts, leases, subscriptions and deliveries. |
| **harness-bridge** | [`coord-core/harness-bridge.js`](coord-core/harness-bridge.js) | In-process with the hub. Spawns a real DSH gateway, mirrors its live sessions into hub topics, and runs the **message-delivery engine** (retry → backoff → dead-letter). |
| **mode-system** | [`mode-system/`](mode-system/) | *Run modes* (dev / test / prod …) and layered prompts that shape how a session behaves. |
| **resource-mgr** | [`resource-mgr/`](resource-mgr/) | **Leases** and **wake** coordination; claims deliveries and dead-letters the ones that keep failing. |
| **channel-ui / Discord** | [`channel-ui/discord/`](channel-ui/discord/) | A Discord bot that mirrors DSH sessions as Discord channels and routes messages both ways. |

Each directory is a self-contained DSH plugin with its own [`cordis.patch.yml`](cordis.patch.yml).

---

## Quickstart

There are three ways to run it. Pick the one you need.

### 1. As a DSH plugin (recommended — autostarts with `dsh web`)

```bash
dsh plugin --profile <your-profile> add "github:<org>/dsh-agent-swarm"
# reboot that profile's web instance
dsh --profile <your-profile> web
```

When the patch is active in the profile, DSH loads `coord-core`, which calls
[`apply()`](coord-core/index.js#L27) — that starts the hub on `127.0.0.1:4100` and boots the
harness bridge. Open the built-in dashboard at <http://127.0.0.1:4100/>.
See [docs/BOOTING.md](docs/BOOTING.md) for the exact autostart chain.

### 2. Standalone (no DSH plugin loader)

```bash
./start-hub.sh                 # hub on 127.0.0.1:4100 (foreground)
# or, with a custom port / token:
DSH_COORD_HUB_PORT=4200 DSH_COORD_HUB_TOKEN=secret ./start-hub.sh
```

`start-hub.sh` sets safe defaults, checks the port is free, and runs
`node coord-core/index.js` directly (the standalone path at
[index.js#L1072](coord-core/index.js#L1072)).

### 3. Discord mirror

```bash
cd channel-ui/discord
cp .env.example .env           # then fill in DISCORD_TOKEN / DISCORD_GUILD_ID
npm install
node discord-bot.js
```

The bot needs the hub to be reachable (default `http://127.0.0.1:4100`).
See [channel-ui/discord/README.md](channel-ui/discord/README.md).

---

## Does it auto-start when I boot `dsh web`?

**Yes — by design, and it is fully wired up.** When you boot a profile whose
`cordis.patch.yml` is active, DSH loads the plugin and calls
[`coord-core` `apply()`](coord-core/index.js#L27). That:

1. starts the hub HTTP server on **`127.0.0.1:4100`** ([index.js#L915](coord-core/index.js#L915)), and
2. calls [`harnessBridge.init()`](coord-core/harness-bridge.js#L1033), which
   **spawns a real DSH gateway** (default port `3120`) and starts the
   inventory / tail / delivery loops ([harness-bridge.js#L1005](coord-core/harness-bridge.js#L1005)).

So no manual step is required — the entire coordination layer comes up with the GUI.

> **Honesty note:** this autostart is *implemented* but has not been *exercised* in the
> currently-running local instance (that GUI was not booted with the patch active, so the
> hub is down on `4100`). Install/activate the patch in a profile and reboot it to see it.
> Full detail: [docs/BOOTING.md](docs/BOOTING.md#is-autostart-real).

---

## Repository layout

```
dsh-agent-swarm/
├── README.md                  ← you are here
├── cordis.patch.yml           ← top-level plugin composition (the 3 plugin entries)
├── start-hub.sh               ← standalone hub launcher
├── test-ui.js                 ← quick UI smoke test
├── docs/
│   ├── ARCHITECTURE.md        ← how it works, end to end
│   ├── API.md                 ← hub + harness REST reference
│   ├── BOOTING.md             ← how to start / stop, autostart chain
│   ├── ENV.md                 ← every environment variable
│   ├── STATUS.md              ← current state + known gaps
│   └── REQUIREMENTS.md        ← original design spec (reference)
├── coord-core/                ← the hub + harness bridge
│   ├── README.md              ← per-component docs
│   ├── index.js               ← hub HTTP server, store, REST API, web UI
│   ├── harness-bridge.js      ← live-DSH bridge + delivery engine
│   ├── start-harness.sh       ← standalone DSH-gateway launcher
│   └── cordis.patch.yml
├── mode-system/               ← run modes + prompt layers
│   ├── README.md
│   ├── index.js
│   └── cordis.patch.yml
├── resource-mgr/              ← leases + wake
│   ├── README.md
│   ├── index.js
│   └── cordis.patch.yml
├── channel-ui/
│   ├── README.md
│   └── discord/               ← Discord bot
│       ├── README.md
│       ├── discord-bot.js
│       ├── .env.example
│       └── cordis.patch.yml
└── tests/                     ← busy-probe, integration + UI tests
    └── README.md
```

---

## Documentation

- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — the components, data flow, and how a
  message actually travels from a DSH session to a Discord channel (and back).
- **[docs/API.md](docs/API.md)** — every REST endpoint on the hub and the harness bridge.
- **[docs/BOOTING.md](docs/BOOTING.md)** — the three boot paths, the port map, and how to stop.
- **[docs/ENV.md](docs/ENV.md)** — a complete reference of every `DSH_*` / `DASH_HUB_*` / `DISCORD_*` variable.
- **[docs/STATUS.md](docs/STATUS.md)** — what is built and verified, and what is still open.
- **[docs/REQUIREMENTS.md](docs/REQUIREMENTS.md)** — the original design spec (reference).

### Per-component READMEs

Every component directory also has its own README that goes deeper than the `docs/` set:

- **[coord-core/README.md](coord-core/README.md)** — the hub: entry point, JSON-file store, harness bridge, auth.
- **[mode-system/README.md](mode-system/README.md)** — run modes, the hub-client API, prompt compilation.
- **[resource-mgr/README.md](resource-mgr/README.md)** — leases, the wake watcher, delivery mutation.
- **[channel-ui/README.md](channel-ui/README.md)** — the channel layer (and the “not a PWA” note).
- **[channel-ui/discord/README.md](channel-ui/discord/README.md)** — the Discord bot: both sync layers, config, state.
- **[tests/README.md](tests/README.md)** — the probe / integration / UI test harness.

---

## Security

- **No secrets are committed.** The only sensitive value — the Discord bot token — is read
  from the `DISCORD_TOKEN` environment variable (`.env`, which is gitignored) and the bot
  refuses to start without it.
- Copy [`channel-ui/discord/.env.example`](channel-ui/discord/.env.example) to `.env` and fill it in.
- The hub listens on **loopback only** (`127.0.0.1`) and uses a Bearer token
  (resolved via `lib/hub-token.cjs` (env `DSH_COORD_HUB_TOKEN`, else 0600 `<hub-data-dir>/hub-token` file; no default)). Run the
  hub on a shared machine.
