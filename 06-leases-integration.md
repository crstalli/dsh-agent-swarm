# Task card: leases — INTEGRATION ONLY, do not rebuild

## Purpose
Integrate Chris's existing dsh subagent plugin — the one where
you configure how many of which model — into the hub design.
Do NOT build a new pool plugin.

## Background (already exists)
- Design: `~/workspace/dsh-subagent-pool/DESIGN.md`
- The plugin leases model routes (dsh owns agent lifecycles),
  via the `subagents` service read waterfall, steered through
  `SubagentStartRequest.agentOptions`.
- Gotchas that still apply: every pool route must be on dsh's
  `subagent-model-selection` allowlist, pool state is currently
  per host process (web + TUI = two pools), do not co-install
  dsh-llm-fallbacks on the same agents, nested same-role checkout
  deadlocks without a guard.

## Files you own (exclusive)
- `plugins/leases-integration/` — adapter code only
- `plugins/leases-integration/README.md`

## Do NOT touch
- The existing subagent plugin's core logic, except through an
  adapter. If it needs a change, propose it to Chris/integrator
  first — do not fork it silently.

## What you build
- Adapter: read the existing plugin's member/slot config and
  expose it to the hub (members, slots, allowlist status) and to
  the mode UI's model picker (card 04).
- Generalise leases, via the adapter + hub, from model routes
  only to scarce resources too: B65 VRAM, 3080 slot, ComfyUI
  render slot. Same checkout/checkin, expiry, reaper, and
  nested-deadlock guard semantics.
- Move lease state out of per-process memory into the hub DB
  (card 00), so web + TUI share one pool. Until that move is
  complete, the plugin's in-process state remains the source of
  truth for model slots — the hub imports it, it does not
  duplicate it.
- Wake (card 03) consults leases before resuming; broadcast
  (card 02) does not.

## Open questions for Chris (do not guess these)
- Current config location/format and current slot counts.
- Behaviour when slots are full: queue / bypass / fail?
- Is lease state still per-process?

## Acceptance criteria
- Mode UI model picker matches the existing plugin's config
  exactly, including allowlist-blocked routes being unpickable.
- A lease held in TUI is visible to a web-process client.
- Wake never resumes a session whose resource lease is held.
- Existing subagent behaviour is unchanged when the hub is down:
  the plugin degrades to its current in-process behaviour, it
  does not fail sessions.
