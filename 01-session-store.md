# Task card: session-store

## Purpose
Mirror dsh session history into the hub so sessions are queryable
across processes. This is a projection, not a replacement.

## Files you own (exclusive)
- `plugins/session-store/` — plugin code
- `plugins/session-store/README.md`

## Do NOT touch
- Dsh's own JSONL persistence. It stays canonical for a single
  session's transcript.
- Hub server code (card 00). You call its API.

## What you build
- Subscribe to dsh's `session/event` feed (the same seam dsh's
  own persistence uses).
- On session created / event / disposed, upsert the hub row:
  id, parent_id (from SessionHeader.parentSession), project_id,
  mode_id, prompt_version, status, summary.
- On fork, create a child row with the parent link, never copy
  the parent's transcript.
- SESSION.md: your plugin writes/updates its own session card
  at spawn, on status change, and on completion.

## API you consume
- Hub: `POST /sessions`, `PUT /sessions/:id/state`,
  `GET /sessions/:id/subtree` (card 00).

## Acceptance criteria
- A session created in TUI appears in the hub and is visible to
  a web-process client within seconds, with correct parent link.
- Forking a session creates a child row, parent row unchanged.
- Killing/restarting dsh does not lose hub rows already written;
  on restart, missing sessions are backfilled from JSONL, not
  duplicated.
- No transcript text is stored in the hub DB — only headers,
  summaries, and pointers.
