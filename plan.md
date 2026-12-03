# dsh-agent-swarm — Architecture Vet & Implementation Plan

*Author: DSH agent (automated). Date: 2026-11-30 ~18:59 ET.*
*Status: research complete; implementation starting at **Phase 1**.*
*Read this top-to-bottom to steer; §7 lists the decisions I'm making by default.*

> **Constraint honored throughout:** the live bundle (hub on `4100`, gateway on
> `3120`, bound by the main web PID 1380) must keep working. Every change is
> applied via `cordis.patch.yml` live-reload and verified with
> `curl 127.0.0.1:4100/health`. Nothing touches the main web GUI, its sessions,
> or the shared `discord-bridge` profile.

---

## 1. Executive summary

The bundle is architecturally sound at the *hub* layer (coord-core): a real
lightweight coordination server — JSON-file store, REST + inline dashboard, a
harness-bridge that spawns and mirrors a real second DSH gateway, and a
retry/backoff/dead-letter delivery engine. Two-queue delivery (live
`deliveries` + capped `deliveriesAcked` archive) is a clean model.

**The breakage is almost entirely in the DSH-integration layer** — the two thin
plugins (`mode-system`, `resource-mgr`) were written against a *guessed* DSH
contract. Against the real `@deepseek-ai/cordis` 4.1.0 + `@deepseek-ai/dsh`
0.2.2-rc.1 sources, three contract bugs are confirmed:

1. **Slash commands never register.** They use `ctx.get('command')` (singular) +
   a Commander-style chain. The real service is `ctx.get('commands')` and the
   real API is `commands.register({name, description, input?, handler})`.
   ⇒ *Every `/mode …`, `/resource …`, `/wake …` command silently does not exist.*
2. **The wake path targets the wrong process *and* the wrong API.** It calls
   `ctx.agents.resume(sessionId, turn)`. (a) The workers live in the **spawned
   gateway** (port 3120), not in the host web — `ctx.agents` is the host
   profile's registry, so it can't see them. (b) Even for host agents the
   signature is `agents.resume({resumeSessionId, …}) → AgentHandle`, then
   `handle.agent.followup(msg)` injects a turn.
3. **Dead session-event wiring.** `session/start|end|update` events do not exist
   anywhere in DSH/cordis, so `mode-system`'s prompt-recompile listener and
   `resource-mgr`'s watcher start/stop listeners never fire. Only the 1-second
   `setTimeout` fallback keeps the wake-watcher alive (functionally OK).

Everything else (auth bypass, hardcoded `dev-token`, UI dead links, JSON store
concurrency, dual delivery writers, no config in the patch) are real but lower-
severity and are scoped into later phases.

**Good news from the source-of-truth cross-check:**
- `mode-system`'s prompt composition (core + mode + role, *playbook on demand*)
  is actually **correct** per Card 05 — only the "Layer 4" comment misleads.
- `resource-mgr`'s *wake logic* (one summary turn, ≤4/≤10 lines, ack) matches
  Card 03 — only the *delivery call* is wrong.
- `ctx.on` auto-disposes with the fiber, so the (dead) listeners are **not** a
  memory leak.

---

## 2. Architecture (as-built, confirmed)

### 2.1 Two-process topology

```
dsh --profile web web          (PID 1380, :3080 — main GUI, = my session's process)
  └─ cordis loader (live-reload via cordis.patch.yml)
       ├─ coord-core      ──► HUB: REST + dashboard + /harness/*  on 127.0.0.1:4100
       │     └─ harness-bridge
       │           ├─ spawns  dsh --profile discord-bridge --port 3120 --no-open
       │           │          (detached gateway = the SWARM's worker sessions)
       │           └─ 3 loops: inventory / tail / delivery  (retry→backoff→dead-letter)
       ├─ mode-system     ──► thin plugin; compiles prompts; /mode … commands
       └─ resource-mgr    ──► thin plugin; leases + wake; /resource … /wake … commands
channel-ui/discord         (separate node process, needs DISCORD_TOKEN) ──► hub REST
```

- **Hub (coord-core)** runs *in-process* in the host web. It is the single brain.
  Store = JSON files under `HUB_DB_DIR` (default `~/.dsh-hub/coord`): one file per
  collection (`sessions`, `broadcasts`, `subscriptions`, `deliveries`,
  `deliveriesAcked`, `modes`, `leases`, `state`, `watcherQueue`, `projects`).
- **Gateway (discord-bridge, :3120)** is a *separate* DSH process. Its live
  sessions are mirrored 1:1 into the hub's `sessions` collection. This is where
  the swarm's worker agents actually run.
- **Delivery model (two-queue):** `store.deliveries` = live queue;
  `store.deliveriesAcked` = archive (newest-first, capped `ACKED_CAP`=500 via
  `DASH_HUB_ACKED_CAP`, TTL `ACKED_TTL_MS`=168 h via `DASH_HUB_ACKED_TTL_H`).
  `publishTopic(name, body)` = broadcast + one pending delivery per matching
  subscriber; topic `session-<uuid>` targets a single session.
- **`mode-system` / `resource-mgr`** are thin: primary path is an HTTP client to
  the hub (`fetch HUB_URL`, Bearer `HUB_TOKEN`, `AbortSignal.timeout(5000)`);
  a secondary `ctx.get('coordHub')` in-process shortcut is redundant and —
  because of fiber scope (see §3.4) — likely does not resolve across modules.
  The HTTP path is the proven one and remains primary.

### 2.2 Wake model (per Card 03)

The correct wake is **one injected turn** into a paused worker session, listing
`delivery id, type, summary, pointer` (never full payload). Guarantees:
*never double-wake*; *never wake a session whose resource lease is held*;
failure ⇒ keep pending with backoff ⇒ dead-letter + notify parent after 5 tries.
The resource-mgr already builds the right *turn text*; the defect is only *how
and where* it's injected.

### 2.3 Prompt-layer model (per Card 05)

Layers compile in order: **core (tiny) + mode slice + role slice**; the
**playbook is read on demand** via `read_playbook(section)` and is *never*
compiled up front. Compiled at spawn, cached by hash. ⇒ mode-system's 3-layer
builder is spec-correct.

---

## 3. DSH / cordis integration contract (verified against source)

Source of truth: `/mnt/f/…/dsh/node_modules/@deepseek-ai/cordis/src/*.ts`
(v4.1.0) and `@deepseek-ai/dsh-*` packages (v0.2.2-rc.1).

### 3.1 Plugin shape & lifecycle
- A plugin is `{ name, inject?, apply(ctx, config) }`. `inject: []` is correct —
  request nothing, resolve dynamically with `ctx.get()`.
- **`apply(ctx, config)`** — `config` is the *merged* profile config for this
  plugin. Because `cordis.patch.yml` declares **no config entries**, the bundle
  currently gets `{}` and relies entirely on env vars (`DSH_COORD_HUB_URL/
  PORT/TOKEN`, `DASH_HUB_DB_DIR`, `DSH_HARNESS_*`). (See Phase 5.)
- **`ctx.effect(fn, label)`** — *function first, label second*; disposers run in
  reverse, async-aware. The bundle uses this correctly in most places, but
  mode-system L209 calls `ctx.effect()` with a listener as the first arg (it
  works because the listener is a function — but the label is wrong/omitted).

### 3.2 `provide` / `get` (fiber-scoped)
- **`provide(name, value)`** — fiber-owned; returns a disposer; auto-unregisters
  on fiber unload; **throws if the name is already provided in the same scope**.
- **`get(name, strict=true)`** — resolves *only* services whose providing fiber
  is active; a miss returns `undefined` (strict) — it does **not** throw on a
  simple miss (the *proxy* get-trap can throw for bare `ctx.x` when the name is
  reserved-but-absent, which is why the bundle correctly uses `ctx.get()` for
  optional services like `commands`).
- **Cross-module caveat:** `provide` is scoped to the providing fiber. If
  coord-core, mode-system, and resource-mgr each run in *sibling* fibers, then
  `ctx.get('coordHub')` from mode-system will **not** see coord-core's
  provision (it's not on the requester's ancestor chain) unless the loader
  provides them all into one shared ancestor. This makes the in-process
  `coordHub` shortcut best-effort — the HTTP client is the reliable path.
  (Phase 1 keeps HTTP primary; I'll confirm the fiber layout in Phase 2.)

### 3.3 `commands` (the real slash-command API)
- Service: **`ctx.get('commands')`** (plural). No `ctx.get('command')` exists.
- Register: **`ctx.commands.register({ definitionId?, name, description,
  input?, attachments?, handler })`** — a *single object per top-level name*.
  `name` = lowercase `[a-z0-9_-]` only (no spaces ⇒ no subcommand in the name).
  `input = { hint: '[<objective>|clear|…]', attachments?: true }`.
- Dispatch: `handler(invocation)` where
  `invocation = { agent, rawInput, attachments? }`; **`rawInput` is the full
  text after the command name and the command OWNS its sub-grammar** (parse it
  internally). Return `{ kind: 'success'|'error', text }` (or throw → error text).
- `recordInput` defaults to true (the command line is logged). Duplicate names
  in a scope throw. Consumed downstream by `commands.list/find/execute`;
  execution routes to `agent.followup(message)` → `{messageId}`.
- **Fix pattern:** one `register` per top-level verb — `mode`, `resource`,
  `wake` — each handler parsing `rawInput` into the former subcommands.

### 3.4 `agents` (the real session/turn API)
- `ctx.agents` = AgentRegistry. **`agents.resume(options): Promise<AgentHandle>`**
  where `options = { resumeSessionId, parentAgent?, agentOptions?, signal?,
  setup? }` and `AgentHandle = { agent, dispose() }`.
- Turn injection (README L58/61): **`handle.agent.followup(message)`** queues an
  ordinary next-turn prompt *and* wakes the driver. Also `steer()`, `inject()`
  (no wake), `cancel(cause)`, `whenIdle()`; durable `agent.inbox` =
  `nextTurn`/`nextStep` + `append/prepend/replace/remove/clear/splice`.
- **Crucial for this bundle:** `ctx.agents` is the *host profile's* registry.
  The swarm's workers live in the *gateway* process ⇒ the wake must go
  **hub → gateway** (the harness-bridge exposes `/harness/sessions/:apiId/
  prompt`), *not* via `ctx.agents`.

### 3.5 Events
- `ctx.on(name, handler)` is a fiber-effect wrapper (auto-disposes with the
  fiber ⇒ **no leak**). Agent events exist (`agent/pre-step|turn-stopping|
  status|created|disposed|inbox/*`), but there is **no `session/start|end|
  update|new`** event anywhere ⇒ the bundle's `session/*` listeners are dead.

### 3.6 Config live-reload (risk)
- No `Config` schema ⇒ config passes through; a config change fires
  `internal/update` → veto = publish in place, else **`fiber.restart()`** (tears
  down all effects + re-runs `apply`). On re-`apply`, coord-core re-listens on
  `4100` ⇒ **EADDRINUSE risk** unless the old server is closed in the effect
  disposer. I must ensure the hub's `http.Server` close is registered as an
  effect disposer (Phase 1/2 verification).

---

## 4. Vet findings (all confirmed against source)

| # | Sev | Finding | Evidence | Fix |
|---|-----|---------|----------|-----|
| A1 | **H** | Command service name wrong (`ctx.get('command')`) + Commander-style chain ⇒ **no slash commands register** | mode-system:27, resource-mgr:22; real API in dsh-commands README + `dsh-command-goal` L174–187 | Phase 1: `ctx.get('commands')` + `register({name, input, handler})`; parse `rawInput` |
| A2 | **H** | Wake targets wrong process + wrong signature (`agents.resume(sessionId, turn)`) | resource-mgr:85–114, 116–147; gateway topology BOOTING.md; real API §3.4 | Phase 2: route wake via hub→gateway; consolidate engine |
| A3 | **M** | Dead `session/*` event listeners (events don't exist) | mode-system:209; resource-mgr:292–309; §3.5 | Phase 3: remove; rely on hub poll-engine + on-demand triggers |
| A4 | **M** | Auth bypass (absent header ⇒ 401 only, not enforced) + unguarded `/health`,`/ui*` | coord-core:259–261; REQUIREMENTS §4 | Phase 4: require token; auth `/ui*`; minimize `/health` |
| A5 | **M** | UI client hardcodes `Bearer dev-token` (401 if token≠default) | coord-core dashboard L211 | Phase 4: pass token via config/query |
| A6 | **M** | Dual delivery writers (hub engine + resource-mgr watcher), no lock | resource-mgr:179–220; harness-bridge delivery loop | Phase 2: single writer = hub engine |
| A7 | **L** | resource-mgr dead code: `claimDelivery` uses dead `resourceLeases`; watcher L190 dead check; `deadLetter` not exposed; `register` no-op stub | resource-mgr:149–166, 168–174, 190 | Phase 2: align with hub engine / remove |
| A8 | **L** | mode-system "Layer 4" comment misleading (playbook is on-demand, not compiled) — **code is correct** | mode-system:83–114; Card 05-1 | Phase 3: fix comment only |
| A9 | **L** | Store = JSON files, `saveAll()` full-rewrite per mutation, no lock, no watcher | coord-core:31,49–72; REQUIREMENTS §4 | Phase 5: atomic write (+lock); note SQLite deviation |
| A10 | **L** | `cordis.patch.yml` declares no config ⇒ `cfg={}` (modesDir→`cwd/modes`) | cordis.patch.yml; §3.1 | Phase 5: declare `hub_port/token/modes_dir` |
| A11 | **L** | UI dead links: `/ui/broadcasts`,`/ui/leases`,`/ui/subscriptions` render "Page not found" | REQUIREMENTS §4 (renderUI handles only /ui,/ui/modes,/ui/sessions) | Phase 4: implement views or drop links |
| A12 | **L** | `ctx.get('logger')` unverified (no-op fallback hides missing logs) | coord-core:28, mode-system:23, resource-mgr:19 | Phase 5: prefer `ctx.logger` (guaranteed own prop) |

---

## 5. Assumptions (please correct any I got wrong)

1. **Worker agents live in the gateway** (profile `discord-bridge`, :3120), not
   in the host web profile. ⇒ wake routes hub→gateway, not via `ctx.agents`.
   *(If you intended the swarm to run workers in the host profile, Phase 2
   changes: `ctx.agents.resume({resumeSessionId}).agent.followup(…)`.)*
2. **Slash commands must work in the main web GUI** (the `web` profile composes
   `commands`). Phase 1 is built on this.
3. **HTTP-to-hub is the primary inter-module path**; the in-process
   `ctx.get('coordHub')` shortcut stays best-effort (fiber scope likely blocks
   cross-sibling resolution).
4. **The live store stays JSON files** for now (spec mentions SQLite/WAL; that's
   a larger change, deferred to Phase 5+ and only if you want it).
5. **Keep the default env-driven config** (`DSH_COORD_HUB_*`, `DSH_HARNESS_*`)
   working; adding `cordis.patch.yml` config is additive, not breaking.
6. **`dev-token` default is acceptable for local use**, but the *bypass* (A4)
   must go so a non-default token is actually enforced.
7. The main web GUI (PID 1380 :3080) and this session must never be restarted;
   all bundle edits go through live-reload.

---

## 6. Phased implementation plan

> Order chosen so the **live bundle never breaks** and the highest-visible
> value ships first. Each phase ends with a live `curl /health` check.

### Phase 1 — Command layer (SHIPS FIRST; highest value, lowest risk)
**Goal:** make `/mode …`, `/resource …`, `/wake …` actually exist and work.
- Rewrite command registration in **mode-system** (`/mode list|show|create|…`)
  and **resource-mgr** (`/resource checkout|checkin|list|register`, `/wake
  <session>`) to `ctx.get('commands')` + `commands.register({name, description,
  input:{hint}, handler:({rawInput, agent}) => parse → {kind, text}})`.
- Guard `if (!commands) { logger.warn; return }` so a missing service degrades
  gracefully instead of crashing `apply`.
- Handlers call the (already-working) hub REST client for their side effects.
- **Verify:** in the live GUI, `/mode list` and `/resource list` return hub data.

### Phase 2 — Wake path + single writer (architectural)
**Goal:** correct the wake and remove the dual-writer race.
- Add hub endpoint **`POST /sessions/:id/wake`** (coord-core) that resolves the
  gateway `apiId` and injects the turn via the harness-bridge/gateway prompt
  path; returns success/failure.
- Rework resource-mgr `wakeSession`/`batchedWake` to call that endpoint (drop
  `ctx.agents.resume`).
- **Consolidate:** make the **hub delivery engine the single writer** for
  immediate-wake (it already owns retry/backoff/dead-letter). Demote the
  resource-mgr watcher to *on-demand triggers* (`/wake`) + lease guards; remove
  its parallel delivery loop (A6, A7).
- Add guards: per-delivery `waking` state (idempotent, no double-wake) +
  lease-held check (Card 03-4).
- Confirm `fiber.restart()` re-`apply` closes the old hub server (A16/EADDRINUSE).

### Phase 3 — Prompt-layer + event cleanup (small)
- Fix mode-system "Layer 4" comment (A8); confirm `read_playbook(section)`
  exists (Card 05-1) — add if missing.
- Remove dead `session/*` listeners (A3); rely on hub poll-engine + on-demand.
- Fix mode-system `ctx.effect()` label/usage (§3.1).

### Phase 4 — Auth + UI hardening
- Require the token (remove bypass); auth `/ui*`; reduce `/health` to
  `{status, ok}` (A4). Pass token to the dashboard (A5). Fix or drop UI dead
  links (A11). Bot↔hub token consistency.

### Phase 5 — Store + config + hygiene
- Atomic store writes (temp+rename) and/or a write lock (A9).
- Declare `hub_port`/`hub_token`/`modes_dir` in `cordis.patch.yml` (A10).
- Prefer `ctx.logger` over `ctx.get('logger')` (A12).
- *(Optional, if you want it: migrate JSON store → SQLite/WAL per spec.)*

---

## 7. Decisions I'm making by default (steer me if wrong)

- **Phase 2 keeps the wake hub→gateway** (Assumption 1). If the swarm's workers
  should instead be host-profile agents, say so and I'll flip to
  `ctx.agents.resume(…).agent.followup(…)`.
- **Single delivery writer = the hub engine.** The resource-mgr watcher becomes
  a thin on-demand trigger + guard.
- **JSON store stays** (no SQLite) unless you ask.
- **Config stays env-first**; `cordis.patch.yml` config is added *additively*.
- I will **not** restart the main web or this session; all edits via live-reload.

## 8. What I've verified live so far

- Hub `4100` online: `{status:ok, port:4100, sessions:0, modes:0, harness:
  {status:online, "41 sessions", profile:discord-bridge, port:3120, pid:…}}`.
- Gateway `3120` up (PID child of 1380, detached, auth-gated root).
- Live store at `~/.dsh-hub/coord/` (real `deliveriesAcked.json` ~291 KB;
  `broadcasts`/`subscriptions` populated).
- All three bundle modules load and `provide` successfully (earlier throwaway-
  profile validation + live reload).

## 9. Open questions for you

1. **Where should swarm workers run** — the `discord-bridge` gateway (my
   assumption) or the host `web` profile? *(drives Phase 2)*
2. Should the **gateway autostart by default** when the plugin activates, or be
   opt-in?
3. Is the **Discord channel-ui** in scope for this pass, or hub-only?
4. Do you want the **SQLite/WAL** store (spec-faithful) or is JSON fine?
5. Any **wake-policy priorities** — should `batched`/`on-resource-free`/
   `scheduled` be wired now, or just `immediate` first?
