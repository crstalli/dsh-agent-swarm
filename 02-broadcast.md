# Task card: broadcast

## Purpose
Publish / subscribe / inbox / ack, between sessions, in one
project. Broadcast, not direct-only, not a topic tree.

## Files you own (exclusive)
- `plugins/broadcast/` — plugin code + agent tools
- `plugins/broadcast/README.md`

## Do NOT touch
- Hub server code (card 00), session-store (card 01), wake (card 03).
  You call the hub API; wake decides when a delivery wakes a session.

## Agent tools you provide
- `coord.publish(broadcast, summary, payload_ref)` — payload_ref
  is a file/artifact pointer, never a large blob.
- `coord.inbox()` — unread deliveries, summaries only.
- `coord.subscribe(broadcast, wake_policy)`,
  `coord.unsubscribe(broadcast)`
- `coord.ack(delivery_id)` — marks that subscriber's copy done.

## Rules
- Broadcast names are flat: `shot.rendered`, `judge.verdict`,
  `gpu.free`, `script.approved`. No hierarchical wildcards in v1.
- Every broadcast carries `project_id`. Sessions only see their
  own project's broadcasts.
- Fan-out: one broadcast row -> one delivery row per subscriber.
  Ack/replay are per-subscriber; one subscriber ignoring a
  broadcast does not cancel it for others.
- A late subscriber can replay: last N broadcasts, or since a
  checkpoint, for broadcasts it is subscribed to.

## API you consume
- Hub: `POST /broadcasts`, `POST /subscriptions`,
  `GET /sessions/:id/inbox`, `POST /deliveries/:id/ack` (card 00).

## Acceptance criteria
- Publishing one broadcast to 3 subscribers creates 3 delivery
  rows; acking one leaves the other two pending.
- A session in project A never receives project B broadcasts.
- Inbox returns summaries + pointers only, never full artifacts.
- Replay works for a session that was paused when a broadcast
  was published.
