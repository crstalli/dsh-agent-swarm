# Discord bot — channel mirror

A **standalone** Discord bot (`discord-bot.js`, ~1500 lines) that mirrors DSH sessions into a
Discord guild. Messages flow both ways. It is its own process and its own plugin — **not** part
of the top-level `cordis.patch.yml`.

> **Not a PWA.** This is a Discord bot, not a web app. The hub's HTML dashboard is separate
> (see [`../../coord-core/README.md`](../../coord-core/README.md)).

## Two sync layers

The bot runs two independent mirrors at once:

1. **Hub-store sync** — sessions and deliveries stored in the hub's JSON store
   (via the hub REST API) are mirrored into channels, with deliveries appearing as messages and
   long outputs as threads.
2. **DSH harness layer** — mirrors **every live DSH session** by polling the hub's
   `/api/harness/poll` (the bridge to the real gateway on port 3120). Each live session gets its
   own channel under the cwd-based categories (`f / ai / cztl / windows / other`), the channel
   **topic carries `DSH Session <apiId>`** as the restart-recovery key, channel names follow live
   renames, and assistant output is relayed in-channel. Archived sessions collapse into a single
   index channel to stay under the Discord guild channel cap. Purely additive — the hub-store sync
   keeps running alongside it.

Both layers poll the hub every **1.5 s** (keeps DSH→Discord sync inside the 5 s target).

## Configuration

Config is read from `.env` (see [`.env.example`](.env.example)) or the environment:

| Variable | Required | Default | Meaning |
|----------|----------|---------|---------|
| `DISCORD_TOKEN` | **yes** | — | Bot token. The bot **refuses to start** without it. |
| `DISCORD_GUILD_ID` | — | — | The Discord server (guild) to mirror into. |
| `DISCORD_CHANNEL_CATEGORY_ID` | — | — | Category under which session channels are created. |
| `DSH_COORD_HUB_URL` | — | `http://127.0.0.1:4100` | Hub to talk to. |
| `DSH_COORD_HUB_TOKEN` | — | — (env or hub-token file, no default) | Bearer token for the hub API. |

The bot needs a **running hub** and, for the harness layer, a **running gateway** (the bridge
spawns one automatically when the hub starts as a plugin).

## Discord portal setup

- Enable the **Message Content** privileged gateway intent (required); the bot deliberately does
  **not** request Guild Members.
- Grant `MANAGE_CHANNELS`, `SEND_MESSAGES`, `READ_MESSAGE_HISTORY`, `CREATE_PUBLIC_THREADS`.
- Invite with the `bot` scope and those permissions.

## Resilience details

- **Outbox** — Discord→DSH posts that fail because the hub is briefly unreachable are queued
  (max 1000, 20 attempts, 1 h max age) and drained once the hub answers, so nothing is dropped
  during a hub restart.
- **Dedup** — `postedDeliveries` prevents a delivery being posted twice across overlapping poll
  windows.
- **Restart recovery** — the `DSH Session <apiId>` channel topic is re-read on start, so the
  bot reconnects its channels without losing the mapping.
- **Pacing / throttling** — REST create/delete calls are paced (120 ms); per-channel renames
  (60 s) and topic updates (5 s) are throttled.

## State files

| File | Purpose |
|------|---------|
| [`harness-state.json`](harness-state.json) | Persisted harness cursor + channel maps (restart recovery). |
| [`.harness-sync-paused`](.harness-sync-paused) | Marker that pauses harness sync (used by integration tests). |
| [`bot.log`](bot.log) | Bot output log. |
| [`.env` / `.env.example`](.env.example) | Live / sample configuration. |

## Setup

```bash
cd channel-ui/discord
npm install
cp .env.example .env     # then fill DISCORD_TOKEN, GUILD_ID, category id
node discord-bot.js
```

## Files

| File | Role |
|------|------|
| [`discord-bot.js`](discord-bot.js) | The bot: both sync layers, commands, outbox, state. |
| [`package.json`](package.json) | Dependencies (`discord.js`, `node-fetch`). |
| [`cordis.patch.yml`](cordis.patch.yml) | Standalone plugin manifest for the bot (env / hooks / discord config). |
| [`.env.example`](.env.example) | Template for the env config. |
| [`DISCORD-TESTING.md`](DISCORD-TESTING.md) | Discord-specific test notes. |
| [`README.md`](README.md) | This file. |

## Env / links

See [`../../docs/ENV.md`](../../docs/ENV.md#discord-bridge-channel-uidiscorddiscord-botjs) for the full
env list, [`../../docs/API.md`](../../docs/API.md#harness-bridge-harness) for the `/harness/*` routes
the harness layer polls, and [`../../docs/STATUS.md`](../../docs/STATUS.md) for the hub-token
consistency note (bot and hub must agree on the token).
