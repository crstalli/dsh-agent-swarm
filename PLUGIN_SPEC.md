# Dsh agent-coordination: plugin spec (draft, 2026-10-30)

General-purpose, not film-specific. A project is just a scope id
(`project_id`) in the hub. Film, Unity, job search, etc. are all
projects that reuse the same modes, broadcasts, and tools.

Existing dsh behaviour is kept: dsh still owns sessions, its
append-only event log, replay/fork, and its JSONL persistence.
Everything below is an extension layer on top of that log, not a
replacement for it.

## The light server (not a dsh plugin, the thing plugins talk to)

**coordination-hub** — one small service, one SQLite file, one HTTP API.

- Owns the DB: sessions, state, modes, broadcasts, subscriptions,
  deliveries, leases. Single writer, so SQLite contention is not an
  issue.
- Serves the mode UI (static web page, see below).
- Runs the watcher: polls deliveries every few seconds, claims a
  wakeable delivery, checks session status and resource leases, then
  resumes that dsh session (ctx.agents.resume / SDK resume_session /
  CLI headless --session-id) with a summary turn.
- Nothing in the hub is film-specific. No shot, scene, or render
  logic lives here — those are just broadcast names and state keys
  for one project.

Why a server, not just in-process plugin state: dsh web, TUI, WSL,
and Windows are separate host processes today, and in-process pool
state does not cross them. An HTTP hub does.

## Distinct dsh plugins (thin clients to the hub)

Keep each plugin to one job. A plugin should not own the DB — it
calls the hub API.

### 1. session-store — mirror dsh history into the hub
- Subscribes to the `session/event` feed (the same seam dsh's own
  persistence uses), writes a projection to the hub: session header,
  parent/child, mode id, prompt version, status, summary.
- Does NOT replace JSONL persistence. JSONL stays canonical for a
  single session's transcript; the hub projection is what makes
  sessions queryable across processes.
- Tools: none for agents. Internal only.
- Depends on: hub.

### 2. broadcast — publish / subscribe / inbox
- Agent tools: `coord.publish(broadcast, summary, payload_ref)`,
  `coord.inbox()` (unread deliveries, summaries only),
  `coord.subscribe(broadcast, wake_policy)`,
  `coord.unsubscribe(broadcast)`, `coord.ack(delivery_id)`.
- Broadcasts are flat names, not a topic tree: `shot.rendered`,
  `judge.verdict`, `gpu.free`, `script.approved`. One broadcast row
  fans out to one delivery row per subscriber, so ack/replay are
  per-subscriber.
- Scope: every broadcast carries `project_id`. Sessions only ever
  see their own project's broadcasts.
- Depends on: hub, session-store (for subscriber session ids).

### 3. wake — the watcher shim inside dsh
- The real watcher lives in the hub (light, no LLM). This plugin is
  the dsh-side half: it registers how a resumed session should be
  woken (which profile, which mode, which injected summary format),
  and exposes `coord.wake_policy` per subscription:
  immediate / batched (N messages or M minutes) / on-resource-free /
  scheduled (deliver_at) / poll-only.
- It must never wake an already-running session twice, and must
  never wake a B65 session while a render lease is held — the hub
  checks leases before resuming.
- Depends on: hub, broadcast, leases.

### 4. run-modes — mode registry + creation UI
- A mode is a per-session row, not a global setting: name, base
  mode, description, model route, tools allowed, autonomy level,
  context budget, prompt-layer ids, version.
- Stored two ways, kept in sync: a Markdown file with frontmatter
  (the editable source, see below) and a hub DB row (the queryable
  index). The watcher/hub syncs file changes on save, the way dsh
  already re-digests skill files without a restart.
- Commands: `/mode list`, `/mode create`, `/mode clone <name>`,
  `/mode set <name>` (forks the session — see prompt-layers),
  `/mode diff <a> <b>`, `/mode rollback <version>`.
- Ships the mode UI (served by the hub, not by dsh itself).
- Depends on: hub, prompt-layers, skill-markdowns, leases (for the
  model-route picker).

### 5. prompt-layers — compose the system prompt, keep it small
- Layers, in order: core (tiny, always sent: identity, hub tool
  contract, return contract) -> mode slice -> role slice -> project
  playbook (NOT sent up front; read on demand via a tool).
- Compile at spawn, cache by hash. A subagent gets core + its slice
  + a task card, never the parent's full prompt.
- Changing a session's mode or prompt = fork: new session version,
  same lineage and state, old transcript summarised into the hub,
  new compiled prompt, old session paused/archived. Prompt versions
  are kept, so rollback is a fork back to a previous version.
- Playbook tweaks (tool-read markdown) take effect on the next step
  with no fork, because they were never in the system prompt.
- Depends on: hub, run-modes.

### 6. leases — resource + model-route pool (EXISTS, do not rebuild)
- Chris already made this: a dsh subagent plugin where you configure
  how many of which model (the subagent-pool plugin, design at
  `~/workspace/dsh-subagent-pool/DESIGN.md`). This spec does NOT
  propose rebuilding it.
- Integration work only: generalise it from model routes to scarce
  resources too (B65 VRAM, 3080 slot, ComfyUI render slot), with
  checkout/checkin, expiry, a reaper, and a nested-deadlock guard.
- The wake plugin consults leases before resuming; broadcast does
  not.
- Depends on: hub (leases move out of per-process memory into the
  hub DB, which is what fixes web-vs-TUI having two pools). Until
  that move, the plugin's in-process state is still the source of
  truth for model slots — the hub should import its member/slot
  config, not duplicate it. The mode UI's model picker should read
  from this plugin's config.

### 7. skill-markdowns — one Markdown file per skill/tool
- Registry + indexer, not a new skill format. It reuses dsh's
  existing skill discovery: `<project>/.dsh/skills/<name>/SKILL.md`
  or `~/.dsh/skills/<name>/SKILL.md`, frontmatter `name` +
  `description` required, kebab-case, one level only.
- Each skill/tool gets one Markdown file (see template below) so an
  agent can load it on demand instead of having it stuffed into the
  system prompt. The registry indexes name, description, tools,
  cost/GPU, and side effects — that index is what the mode UI's
  tool checklist is built from.
- New/edited Markdown is picked up without a dsh restart (dsh
  already re-digests the skill catalog before each step); the hub
  re-indexes on file change for the UI.
- Depends on: hub (index only).

## Session tree (added 2026-10-30, at Chris's request)

Sessions are a tree, not a flat list. Dsh already has the seed for
this: SessionHeader carries `parentSession` and `delegationDepth`.
The hub makes it first-class.

- Project is the root grouping: `project_id` scopes every session,
  broadcast, and state key. A project can also have grouping nodes
  (e.g. Scene 1) that are not agents — just folders in the tree.
- Every session has `parent_id` (null for a project root session).
  Spawning a sub-session = adding a child node. Depth is capped
  (same nested-deadlock guard as leases).
- Path: `project / coordinator / judge-shot-12`, like a file path.
  The hub UI shows the tree collapsed/expanded, with status per
  node, so you can see a whole project at a glance.
- Inheritance down the tree: mode (unless overridden at the node),
  project path, shared state keys, broadcast scope. A child does
  not re-declare what it inherits.
- Access, parent -> child: a parent can read a child's status,
  state, summary, and artifacts, query it, pause/resume/kill it,
  and read its transcript summary on demand. It does NOT load the
  child's full transcript into its own context by default — that
  would recreate the parent-context bottleneck.
- Access, child -> parent (vice versa): a child can read ancestor
  shared state (project state + any key an ancestor marked
  `shared`), and can escalate/message its parent. It cannot read
  its parent's full transcript, its parent's private state, or a
  sibling's private state.
- Siblings: no direct private access. Siblings communicate via
  their parent, via project shared state, or via broadcast.
- Lifecycle propagation is explicit, not automatic: pausing a
  parent pauses its subtree only if requested; killing a parent
  either orphans children (they keep running, parent_id set to
  the project root) or kills the subtree — chosen at kill time,
  never silently.
- In the DB this is just `sessions.parent_id` + recursive queries
  (ancestors, subtree). The access check is: viewer may access
  target iff viewer is an ancestor or descendant of target, or
  target's state key is marked shared within the project.

## One Markdown file per session (and per durable thing)

Yes — one Markdown file per session node, mirroring the tree.
Same rule as modes and skills: Markdown is the human-editable
source, the DB is the queryable index. They are kept in sync, not
duplicated by hand.

- Location mirrors the tree: `projects/<project>/sessions/<path>/SESSION.md`
  (grouping nodes get a `GROUP.md` with the same shape, minus model/status).
- This is NOT the transcript. The transcript stays in dsh's JSONL
  log. SESSION.md is the session card: purpose, task, state, next
  step, artifacts, children. Short, re-readable after compaction.
- Frontmatter (indexed by the hub): id, parent_id, project_id,
  mode, model route, status, updated_at.
- Body: Purpose, Task/inputs (pointers, not pasted content),
  State, Next step, Artifacts (pointers), Children (ids + status
  summaries), Decisions (short, dated).
- Who writes it: the session's assistant/updater role, at
  checkpoints — on spawn, on status change, on completion, never
  every turn. The main agent's context stays small; the card is
  what a parent, a resumed session, or a human reads.
- Access follows the tree rule: a parent reads its children's
  cards, a child reads ancestors' shared cards, siblings do not
  read each other's private cards.
- Authority split, to avoid drift arguments: the hub DB is
  authoritative for status, leases, and delivery state; the
  Markdown card is authoritative for purpose/task narrative. If
  they disagree on status, the DB wins and the card is rewritten
  at the next checkpoint.
- Same pattern, already covered above, for the other durable
  things: one Markdown per mode (`modes/<name>.md`), one per
  skill/tool (`SKILL.md` / `TOOL.md`), one README per plugin.
  One file per thing, no mega-doc that every agent has to load.

## What NOT to make a plugin

- The watcher: a hub service component, not a dsh plugin. A plugin
  cannot wake a session that is not running.
- The queue: a SQLite table in the hub, not a broker. Add NATS
  JetStream later only as a push notifier on top of the DB, if
  polling ever feels too slow.
- Project logic (film shots, Unity scenes, job roles): broadcast
  names + state keys + modes + skill Markdowns for one project,
  never hub code.

## Mode creation UI (served by the hub)

Goal: creating a mode should feel like filling in a form, not
editing five configs. One page, no dsh restart.

- Modes list: name, base, model, tools count, version, last used.
  Clone, edit, delete (archive, never hard-delete a version in use).
- Create/edit form:
  - Name (kebab-case), description (one line, shown to agents
    choosing a mode), base mode dropdown (clone from standard,
    creator, coordinator, executor, judge, researcher, or blank).
  - Model route dropdown, populated from leases (pool members +
    allowlist status, so you cannot pick a route dsh will block).
  - Tools checklist, populated from the skill-markdowns index:
    name, one-line description, GPU/cost badge, side-effect badge.
    Checked tools are allowed; unchecked are not offered.
  - Autonomy: confirm-before-write / confirm-before-destructive /
    autonomous, plus max subagents, max tokens, timeout.
  - Context budget: max summary words, whether the mode may spawn
    children, whether it may broadcast.
- Prompt layers editor: tabbed — Core (read-only, shared),
  Mode slice (the main editable Markdown), Role slice (optional),
  Project playbook (links to Markdown files, not pasted in).
  Live token estimate for the compiled prompt, and a warning if
  the compiled prompt exceeds the mode's budget.
- Test: "Spawn test session" — starts a real dsh session in this
  mode with a throwaway task, shows its first response, then
  archives it. No mode is saved as "works" without this, or at
  least without an explicit skip.
- Save: writes `modes/<name>.md` (frontmatter + Markdown layers)
  and a hub DB row in one action, bumps the version, shows the
  diff vs the previous version. Rollback = fork to an old version.
- CLI/chat fallback, same data: `/mode create creator --base
  standard` opens the wizard in chat; the web UI is the nicer path,
  not the only path.

## Markdown template for one skill/tool

File: `.dsh/skills/<kebab-name>/SKILL.md` (or a `TOOL.md` in the
same bundle for a single tool inside a skill — one file per
invocable thing, so the mode UI can list it and an agent can load
just that file).

```markdown
---
name: judge-clip
description: Evaluate one rendered clip against its beat sheet and start frame; returns PASS or FAIL with a fix list.
tools: [read-file, run-vl-judge]
side_effects: [none]        # or: [writes-files, uses-gpu, network]
gpu: b65-time-sliced        # or: none, 3080-always-on
cost: medium                # tokens/time, rough: low | medium | high
when_to_use: After a render finishes, before a clip is locked.
when_not_to_use: Do not use to write prompts — that is the director.
inputs: [clip_path, beat_sheet, start_frame]
outputs: PASS | FAIL + fix list (max 5 items)
example: judge-clip shot-12-clip.mp4
limits: Frame + transcript only; cannot judge audio sync without the transcript file.
---

# Judge clip
<the actual instructions, kept short — this file is loaded on demand,
not pasted into the system prompt>
```

Rules for these files: one job per file, inputs/outputs explicit,
side effects and GPU declared in frontmatter (the UI and the lease
plugin read those, the agent does not have to guess), and no
project-specific paths baked in — paths come from the task card.

## MVP order (so this does not become seven plugins at once)

1. Hub + session-store + broadcast (the coordination core).
2. Run-modes + prompt-layers + mode UI (modes are useless without
   a way to make them).
3. Leases moved into the hub (fixes the two-pools problem).
4. Wake watcher (needs 1–3 to be useful).
5. Skill-markdowns index (needs the mode UI to consume it; the
   Markdown files themselves can start immediately, index later).

A single plugin that does 1–4 badly is worse than four small ones
that each do one thing and talk to the hub. Split on the hub
boundary, not on vibes.
