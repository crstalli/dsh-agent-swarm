# Task card: wake

## Purpose
The dsh-side half of waking a session. The real watcher lives in
the hub (card 00, no LLM). This plugin registers how a resumed
session should be woken, and what wake policy each subscription
uses.

## Files you own (exclusive)
- `plugins/wake/` — plugin code
- `plugins/wake/README.md`

## Do NOT touch
- Hub watcher code (card 00). You define the resume contract it
  calls; you do not poll the DB from inside dsh.
- Broadcast fan-out (card 02). Wake consumes deliveries; it does
  not create them.

## What you build
- Wake policies per subscription: immediate / batched (N messages
  or M minutes) / on-resource-free / scheduled (deliver_at) /
  poll-only.
- Resume contract: given a session id + delivery summaries, resume
  that session (ctx.agents.resume / SDK resume_session / CLI
  headless --session-id) with one injected turn listing delivery
  ids, types, summaries, and pointers. The agent then reads full
  details from the hub only for deliveries it cares about.
- Guards, enforced with the hub + leases (card 06): never wake an
  already-running session twice; never wake a session whose
  resource lease is held (e.g. B65 while rendering); batch
  multiple pending deliveries into one wake turn.
- Failure handling: failed wake keeps the delivery pending with
  backoff; after 5 attempts it dead-letters and notifies the
  parent session.

## API you consume
- Hub: deliveries, sessions, leases (card 00, card 06).

## Acceptance criteria
- A paused session with a new immediate delivery is resumed
  within one watcher poll cycle, with a summary turn, not the
  full payload.
- Four pending deliveries batch into one wake, not four.
- A wake is never duplicated when web + TUI are both running.
- A B65 session is not woken while a render lease is held; it
  wakes when the lease is released.
