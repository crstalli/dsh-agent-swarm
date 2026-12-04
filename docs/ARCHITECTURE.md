# Architecture

How DSH Agent Swarm works, end to end. This document is written to be followed by a human
who has never seen the code. Every claim points at the source.

## The big picture

```mermaid
flowchart TD
    subgraph Browser
        GUI["dsh web<br/>(the GUI you see)"]
    end

    subgraph DSH[DSH process  (one profile)]
        PLUG["cordis plugin loader"]
        subgraph HUB["coord-core — the HUB  (127.0.0.1:4100)"]
            API["REST API + web UI (/ui)"]
            STORE["JSON file store<br/>(HUB_DB_DIR)"]
            subgraph BRIDGE["harness-bridge  (in-process)"]
                HAPI["/harness/* API"]
                LOOPS["inventory + tail + delivery loops"]
            end
        end
        MODES["mode-system<br/>run modes + prompt layers"]
        RES["resource-mgr<br/>leases + wake"]
    end

    GW["Spawned DSH gateway<br/>(127.0.0.1:3120)"]
    DC["Discord"]

    GUI -->|loads| PLUG
    PLUG -->|apply()| API
    API --> STORE
    API --> BRIDGE
    BRIDGE -->|spawns + talks to| GW
    GW -->|live DSH sessions/events| LOOPS
    LOOPS -->|topics, deliveries| STORE
    HUB <-->|REST over localhost| DISCORDBOT["channel-ui / Discord bot"]
    DISCORDBOT <--> DC
    MODES -. shapes .-> HUB
    RES -. leases / wake .-> HUB
```

**Three tiers, four moving parts:**

1. **The hub** (`coord-core`) — a plain Node.js HTTP server. It owns all shared state
   (sessions, modes, broadcasts, leases, subscriptions, deliveries) in a JSON file store,
   and it serves a REST API plus a small built-in HTML dashboard.
2. **The harness bridge** — lives *inside* the hub process. It spawns a real DSH gateway
   as a child process, keeps a live view of that gateway's sessions, and runs the
   **delivery engine** that fans messages out to subscribers (with retry and dead-lettering).
3. **Run modes** (`mode-system`) and **leases** (`resource-mgr`) — optional add-ons that
   shape *how* a session runs and who *holds* a resource.
4. **The Discord mirror** (`channel-ui/discord`) — a separate Discord bot process that reads
   the hub over REST and mirrors sessions into Discord channels (and back).

---

## 1. coord-core — the hub

Source: [`coord-core/index.js`](../coord-core/index.js).

The hub is a raw `http` server (no Express). `apply()` is the DSH plugin entry point
([`index.js#L27`](../coord-core/index.js#L27)); a standalone path at
[`index.js#L1072`](../coord-core/index.js#L1072) lets you run it with plain `node`.

- **Port / host:** `DSH_COORD_HUB_PORT` (default `4100`), bound to **`127.0.0.1` only**
  ([`index.js#L915`](../coord-core/index.js#L915)). It is never exposed to the network.
- **Auth:** every non-UI route is guarded by a Bearer token
  (resolved via `lib/hub-token.cjs` (env `DSH_COORD_HUB_TOKEN`, else 0600 `<hub-data-dir>/hub-token` file; no default)) via `checkAuth`
  ([`index.js#L402`](../coord-core/index.js#L402)). The `Authorization` header is compared
  to `HUB_TOKEN`. (There is an intentional no-header bypass path for the built-in UI; see
  [STATUS.md](STATUS.md) for the hardening that is still open.)
- **The store:** a tiny JSON-file store (`store` object,
  [`index.js#L76`](../coord-core/index.js#L76)). Each collection is one file named
  `<name>.json` under `HUB_DB_DIR`:

  | File | Contents |
  |------|----------|
  | `sessions.json` | known sessions (mirrored from DSH) |
  | `modes.json` | run modes |
  | `broadcasts.json` | broadcast messages |
  | `leases.json` | resource leases |
  | `subscriptions.json` | topic → subscriber mappings |
  | `deliveries.json` | pending delivery queue (live) |
  | `state.json` | harness-bridge runtime state |

  `HUB_DB_DIR` resolution ([`index.js#L40`](../coord-core/index.js#L40)): an explicit
  `DASH_HUB_DB_DIR` wins; otherwise it uses a stable per-user location
  **`~/.dsh-hub/coord`** (a legacy CWD store is migrated once on first run).
  `saveAll()` writes every collection back to disk on each mutation — **this means editing
  the files by hand only sticks while the hub is stopped.**

- **The web UI:** `GET /` returns a dashboard
  ([`index.js#L290`](../coord-core/index.js#L290)) and there are sub-pages
  `/ui/modes`, `/ui/sessions`, `/ui/broadcasts`, `/ui/leases`, `/ui/subscriptions`.

---

## 2. harness-bridge — the live-DSH bridge + delivery engine

Source: [`coord-core/harness-bridge.js`](../coord-core/harness-bridge.js). It is `require`d by
the hub ([`index.js#L22`](../coord-core/index.js#L22)) and initialised during `apply()`
([`index.js#L215`](../coord-core/index.js#L215)).

`init()` ([`harness-bridge.js#L1033`](../coord-core/harness-bridge.js#L1033)) does two things:

1. **`ensureServer()`** — spawns a **real DSH gateway** as a child process:
   `dsh --profile <profile> --port <port> --no-open` (default profile `discord-bridge`,
   default port `3120`), in its own profile dir (`~/.dsh/profiles/<profile>/`). It reads the
   gateway's auth token from its boot log and restarts it automatically if it exits.
2. **`startLoops()`** ([`harness-bridge.js#L1005`](../coord-core/harness-bridge.js#L1005)) —
   three `setInterval` timers (all `.unref()`'d so they never keep the process alive):

   | Loop | Interval env | Job |
   |------|--------------|-----|
   | `tickInventory` | `DSH_HARNESS_INVENTORY_MS` | refresh the list of live DSH sessions |
   | `tickTail` | `DSH_HARNESS_TAIL_MS` | tail new events/messages from active sessions |
   | `tickDeliveries` | `DSH_HARNESS_DELIVERY_MS` | run the **delivery engine** |

The bridge exposes a clean **`/harness/*`** REST API on the hub's own port (4100), proxied by
`harnessBridge.handle()` ([`index.js#L441`](../coord-core/index.js#L441)):

- `GET /harness/status`
- `GET /harness/sessions`
- `POST /harness/sessions` `{cwd?, agentPreset?}` → `{apiId}`
- `GET /harness/sessions/:apiId/state`
- `POST /harness/sessions/:apiId/prompt` `{text, mode?}`
- `POST /harness/sessions/:apiId/rename` `{title}`
- `GET /harness/poll?since=<seq>` → `{events, cursor, resync?, inventory}`

### The topic → subscriber model

- A **topic** is a session, addressed *verbatim* (the session id, e.g. `session-<uuid>`).
- A **subscriber** is identified by that exact topic id. The raw id is passed straight
  through to the gateway, which knows each shape — new gateway sessions are
  `session-<uuid>`, pre-existing on-disk ones are bare `<uuid>` — so the route accepts both
  forms ([`harness-bridge.js#L963`](../coord-core/harness-bridge.js#L963)). (A classic bug
  is double-prefixing — posting to `session-<T>` when the topic is already `session-<T>`;
  the topic you send is used verbatim.)
- A message posted to a topic is turned into a **delivery** row that the delivery engine
  fans out to that topic's subscribers.

### The delivery engine (retry → backoff → dead-letter)

`tickDeliveries()` ([`harness-bridge.js#L786`](../coord-core/harness-bridge.js#L786)) walks the
pending `deliveries.json` queue on every interval:

1. For each pending delivery it attempts to **submit** it (i.e. actually get the message to
   the subscriber — for a live DSH session that means the target session must be able to
   accept a prompt).
2. **Success** → the delivery is completed and recorded as acked.
3. **Failure** → [`recordDeliveryFailure()`](../coord-core/harness-bridge.js#L776) bumps
   `retry_count` and reschedules with exponential backoff:
   `Math.min(30000, 1000 * 2 ** retry_count)` → **2 s, 4 s, 8 s, 16 s, …** (capped at 30 s).
4. **Cap reached** (`retry_count >= DASH_HUB_DELIVERY_MAX_RETRIES`, default **5**) →
   [`deadLetterDelivery()`](../coord-core/harness-bridge.js#L760) moves the row out of the live
   queue into the **archive** with `status: "dead-lettered"`, a `dead_letter_reason`, and a
   `dead_lettered_at` timestamp. It is then never retried again.

> **Note the store key is `status:"dead-lettered"`** (hyphen) — grep for `dead_lettered`
> (underscore) and you will miss it.

**Worked example (busy session).** If the target session is *busy* (its `session.lock` is
held, e.g. by a long `flock -n <lock> -c 'sleep N'`), each submit attempt is rejected, the
backoff doubles each tick, and after 5 failures the delivery is dead-lettered ≈ **t₀ + 36 s**.
This path was proven end to end (evidence: `/mnt/f/ai/probe-busy.txt`,
`/mnt/f/ai/hubdb-demo/deliveriesAcked.json`).

---

## 3. mode-system — run modes + prompt layers

Source: [`mode-system/index.js`](../mode-system/index.js).

A **mode** is a named bundle (e.g. `dev`, `test`, `prod`) that a session can run under.
Modes declare a `base_mode` and one or more **prompt layers** that are composed into the
session's effective prompt. The hub stores modes in `modes.json` and exposes them under
`/modes`. `modesDir` (default `modes/`) is where user-defined mode files are read from.

---

## 4. resource-mgr — leases + wake

Source: [`resource-mgr/index.js`](../resource-mgr/index.js).

- **Leases** let one actor hold a named resource (e.g. a topic or a session) for a TTL
  (`leaseTtl`, default `300000` ms). Leases are stored in `leases.json` and served under
  `/leases`.
- **Claim / dead-letter:** resource-mgr's `claimDelivery` and `deadLetter` handlers update a
  delivery via the hub's `PUT /deliveries/:id` (see [STATUS.md](STATUS.md#open-items-checkable) for the
  still-open tightening).
- **Wake** polling (`wakePollInterval`, default `3000` ms) lets an actor be woken when a
  delivery is ready.

---

## 5. channel-ui / Discord — the mirror

Source: [`channel-ui/discord/discord-bot.js`](../channel-ui/discord/discord-bot.js).

A standalone Discord bot (its own process, its own `.env`) that:

- reads hub state over REST (default hub `http://127.0.0.1:4100`, token from `DISCORD_TOKEN`-adjacent
  `DSH_COORD_HUB_TOKEN`),
- mirrors DSH sessions as Discord channels (grouped under a category),
- routes **Discord → hub** (user types in a channel → becomes a hub delivery to that session)
  and **hub → Discord** (a session's output is posted back to its channel).

It is *not* a PWA; earlier docs that claimed a PWA are obsolete. See
[channel-ui/README.md](../channel-ui/README.md).

---

## How a message travels (end to end)

```mermaid
sequenceDiagram
    participant DSH as Live DSH session (gateway:3120)
    participant BR as harness-bridge
    participant HUB as hub store (4100)
    participant DC as Discord bot
    participant User as Discord user

    DSH->>BR: assistant message / event
    BR->>HUB: tickTail → create/refresh topic + delivery row
    HUB-->>BR: delivery enqueued
    BR->>DC: (poll / subscribe) delivery ready
    DC->>User: post to the session's channel
    User->>DC: types a reply
    DC->>HUB: POST /topics/<session>/messages
    HUB->>BR: new delivery to that session
    BR->>DSH: submit (prompt) — retries w/ backoff, dead-letters on cap
```

- **Outbound (DSH → Discord):** `tickTail` ingests a session's new output, creates a
  delivery, and the Discord bot's poll picks it up and posts it to the channel.
- **Inbound (Discord → DSH):** the bot posts `POST /topics/<session>/messages`; the hub
  creates a delivery; `tickDeliveries` submits it to the live session — with the
  busy-retry → dead-letter behaviour described above.

---

## Ports at a glance

| Port | Who | Bind | Env |
|------|-----|------|-----|
| `4100` | hub (REST + UI + `/harness/*`) | `127.0.0.1` | `DSH_COORD_HUB_PORT` |
| `3120` | spawned DSH gateway | `127.0.0.1` | `DSH_HARNESS_PORT` |
| — | Discord bot | outbound (Discord API) | `DISCORD_TOKEN` (`.env`) |
