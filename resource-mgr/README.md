# resource-mgr — leases + wake

Implements wake (card 03) and leases (card 06). It guards **scarce resources** (model routes,
GPU, seats) with TTL leases and **wakes** paused sessions with pending deliveries.

## Role in the system

Like mode-system, resource-mgr is a **hub client**: it reads `DSH_COORD_HUB_URL`
(default `http://127.0.0.1:4100`) and `DSH_COORD_HUB_TOKEN` (env or hub-token file via lib/hub-token.cjs), and holds no
state of its own ([`index.js#L29`](index.js#L29)).

## Entry point

`module.exports.apply(ctx, config)` ([`index.js#L20`](index.js#L20)). Reads `leaseTtl`
(default `300000` ms) and `wakePollInterval` (default `3000` ms) from config and starts the wake
watcher.

## Leases

| Operation | Hub call | Meaning |
|-----------|----------|---------|
| checkout | `POST /leases` `{action:'checkout', resource, holder, ttl}` | Hold a resource for `ttl` ms. |
| checkin | `POST /leases` `{action:'checkin', resource, holder}` | Release it early. |
| is held | `GET /leases` + expiry check | True if a live lease covers `resource`. |
| for session | `GET /leases` + filter | Leases held by a session. |

## Wake

- **`wakeSession(sessionId)`** ([`index.js#L87`](index.js#L87)) — reads the session inbox
  (`GET /sessions/:id/inbox`), builds a summary turn from the top pending deliveries, resumes the
  session via `agents.resume` (fallback: `coordHub.createSession`), then acks them
  (`POST /deliveries/:id/ack`).
- **`batchedWake(sessionId)`** — groups pending deliveries by `subscriber_id` and wakes each with
  one batched turn.

### Wake watcher

`startWakeWatcher` ([`index.js#L181`](index.js#L181)) runs on `wakePollInterval` and, for each
`pending` delivery with `wake_policy === 'immediate'`: marks it `waking`, **acks + skips** if the
subscriber is already `running`, **reverts to `pending`** if its resource lease is held, otherwise
wakes it. This is a **separate** poller from the harness-bridge's delivery loop (the bridge handles
the retry/backoff/dead-letter path; this watcher handles the "wake the session" path). It starts 1 s
after init and on `session/start`, and stops on `session/end` ([`index.js#L294`](index.js#L294)).

## Delivery mutation (partial)

`claimDelivery` ([`index.js#L151`](index.js#L151)) and `deadLetter`
([`index.js#L170`](index.js#L170)) mutate deliveries with `PUT /deliveries/:id`. This path is
**not yet fully tightened** to match the bridge's own dead-letter semantics — tracked as an open
item in [`../docs/STATUS.md`](../docs/STATUS.md).

## Commands

- `/resource checkout <resource> <session> [ttl]` — hold a resource; prints “Lease checked out”.
- `/resource checkin <resource> <session>` — release it early; prints “Lease released”.
- `/resource list` — list active leases (resource, holder, expiry).
- `/resource register <name> [maxSlots]` — register a resource (stub).
- `/wake <session>` — wake a paused session now (`wakeSession`).

## Services

- `ctx.provide('leases', …)` — `checkout`, `checkin`, `isHeld`, `getForSession`, `register`.
- `ctx.provide('wake', …)` — `wake`, `batchedWake`, `claimDelivery`, `isLeaseHeld`.

## Files

| File | Role |
|------|------|
| `index.js` | Hub client, lease ops, wake coordinator + watcher, delivery mutation, `/resource` commands. |
| `cordis.patch.yml` | Standalone single-entry plugin manifest (`leaseTtl`, `wakePollInterval`, `hubToken`). |

## Env / config

- `DSH_COORD_HUB_URL`, `DSH_COORD_HUB_TOKEN` — hub connection.
- `leaseTtl` (config) — lease TTL ms; default `300000`.
- `wakePollInterval` (config) — wake-watch tick ms; default `3000`.

See [`../docs/ENV.md`](../docs/ENV.md#client-plugins-mode-system-resource-mgr).
