# DSH Agent Coordination — Revised Plugin Implementation Plan

> Authority order: **DETAILED_SPEC.md (Nov 4)** > task cards 00-09 > PLUGIN_SPEC.md > DESIGN.md > PLUGIN-REGISTRY.md
>
> DETAILED_SPEC.md is the supersedence document. If this file and a task card disagree, DETAILED_SPEC wins.
>
> DETAILED_SPEC.md is referenced by the user at `/mnt/f/ai/dsh-agent-swarm/DETAILED_SPEC.md` (~50K lines). Section numbers cited below (§6, §12.1, §14, §17, §17.3) are from that document. **Builders should verify section contents against the actual file before coding.**
>
> Date: 2025-01-XX

---

## Revised Plugin Count: **9 Plugins** (one per card)

The spec P4 says: "One job per plugin, one file per durable thing." The README merge order resolves dependencies. Each plugin is a thin client to the hub.

| # | Plugin prefix | Card | Platform | Depends On | Phase |
|---|---------------|------|----------|------------|-------|
| 1 | `coord-hub` | 00 | Host | — | 1 |
| 2 | `session-store` | 01 | Host | coord-hub | 1 |
| 3 | `broadcast` | 02 | Host+Client | coord-hub, session-store | 1 |
| 4 | `run-modes` | 04 | Host+Client | coord-hub, broadcast, prompt-layers | 2 |
| 5 | `prompt-layers` | 05 | Host | coord-hub, run-modes | 2 |
| 6 | `skill-markdowns` | 07 | Host | coord-hub | 2 |
| 7 | `leases-integration` | 06 | Host | coord-hub, prompt-layers (model-route config) | 3 |
| 8 | `wake` | 03 | Host | coord-hub, broadcast, leases-integration | 3 |
| 9 | `channel-ui` | 09 | Host+Client | coord-hub, broadcast, wake | 4 |

**Plugin 08 (integrator-judge)** is a process role, not a plugin — it validates the work of plugins 1–9.

The hub itself is a **standalone HTTP+SQLite service** (§4), not a Cordis plugin. Plugin `coord-hub` (card 00) manages its lifecycle (start/stop), registers its HTTP routes via the `webServer` service, and provides the mode UI served from static files. But the hub can run independently of any Cordis plugin — multiple dsh processes (web, TUI, WSL, Windows) all connect to the same hub.

---

## Dependency Graph (follows README merge order)

```
Phase 1:
  coord-hub (00)
      ├── session-store (01)
      └── broadcast (02)
          └── wake (03) [also depends on leases]

Phase 2:
  run-modes (04)  ──┐
  prompt-layers (05)├── run-modes needs prompt-layers
  skill-markdowns (07)
      └── run-modes also needs skill-markdowns (for tools checklist)

Phase 3:
  leases-integration (06)  [needs prompt-layers for model-route config]
      └── wake needs leases

Phase 4:
  channel-ui (09)  [needs broadcast + wake]
```

**No circle:** `run-modes` needs `leases-integration` only for the mode UI's model-route picker. `leases-integration` needs `prompt-layers` only for model-route validation. The merge order resolves this: leases is built after modes (phase 3), and the mode UI's model picker reads leases config via the hub API (which leases populates).

---

## Plugin 1: `coord-hub` (Card 00)

### What it does
- Manages the **coordination-hub light server** (standalone HTTP+SQLite service)
- Registers hub API routes via the `webServer` service
- Serves the mode UI static files
- Runs the watcher (2-5s polling)

### Platform: Host

### Cordis lifecycle
- `apply()`: starts hub server on configurable port (default 4100 per §), runs migrations, starts watcher loop
- `stop()`: stops watcher loop, keeps hub server running (other dsh processes may still use it)
- `inject: ['webServer', 'fs', 'timer', 'subprocess']` — webServer for HTTP routes, fs for SQLite/file ops, timer for watcher polling

### Hub server details
- **SQLite WAL mode**, single writer. Tables: `sessions`, `state`, `modes`, `broadcasts`, `subscriptions`, `deliveries`, `leases`.
- **API routes** registered via `webServer.register()`:
  - `GET /api/sessions`, `GET /api/sessions/:id`, `GET /api/sessions/:id/subtree`
  - `POST /api/sessions` (create with parent_id + project_id + mode_id)
  - `GET/PUT /api/sessions/:id/state` (key/value, versioned)
  - `POST /api/broadcasts`, `GET /api/sessions/:id/inbox`
  - `POST /api/deliveries/:id/ack`, `POST /api/subscriptions`
  - `GET /api/modes`, `POST /api/modes`, `GET /api/modes/:id`
  - `POST /api/leases/checkout`, `POST /api/leases/checkin`, `GET /api/leases`
  - `GET /health`
  - `GET /modes/:name` (serve mode markdown files)
- **Static file serving** for mode UI (served by hub, not dsh)

### Hub auth (§12.1, §17)
- Reuse Dsh's **startup token**. Exchange once for a session cookie.
- **Never** send `?token=` on every API request.
- Token source: (1) env `DSH_COORD_HUB_TOKEN`, (2) a 0600 `<hub-data>/hub-token` file.
- **Never** hardcoded, committed, logged, or put in URLs/Markdown.

### Watcher (part of hub, no LLM)
- Poll deliveries every 2-5s.
- Claim a wakeable delivery atomically (pending → waking).
- Check session not already running and resource leases free.
- Resume that dsh session with a summary turn.
- On failure: backoff, keep row pending, dead-letter after 5 attempts.

### Hub config (§12.1)
- Port: configurable (default 4100)
- DB path: configurable (default `<hub-data>/hub.db`)
- Token: from `DSH_COORD_HUB_TOKEN` env var or `<hub-data>/hub-token` file
- Allowlist: model routes that dsh will permit for subagent use

### Acceptance criteria
- Server starts, responds to `GET /health` with 200.
- Two separate dsh host processes (web + TUI) both see the same sessions, broadcasts, and leases.
- Watcher never double-wakes a session, never wakes a session whose resource lease is held.
- All endpoints return JSON errors, never crash on bad requests.
- **Hub down ≠ dead**: a session still runs if the hub is down (G1).

---

## Plugin 2: `session-store` (Card 01)

### What it does
- Mirrors dsh session history into the hub (projection, not replacement).
- Writes/updates `SESSION.md` cards at spawn, status change, and completion.

### Platform: Host

### Cordis lifecycle
- `apply()`: subscribes to `session/event` (scoped), upserts hub rows on create/flush/dispose
- `stop()`: unsubscribes from session events
- `inject: ['fs', 'timer']` — fs for SESSION.md writes, timer for backfill on restart

### Key details
- Listens to the `session/event` feed (the same seam dsh's own persistence uses).
- On session create/flush/dispose: upserts hub row via `POST /api/sessions` and `PUT /api/sessions/:id/state`.
- On fork: creates child row with parent link, never copies parent transcript.
- On dsh restart: backfills missing sessions from JSONL (not duplicated).
- Writes `SESSION.md` at spawn, on status change, and on completion (frozen contract).
  - Location: `projects/<project>/sessions/<path>/SESSION.md`
  - Frontmatter: id, parent_id, project_id, mode, model route, status, updated_at
  - Body: Purpose, Task/inputs, State, Next step, Artifacts, Children, Decisions
- **No transcript text** stored in hub DB — only headers, summaries, pointers.

### API consumed
- Hub: `POST /api/sessions`, `PUT /api/sessions/:id/state`, `GET /api/sessions/:id/subtree`

### Acceptance criteria
- A session created in TUI appears in the hub within seconds, with correct parent link.
- Forking creates a child row, parent row unchanged.
- Killing/restarting dsh does not lose hub rows; on restart, backfills from JSONL, not duplicated.
- No transcript text in hub DB.

---

## Plugin 3: `broadcast` (Card 02)

### What it does
- Publish/subscribe/inbox/ack between sessions in one project.
- Agent tools: `coord.publish`, `coord.inbox`, `coord.subscribe`, `coord.unsubscribe`, `coord.ack`.

### Platform: Host + Client

### Host responsibilities
- Register model Tools callable in model steps:
  - `coord.publish(broadcast, summary, payload_ref)`
  - `coord.inbox()` — unread deliveries, summaries only
  - `coord.subscribe(broadcast, wake_policy)`
  - `coord.unsubscribe(broadcast)`
  - `coord.ack(delivery_id)`
- Hub API calls for publish, subscribe, inbox, ack.

### Client responsibilities
- Display inbox in UI (read deliveries from hub via Host RPC).
- Show broadcast notifications.

### Rules (frozen)
- Flat names, scoped by `project_id`. No hierarchical wildcards in v1.
- One broadcast row → one delivery row per subscriber (fan-out).
- Ack/replay per-subscriber.
- Late subscriber can replay: last N broadcasts or since a checkpoint.

### API consumed
- Hub: `POST /api/broadcasts`, `POST /api/subscriptions`, `GET /api/sessions/:id/inbox`, `POST /api/deliveries/:id/ack`

### Acceptance criteria
- One publish to 3 subscribers creates 3 delivery rows; acking one leaves others pending.
- Session in project A never receives project B broadcasts.
- Inbox returns summaries + pointers only.
- Replay works for a paused session.

---

## Plugin 4: `run-modes` (Card 04)

### What it does
- Mode registry + creation UI. One job per mode file.

### Platform: Host + Client

### Host responsibilities
- Mode CRUD: name (kebab-case), base_mode, description, model_route, tools_json, autonomy, context_budget, prompt_layers_json, version.
- Storage sync: Markdown file (`modes/<name>.md`) ↔ hub DB row. File change → hub re-index.
- CLI commands: `/mode list`, `/mode create`, `/mode clone <name>`, `/mode set <name>` (forks session), `/mode diff <a> <b>`, `/mode rollback <version>`.
- Mode change = fork, never mutate running prompt. Prompt versions kept for rollback.

### Client responsibilities
- Mode UI: list, create/edit form, prompt-layer tabs with live token estimate, "Spawn test session" button, save with diff view.
- Registration in queried Slots (likely `shell.overlay` for modals).

### API consumed
- Hub: `GET /api/modes`, `POST /api/modes`, `GET /api/modes/:id`, `POST /api/modes/:id/test-session`
- Hub leases (for model-route picker)
- Skill-markdowns index (for tools checklist)

### Acceptance criteria
- New mode creatable from UI, cloneable from standard, usable by real session, no dsh restart.
- Model picker only offers configured/allowlisted routes.
- Tools checklist matches skill-markdowns index exactly.
- Save shows diff vs previous version; rollback forks to old version.
- Two sessions can run different modes simultaneously.

---

## Plugin 5: `prompt-layers` (Card 05)

### What it does
- Compose system prompt, keep it small. Most retrievable, not resident.

### Platform: Host

### Responsibilities
- Layer order: Core (tiny, always sent) → Mode slice → Role slice (optional) → Project playbook (read on demand via `read_playbook(section)`).
- Compile at spawn, cache by hash.
- Subagent gets core + its slice + task card, never parent's full prompt.
- Mode/prompt change = fork (new session version, same lineage, old archived).
- Playbook tweaks take effect on next step with no fork (never in system prompt).

### Dependencies
- Hub API for mode data
- Run-modes for mode file format

### Acceptance criteria
- Spawned subagent's compiled prompt is measurably smaller than parent's.
- Mode change forks session, preserves state/lineage, old archived not mutated.
- Playbook edit visible on next step without restart/fork.
- Compiled prompts cached by hash; identical layers don't recompile.

---

## Plugin 6: `skill-markdowns` (Card 07)

### What it does
- Registry + indexer for skill Markdowns. Reuses dsh's existing skill discovery.

### Platform: Host

### Responsibilities
- Scan `.dsh/skills/<name>/SKILL.md` and `~/.dsh/skills/<name>/SKILL.md`.
- Index: name, description, tools, side_effects, gpu, cost.
- Write index to hub for UI consumption (tools checklist in mode UI).
- New/edited Markdown picked up without dsh restart (dsh re-digests skill catalog before each step).
- One file per skill/tool, frontmatter `name` + `description` required, kebab-case.

### Dependencies
- Hub API for index storage
- Run-modes for tools checklist consumption

### Acceptance criteria
- Skill Markdowns discoverable, indexed, available to mode UI.
- New skill files picked up without restart.
- Index matches actual skills on disk.

---

## Plugin 7: `leases-integration` (Card 06)

### What it does
- Integrates Chris's existing `subagent-pool` plugin into the hub. Does NOT rebuild it.

### Platform: Host

### Responsibilities
- **Adapter**: read existing plugin's member/slot config, expose to hub.
- **Generalise**: from model routes to scarce resources (B65 VRAM, 3080 slot, ComfyUI render slot). Same checkout/checkin, expiry, reaper, nested-deadlock guard.
- **Hub sync**: move lease state from per-process memory to hub DB. Until complete, in-process state is source of truth; hub imports member/slot config, doesn't duplicate.
- **Degradation**: existing subagent behavior unchanged when hub is down.

### Dependencies
- Existing `subagent-pool` plugin (from PLUGIN-REGISTRY.md, `/mnt/f/ai/plugins/subagent-pool/`)
- Hub API for leases endpoints
- Prompt-layers for model-route validation (phase 3 merge order)

### Open questions for Chris (do not guess)
- Current config location/format and slot counts.
- Behaviour when slots are full: queue/bypass/fail?
- Is lease state still per-process?

### Acceptance criteria
- Mode UI model picker matches existing plugin's config exactly.
- Lease held in TUI visible to web-process client.
- Wake never resumes session whose resource lease is held.
- Existing subagent behavior unchanged when hub is down.

---

## Plugin 8: `wake` (Card 03)

### What it does
- Dsh-side half of waking a session. Real watcher lives in the hub.

### Platform: Host

### Responsibilities
- Wake policies per subscription: immediate, batched (N messages or M minutes), on-resource-free, scheduled (deliver_at), poll-only.
- Resume contract: given session id + delivery summaries, resume session with injected summary turn.
- Guards: never wake already-running session twice; never wake session whose resource lease is held.
- Batch multiple pending deliveries into one wake turn.
- Failure handling: failed wake keeps delivery pending with backoff; after 5 attempts dead-letters, notifies parent.

### Dependencies
- Hub: deliveries, sessions, leases
- Broadcast: consumes deliveries
- Leases-integration: checks leases before resuming

### Acceptance criteria
- Paused session with new immediate delivery resumed within one watcher poll cycle.
- Four pending deliveries batch into one wake, not four.
- Wake never duplicated when web + TUI both running.
- B65 session not woken while render lease held.

---

## Plugin 9: `channel-ui` (Card 09)

### What it does
- Discord-like UI: self-hosted PWA (default) + optional Discord bridge.

### Platform: Host + Client

### Host responsibilities
- Serve PWA static files from hub's static directory.
- Discord bridge bot (optional, per project): hub broadcast → Discord message, Discord reply → hub delivery → wake session.
- Bridge rules: hub DB remains truth, rate-limit/outage never lose delivery, tree access via Discord channel overwrites, never bridge private/local-only projects (bridge-safe flag required).

### Client responsibilities
- PWA: mobile-first, installable, dark mode, bottom nav (Projects, Inbox, Modes, Status).
- Mapping: Server=Project, Channel=Session, Thread=Sub-session, DM=escalation.
- Screens: Projects list, session tree/channels, channel chat, Inbox, Modes, Leases/Status.

### Dependencies
- Hub API (all endpoints)
- Broadcast (for delivery display)
- Wake (for wake-now action)

### Acceptance criteria
- Phone user can list projects, open session, send message that wakes paused session, ack broadcast.
- Parent channel view shows children, sibling private channels hidden, shared channels visible.
- Bridge: broadcast appears in Discord, reply wakes right session, outage doesn't lose deliveries.
- No private project bridged without bridge-safe flag + confirm step.

---

## Integration & Testing (Card 08, §17)

### PWtest rules (§17.3)
- **Test only in `PWtest` profile** (not `pwtest`, not `pwtest2`).
- From scratch: own port (not 3080), own workspace, own hub DB, own hub port 4101.
- **Never stop main Dsh on port 3080** during testing/installation.
- **Assert PID unchanged** at test end.
- Install via GitHub route: `dsh plugin --profile PWtest add "github:<org>/dsh-coordination#<commit>"`
- With `prepare` + `allowBuilds` if needed.
- Hub token from env `DSH_COORD_HUB_TOKEN` only (never hardcoded/committed).

### Integration order (from README)
1. Hub + session-store + broadcast (coord-core phase)
2. Run-modes + prompt-layers + skill-markdowns (mode-system phase)
3. Wake + leases integration (resource-mgr phase)
4. Channel-UI (channel-ui phase)
5. Integrator validates each phase before merging to next

### Integrator-judge role
- Merge in the order above.
- For each plugin: validate acceptance criteria, works, broke nothing.
- PASS or FAIL with findings. Max 3 FAIL rounds, then escalate.
- End-to-end test: coordinator spawns judge, judge publishes broadcast, coordinator wakes on it, mode created in UI, session forked on mode change. All through hub, across two dsh host processes.
- Keep builder SESSION.md files readable.
- No builder's code edited by judge to make it pass.

---

## DESIGN.md Verdict

| Aspect | DESIGN.md says | §17 says | Verdict |
|--------|---------------|----------|---------|
| Plugin install | `dsh plugin install <url>` | `dsh plugin --profile PWtest add "github:..."` | §17 wins |
| Test profiles | pwtest, pwtest2, pwtest3, pwtest-dev | PWtest only (one profile) | §17 wins |
| Ports | 3083, 3090, 3095, 3098 | Own port (not 3080), hub port 4101 | §17 wins |
| Auto-approve | `trusted: true`, approvalPolicy: "never" | Hub token from env, session cookie auth | §17 wins |
| Auto-install to prod | CI passes → auto-approve to web 3080 | Test in PWtest, install to main separately | §17 wins |
| Manifest format | New JSON manifest engine | Existing cordis.patch.yml + cordis_define | Keep idea, use §17 route |
| Playwright hooks | `window.__DSH_BOOT__.engine?.listTools()` | Verify against current runtime | Don't assume invented APIs |

**Keep only the ideas**: test in isolated profiles, never touch 3080, Playwright against a test port. Re-implement using §17's PWtest route with verified Dsh CLI.

---

## PLUGIN-REGISTRY.md Verdict

| Plugin | Status in registry | Confidence | Notes |
|--------|-------------------|------------|-------|
| subagent-pool | ✅ Working | Medium | Regression tests look good, but Jan 2025. Re-run in PWtest on current Dsh. |
| subagent-pool-boot | ✅ Working | Medium | Restores subagent-pool on restart. Same as above. |
| chrome-eye-bridge | ✅ (but [FAIL] on tools) | Low | Internally inconsistent. Re-verify. |
| chrome-eye-tools | ⚠️ Partial | Low | Most tests unchecked. |
| configurable-subagent-pool | 🔧 Dev | Low | Core works, tests need writing. |
| agent-orchestrator | 🔧 Dev | Low | Core written, needs testing. |

**Most useful entry**: subagent-pool + subagent-pool-boot as the existing lease system to wrap (card 06). Everything else is stale inventory.

**Action**: Re-run subagent-pool and chrome-eye regression tests in PWtest on current Dsh before any builder relies on them. Update registry with date/Dsh version/PWtest port.

---

## Missing Functionality — Frozen vs Proposed

### Already defined in DETAILED_SPEC (not missing, just not in my first draft)
- Hub config: port 4100, token env `DSH_COORD_HUB_TOKEN`, DB path
- Session depth cap: 6
- Watcher failure: retry max 5, dead-letter
- Broadcast replay: last N broadcasts (N defined in DETAILED_SPEC)
- Mode startup token: reuse Dsh's startup token, exchange once for session cookie
- PWA access: Tailscale recommended, Cloudflare Tunnel acceptable, no bare port-forward

### Proposals (need integrator approval)
- **Default modes**: standard, creator, coordinator, executor, judge, researcher — ship as Markdown files, not frozen in hub code
- **Discord rate limits**: need verification against Discord API (30 msg/channel/min inbound, 1/sec outbound debounce)
- **Skill discovery merge**: session-local overrides global — plausible, not frozen
- **Prompt token budget**: "~4 characters per token" heuristic — fine as estimate, not frozen unit
- **SESSION.md writer**: frozen contract says every session writes its own card. session-store can assist, but doesn't own the write.

---

## Risk Areas

1. **Hub server performance**: SQLite WAL mode is fine for single-writer, but multiple dsh processes connect simultaneously. Connection pooling may be needed.
2. **Session event volume**: `session/event` can be high-volume. session-store should batch writes to hub.
3. **Existing subagent-pool integration**: adapter pattern critical. Don't modify subagent-pool directly. Re-verify its current state in PWtest.
4. **Mode UI complexity**: mode UI is the most visually complex component. Consider simpler v1 (list + create + set) and add diff/rollback/token estimate in v2.
5. **DESIGN.md vs §17 divergence**: the manifest engine proposal (`dsh plugin install`, `dsh plugin dev`, auto-approve) is not the §17 route. Builders must use `dsh plugin --profile PWtest add "github:..."`.
