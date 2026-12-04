# Hub REST API

Everything below is served by the **hub** on **`http://127.0.0.1:4100`** (default; override
with `DSH_COORD_HUB_PORT`). The hub is a raw `http` server with manual
`pathname`/`method` dispatch — there is no router, no Express, no OpenAPI generator. This
document is written from the actual dispatch code in [`coord-core/index.js`](../coord-core/index.js).

## Conventions

- **Auth.** All JSON routes require `Authorization: Bearer <token>` where
  `<token>` is the resolved hub token: resolved via `lib/hub-token.cjs` (env `DSH_COORD_HUB_TOKEN`, else 0600 `<hub-data-dir>/hub-token` file; no default). The built-in HTML UI routes
  (`/`, `/ui/*`) are reachable without a header. See
  [ARCHITECTURE.md §1](ARCHITECTURE.md#1-coord-core--the-hub).
- **Bodies** are JSON (`Content-Type: application/json`) unless noted.
- **Topics** are session ids, addressed **verbatim** (e.g. `session-<uuid>`). Do **not**
  add another `session-` prefix — the topic you send is used as-is.
- A **200** response is JSON; a missing/unknown route is a `404`; a failed submit surfaces
  as a `502` from the harness proxy.

---

## Health

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | `{ status: "ok", port, sessions, modes, harness: <bridge status> }` |

`harness` reports the bridge's live status (`online` / `starting` / `offline` / `error` +
`detail` + seq cursor).

---

## Built-in web UI (HTML)

| Path | Page |
|------|------|
| `GET /` | Dashboard — overview cards + list of endpoints |
| `GET /ui/modes` | Run modes (list + create form) |
| `GET /ui/sessions` | Sessions |
| `GET /ui/broadcasts` | Broadcasts |
| `GET /ui/leases` | Leases |
| `GET /ui/subscriptions` | Subscriptions |

These are convenience pages, not the API; use the JSON routes below for automation.

---

## Sessions

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/sessions` | List known sessions |
| `POST` | `/sessions` | Register/refresh a session |
| `GET` | `/sessions/:id` | One session (by topic id) |
| `GET` | `/sessions/:id/state` | Session runtime state |
| `GET` | `/sessions/:id/archive` | Archived rows (incl. dead-lettered deliveries) for the session |
| `GET` | `/sessions/:id/deliveries` | Deliveries for the session |
| `GET` | `/sessions/:id/inbox` | Inbox; add `?acked=1` to include acked items |

A **topic** and a **session** are the same thing addressed by its verbatim id — so
`/sessions/<id>` and `/topics/<id>` describe the same entity from two angles.

---

## Modes

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/modes` | List run modes |
| `POST` | `/modes` | Create a mode `{ name, base_mode, description }` |
| `GET` | `/modes/:id` | One mode |

---

## Broadcasts

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/broadcasts` | List broadcasts |
| `POST` | `/broadcasts` | Broadcast a message to many subscribers |

---

## Topics

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/topics/:topic/messages` | Post a message to a topic → creates a delivery. `:topic` is the **verbatim** session id. |
| `GET` | `/topics/:topic` | Topic details (members, recent activity) |

This is the primary **inbound** path (e.g. what the Discord bot calls).

---

## Leases

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/leases` | List leases |
| `POST` | `/leases` | Acquire a lease `{ resource, ttlMs? }` |

Leases are coordinated by [`resource-mgr`](../resource-mgr/).

---

## Subscriptions

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/subscriptions` | List topic → subscriber mappings |
| `POST` | `/subscriptions` | Subscribe `{ subscriber_id, topic }` |

`subscriber_id` is conventionally the topic id itself (the subscriber listens to its own
topic). See [ARCHITECTURE.md §2](ARCHITECTURE.md#the-topic--subscriber-model).

---

## Deliveries

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/deliveries` | List the live pending queue |
| `POST` | `/deliveries/:id/ack` | Mark a delivery acked (delivered + consumed) |
| `PUT` | `/deliveries/:id` | Update a delivery (used by `resource-mgr` claim / dead-letter) |

The **delivery engine** (retry/backoff/dead-letter) is described in
[ARCHITECTURE.md §2](ARCHITECTURE.md#the-delivery-engine-retry--backoff--dead-letter).

---

## Harness bridge (`/harness/*`)

Served by `harnessBridge.handle()` on the **same** hub port. These proxy the spawned live
DSH gateway and are the clean session-management surface.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/harness/status` | Bridge status (`online`/`starting`/`offline`/`error`, `detail`, cursor) |
| `GET` | `/harness/sessions` | Live DSH sessions from the spawned gateway |
| `POST` | `/harness/sessions` | Create a DSH session `{ cwd?, agentPreset? }` → `{ apiId }` |
| `GET` | `/harness/sessions/:apiId/state` | State of one live session |
| `POST` | `/harness/sessions/:apiId/prompt` | Send a prompt `{ text, mode? }` |
| `POST` | `/harness/sessions/:apiId/rename` | Rename a session `{ title }` |
| `GET` | `/harness/poll?since=<seq>` | Incremental event stream `{ events, cursor, resync?, inventory }` |

---

## Quick curl examples

```bash
HUB=http://127.0.0.1:4100
TOK=$(cat ~/.dsh-hub/coord/hub-token)

# health
curl -s $HUB/health

# create a live DSH session, capture apiId
curl -s -X POST $HUB/harness/sessions -H "Authorization: Bearer $TOK" \
     -H 'Content-Type: application/json' -d '{"cwd":"/tmp/work"}'
# → {"apiId":"session-cb8876e0-…"}

# post a message to that session's topic (topic is the verbatim apiId)
SESSION="session-cb8876e0-…"
curl -s -X POST $HUB/topics/$SESSION/messages -H "Authorization: Bearer $TOK" \
     -H 'Content-Type: application/json' -d '{"text":"hello"}'

# poll new events
curl -s "$HUB/harness/poll?since=0" -H "Authorization: Bearer $TOK"
```
