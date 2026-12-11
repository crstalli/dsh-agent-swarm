# Task card: integrator-judge (do NOT build, validate)

## Purpose
Merge the other cards' work, test it end to end, and validate.
You build nothing new except integration glue and tests. You
never judge your own build — you are the judge for everyone else.

## Files you own (exclusive)
- `integration/` — merge notes, test scripts, integration README
- `integration/DECISIONS.md` — every contract change decision,
  dated, with who proposed it.

## Do NOT touch
- Builders' plugin code, except to merge it. If a plugin is
  wrong, send it back with findings — do not rewrite it yourself
  and call it validated.

## What you do, in order
1. Freeze contracts first (see plugins/README.md). No builder
   changes a frozen contract without a proposal in DECISIONS.md.
2. Merge in order: hub + session-store, then broadcast + modes,
   then wake + leases integration, then skill-markdowns index.
3. For each plugin, validate: built what was asked, works,
   broke nothing. PASS, or FAIL with findings back to the
   builder. Max 3 FAIL rounds per plugin, then escalate to Chris.
4. End-to-end test, one project, one tree: coordinator spawns a
   judge, judge publishes a broadcast, coordinator wakes on it,
   a mode is created in the UI and used by a new session, a
   session is forked on mode change. All through the hub, across
   two dsh host processes.
5. Keep every builder's SESSION.md readable: status, next step,
   artifacts, decisions. If a card is stale, ask the builder to
   update it — do not guess.

## Acceptance criteria
- All 8 cards merged, all acceptance criteria in their cards
  checked, failures documented in DECISIONS.md.
- The end-to-end test above passes, with no builder's code
  edited by the judge to make it pass.
- A human can follow integration/README.md to run the whole
  system from scratch.
