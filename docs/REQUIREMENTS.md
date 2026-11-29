# Requirements: dsh-agent-swarm (coordination hub + swarm plugins)

Source of truth: `DETAILED_SPEC.md` (frozen; wins on any conflict) +
task cards `plugins/00`–`10`. This doc restates the requirements as
requirement → demo step → expected observable → evidence artifact, so
each one is demonstrable. Where the code, the cards, or the spec
disagree, the disagreement is written in §4 — not silently resolved.

Ports/env vars are from `PORTS.md` (only authority on ports).
Testing rules are from `PLUGIN_DEV_TEST_SPEC.md` (§4 install-twice,
§5 vision verification, §11 dev lifecycle, §14.1 evidence bundle
via DETAILED_SPEC).

## Global requirements (all plugins)

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| G1 | Plugin installs by full commit SHA only, never branch/tag/`latest` | `test-plugin-add-twice.sh "github:<org>/<repo>#<sha>"` | Both fresh-container installs exit 0; bundle in `list` and selected in `--dump-config` both runs | §14.1 bundle for both runs (SHA, port, list + dump-config, start log, curl root + `/health`, 3080 PID before/after) |
| G2 | Dsh starts on the dev profile with the plugin installed, no loader/import error | Start dev Dsh on its port, read the start log | No plugin-tree error, no missing-export error; start log clean | Start log tail in bundle |
| G3 | Main Dsh untouched | Record 3080 PID before/after every run | Same PID listening on 3080 before and after; main profile/sessions/volume unchanged | PID lines in `EVIDENCE.md` |
| G4 | Every visual claim verified by looking at a screenshot | Vision verdict per screenshot in `EVIDENCE.md` | Each verdict names what the screenshot shows vs what the feature should show, match/mismatch | Screenshots + verdict lines; a screenshot nobody looked at is not evidence |
| G5 | Blank window is a FAIL | Blank-screen differential (§14.1) before any cause is claimed | Steps 1–5 outputs attached; cause stated only as "wrong port" (step 1 failed) / "bundle failed to load" (steps 2–3 failed) / "app rendered an empty state" (steps 1–3 pass, DOM empty) | Differential outputs in bundle |
| G6 | Dev profile left up for Chris | §11 dev lifecycle: fresh `dev-<plugin>-<yyyymmdd>-<n>` profile, install, demonstrate, report profile + port + URL + SHA + evidence dir | Dev Dsh reachable at the reported URL with the plugin installed; container/profile NOT torn down | The report itself; port recorded in `PORTS.json` |

## Ports, env vars, config

| Item | Value / source | Rule |
|---|---|---|
| Main dsh web | 3080, fixed | NEVER bound by a test, never stopped by an agent. Assert PID unchanged. |
| Dev / PWtest dsh web | 3081–3099, one per session, assigned by launcher | Never 3080. Two live sessions never share a port. Recorded in `PORTS.json` before starting anything. |
| Hub (main) | 4100, `hub_port` config default 4100 | — |
| Hub (test/dev) | 4101, `HUB_PORT=4101`, own DB file `hub-test.db` | Never the main hub DB or port. |
| Hub token | `DSH_COORD_HUB_TOKEN` env first, else 0600 `<hub-data>/hub-token` file | Never a default, never hardcoded, never in git, never in a URL on every request, never logged, never in a mode/skill/session Markdown file. |
| Hub autostart | `DSH_HUB_AUTOSTART` (default 1; 0 disables autostart only) | Hub starts automatically when Dsh starts and its plugin activates; stops when Dsh stops. A failed start is logged and surfaced, never silently skipped. (DETAILED_SPEC §13.) |
| Main Chrome CDP | 9222, `--remote-debugging-port=9222` | Loopback only. `connectOverCDP` only, never `chromium.launch()` for main Chrome. |
| B65 llama-server / Bonsai | 8001 / 8080 (host) | From inside a container: `host.containers.internal:8001` / `:8080`. "3080" here is the GPU — do not confuse with dsh web port 3080. |
| GitHub install token (private repos only) | `GH_TOKEN` / `GITHUB_TOKEN`, set only for the install command | NOT a hub config value, never stored in any plugin config, never in a profile/mode/session card. Public repos need no token. |

## Per-card requirements

### Card 00 — coordination hub (light server)

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| 00-1 | One server: SQLite (WAL, single writer), HTTP API, watcher, mode-UI host. `hub start` foreground, prints health URL, no secrets in logs | Start hub on recorded hub port; `curl -s http://127.0.0.1:<hub_port>/health` | `{ok:true, version, db_ok, watcher_ok}` without auth; nothing else without auth | curl output + start log |
| 00-2 | Frozen API: sessions, state, broadcasts, subscriptions, deliveries, modes, leases, health (see card 00) | `POST /projects`, `POST /sessions`, `POST /broadcasts`, `GET /sessions/:id/inbox` from a second client | Created session/broadcast round-trips with ids; delivery rows = subscriber count | curl outputs |
| 00-3 | Two dsh host processes (web + TUI) see the same sessions, broadcasts, leases through the API | Two clients, same hub, create + read | Same rows visible from both | curl outputs from both clients |
| 00-4 | Watcher never double-wakes; never wakes a session whose resource lease is held | Two hosts running, one wakeable delivery; lease held, then released | Exactly one wake turn; no wake while lease held; wake after release | Watcher log excerpt |
| 00-5 | All endpoints return JSON errors, never crash on a bad request | Send a malformed request to each endpoint | JSON error response; server still up (`/health` ok after) | curl outputs |
| 00-6 | README a human can follow to run it on Windows/WSL | Follow the README from scratch | Hub runs by following only the README | README + run log |

### Card 01 — session-store

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| 01-1 | Mirror dsh session history into the hub (projection, not replacement); subscribe to `session/event` feed | Create a session in PWtest TUI; within 5 s `GET /sessions?project_id=…` | Row appears with correct `parent_id`, within seconds | curl output before/after |
| 01-2 | Fork creates a child row, parent row unchanged, transcript never copied | Fork the session; `GET` parent + child rows | Child row exists with parent link; parent row unchanged | curl outputs |
| 01-3 | Restart backfills from JSONL without duplicates, no rows lost | Kill/restart Dsh; `GET /sessions` | All prior rows present, no duplicates | curl outputs before/after restart |
| 01-4 | No transcript text in the hub DB — headers, summaries, pointers only | Inspect hub DB rows | No transcript text in any row | DB dump excerpt |

### Card 02 — broadcast

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| 02-1 | Fan-out: one broadcast row → one delivery row per subscriber; ack is per-subscriber | Publish one broadcast to 3 subscribed sessions; `GET` each inbox; ack one | 3 delivery rows; after ack, 1 acked + 2 pending | Inbox JSON for all three sessions |
| 02-2 | Project scoping: a session never sees another project's broadcasts | `GET` inbox of a project-A session after a project-B broadcast | Empty inbox for the wrong project | Inbox JSON |
| 02-3 | Inbox returns summaries + pointers only, never full artifacts | `GET` an inbox with a large payload broadcast | Summary + pointer only, no artifact body | Inbox JSON |
| 02-4 | Replay works for a session paused when a broadcast was published | Pause a session, publish, resume, replay | Late subscriber receives the broadcast (last N / since checkpoint) | Inbox JSON after replay |

### Card 03 — wake

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| 03-1 | Wake policies per subscription: immediate / batched / on-resource-free / scheduled / poll-only | Configure one subscription per policy; trigger each | Each policy behaves per its definition (see card 03) | Watcher log + session logs |
| 03-2 | Resume contract: one injected turn listing delivery ids, types, summaries, pointers — not the full payload | Pause a session; publish an `immediate` delivery | Resumed within one poll cycle with a summary turn, not the full payload | Resumed session's first turn |
| 03-3 | Batching: 4 pending deliveries batch into one wake turn | Publish 4 deliveries to a paused session | ONE wake turn listing all 4 | Session log |
| 03-4 | Guards: never double-wake; never wake a session whose resource lease is held | Two hosts running, one delivery; lease held then released | Exactly one wake; no wake while lease held; wake after release | Watcher log excerpt |
| 03-5 | Failure handling: failed wake keeps delivery pending with backoff; after 5 attempts dead-letters + notifies parent | Force a wake failure 5 times | Delivery pending with backoff, then dead-lettered; parent notified | Delivery row history + parent session message |

### Card 04 — run-modes

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| 04-1 | Mode registry + creation UI: form, not five configs; Markdown file + hub DB row kept in sync | Create a mode in the UI, screenshot each step | Mode created, file + row exist and match; no dsh restart | Screenshots + file/row dump |
| 04-2 | Model picker never offers an unconfigured or allowlist-blocked route | Open the model-route dropdown | Only configured, allowlisted routes listed | Screenshot of dropdown |
| 04-3 | Tools checklist matches the skill-markdown index exactly | Open the tools checklist; compare with the index | Exact match, with GPU/side-effect badges | Screenshot + index dump |
| 04-4 | Saving shows a diff vs the previous version; rollback forks to an old version | Edit a mode, save, view diff, rollback | Diff shown; rollback forks (old session archived, not mutated) | Screenshots + session ids |
| 04-5 | Two sessions can run different modes at the same time | Spawn two sessions in different modes | Both run concurrently with their own modes | Session list |

### Card 05 — prompt-layers

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| 05-1 | Layers in order: core (tiny) + mode slice + role slice + playbook on demand (`read_playbook(section)`), never up front | Spawn a subagent; dump its compiled prompt hash + token count and the parent's | Subagent prompt measurably smaller (record both counts), contains only its slice + task card | Prompt dumps + counts |
| 05-2 | Mode/prompt change = fork: new version, same lineage/state, old archived | Change a session's mode | Fork created; state + lineage preserved; old session archived, not mutated | Session rows + lineage |
| 05-3 | Playbook edit visible next step without restart/fork | Edit the playbook mid-run; observe the next step | New playbook content used on the next step | Step log before/after |
| 05-4 | Compile at spawn, cache by hash; identical layers do not recompile | Spawn two subagents with identical layers | Second spawn reuses the cached compile (hash match, no recompile logged) | Compile log + hashes |

### Card 06 — leases integration (ADAPTER ONLY, do not rebuild)

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| 06-1 | Adapter reads the live pool plugin's config and exposes it to the hub and the mode UI picker | Read `subagent_pool_config.json` via the adapter; open the picker | Picker matches the plugin config exactly, including allowlist-blocked routes being unpickable | Picker screenshot + config dump |
| 06-2 | Against LIVE pool semantics (guard + queue — NOT checkout/checkin/reaper): set a route cap 1; spawn two subagents on that route | Spawn two subagents on the capped route; `GET /subagent-pool/status` | Second queues (queue depth 1 in status); first completes; second admitted | Status outputs + queue log |
| 06-3 | Cap-0 route is denied with the cap-0 message; queue timeout denies after the configured wait | Try a cap-0 route; let a queued request exceed `queueMaxWaitSec` | Denial with the cap-0 message; timeout denial after the configured wait | Denial messages + status outputs |
| 06-4 | A lease/resource held in TUI is visible to a web-process client | Hold a resource in TUI; query from web | Visible across processes | Both clients' outputs |
| 06-5 | Degradation: hub down → plugin falls back to in-process behaviour, sessions do not fail | Stop the hub; spawn a subagent | Subagent runs with current in-process behaviour; no session fails | Session log with hub down |
| 06-6 | Wake never resumes a session whose resource is held | Hold the resource; publish an `immediate` delivery | No wake while held; wake after release | Watcher log excerpt |

### Card 07 — skill-markdowns

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| 07-1 | Indexer scans skill roots, parses frontmatter, indexes name/description/tools/side effects/GPU/cost | Add a `SKILL.md`; open the mode UI tools checklist | New skill appears without a dsh restart | Screenshots before/after |
| 07-2 | Malformed file (missing name/description) is reported, not silently skipped | Add a file with missing name/description | Reported in the UI | Screenshot of the report |
| 07-3 | Agent can load one skill file on demand without loading all skills | Load one skill by exact name | Only that file's content returned | Tool-call log |

### Card 08 — integrator-judge (validate, do not build)

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| 08-1 | Merge in order: hub + session-store, broadcast + modes, wake + leases, skill-markdowns; freeze contracts first, DECISIONS.md for every contract change | Merge per the order; record each contract decision | `DECISIONS.md` entries, dated, with proposer, for every contract decision | `DECISIONS.md` |
| 08-2 | For each plugin, validate: built what was asked, works, broke nothing — against its §14.1 evidence bundle, not its prose | Check each plugin's bundle (EVIDENCE.md, screenshots, DOM, console, network, curl, SHA) | All bundles present; failures documented; a builder report with no bundle is returned FAIL ("no evidence") | Bundles + judge verdict per plugin |
| 08-3 | E2E test, one project, one tree, across two dsh host processes | Coordinator spawns a judge → judge publishes a broadcast → coordinator wakes on it → mode created in UI and used by a new session → session forked on mode change | All steps complete through the hub; no builder code edited by the judge to make it pass | E2E bundle + session transcripts |
| 08-4 | A human can follow `integration/README.md` from scratch | Follow the README with no prior knowledge | Whole system runs from scratch | README + run log |

### Card 09 — channel-ui (Discord-like UI + optional Discord bridge)

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| 09-1 | PWA (default): mobile-first, installable, dark mode; Projects / Inbox / Modes / Status | On a phone: list projects, open a session channel, send a message that wakes a paused session, ack a broadcast | Each step works from the phone with no desktop; wake + reply visible in the channel | Screenshot per step |
| 09-2 | Mapping frozen: server=project, channel=session, thread=sub-session, system messages with Ack/Ignore, status dot + model/mode badge | Open parent channel, sibling private channels, shared channels | Parent sees children; siblings cannot see each other's private channels; shared channels visible to all | Screenshots |
| 09-3 | Bridge (only if enabled, opt-in per project): broadcast → Discord message; Discord reply → hub delivery → wake that session | Publish a broadcast; reply in Discord; kill the bridge, republish, restore | Broadcast appears in Discord; Discord reply wakes the right session; outage loses no deliveries (queue/retry log) | Screenshots + delivery log |
| 09-4 | NEVER bridge sessions carrying private/local-only material without an explicit bridge-safe flag + confirm step | Attempt to bridge a private project | Refused without the flag + confirm | Refusal log |
| 09-5 | Access documented: Tailscale recommended; Cloudflare Tunnel acceptable; never bare unauthenticated hub on public internet or direct port-forward | Check the README | Access section present and followed | README excerpt |

### Card 10 — session-executor

| # | Requirement | Demo step | Expected observable | Evidence artifact |
|---|---|---|---|---|
| 10-1 | Executor field `local` \| `container`, set once at creation, badged, never mutable on a running session (change = fork) | Create sessions with each executor; try to change executor on a running session; fork with a different executor | Badge visible in header + SESSION.md; change refused + logged; fork works, child carries the new value in hub + SESSION.md | Badges + refusal logs + fork records |
| 10-2 | Default is `local` (revised Nov 6). `container` is opt-in for plugin install/test and risky work only | Create a session with no executor chosen | `local`, visibly badged, full PC access | Screenshot + badge |
| 10-3 | `container` session cannot spawn a `local` child, cannot change its own executor | Attempt both | Both refused and logged | Refusal logs |
| 10-4 | No privilege escalation: a `container` session's children are `container`; a `local` session may spawn `container` children, not the reverse | Spawn children from each type | Children carry the correct executor; reverse refused | Session tree |
| 10-5 | Routing at spawn, before any model lease; launcher contract is (session_id, executor, task_file), never a shell string | Spawn via the launcher with each executor | Launcher invoked with the fixed contract; executor decided before the model route is leased | Launcher log |
| 10-6 | `container` session: blank PWtest + headed Playwright test, judged by the §14.1 bundle | Run a plugin install in a `container` session | Blank PWtest, headed Playwright, bundle with named element visible in screenshot + DOM dump | Bundle |
| 10-7 | Plugin install passes only after install-twice, same SHA, `list` + `--dump-config` + clean start each time | Run `test-plugin-add-twice.sh` | Both runs pass with bundles | Both bundles |
| 10-8 | Agents never interact with main Dsh in any session; launcher refuses any task file naming `web` / 3080 | Attempt to name `web` / 3080 in a task file | Launcher refuses; no `web`, no 3080, no install/restart/pkill in any session | Refusal log |

## Autostart behavior

- The hub is a second server (DETAILED_SPEC §13). It starts
  automatically when Dsh starts and its plugin activates, unless
  `DSH_HUB_AUTOSTART=0`. It stops when Dsh stops. There is no
  manual start step. A failed start is logged and surfaced in
  health/status — never silently skipped, never presented as working.
- Setting `DSH_HUB_AUTOSTART=0` disables only the autostart, not the
  plugin — the hub can still be started manually.
- The hub port in a test/dev run is 4101 with its own DB file
  (`hub-test.db`), never the main hub DB or port (4100).

## §4 — Conflicts and divergences (written down, not silently resolved)

1. **Card 06 "Background" vs live pool code.** Card 06 says the pool
   "leases model routes via the `subagents` service read waterfall,
   steered through `SubagentStartRequest.agentOptions`", with
   checkout/checkin, TTL/expiry, reaper, nested-deadlock guard.
   NONE of that exists in the live plugin (`crstalli/subagent-pool`,
   HEAD `ef765aa`, verified 2026-11-09): enforcement is a
   `tools/pre-execute` guard + in-memory skip-blocked FIFO queue
   (not strict FIFO — queue iteration skips blocked entries and
   admits later ones, `index.js:242-271`) + `subagent-
   model-selection` namespace steering. There are no leases, no
   checkout/checkin, no reaper, no `agentOptions` steering. Do NOT
   implement card 06's Background. Integrate against the live
   semantics (card 06 rows above) and the subagent-pool requirements
   doc. The old `~/workspace/dsh-subagent-pool/DESIGN.md` is stale
   and must not be implemented from.
2. **DETAILED_SPEC §10.3 vs live pool code.** §10.3 repeats the
   stale lease semantics ("Same checkout/checkin, expiry, reaper")
   and lists the open questions ("current config location/format,
   current slot counts, behaviour when full, whether lease state is
   persistent"). Those questions are ANSWERED (2026-11-09, from the
   live repo): config is `subagent_pool_config.json` (JSON) in the
   plugin directory; slots totalCap 2, one route cap 0 (disabled),
   one route cap 1 (effective capacity 1); full = queue (300 s
   default timeout) with immediate-deny exceptions, no bypass; state
   is per-process memory only, config file only survives restart.
   §10.3's lease paragraph is pending replacement — the card 06
   requirements doc governs until then.
3. **Card 06 "Open questions for Chris" vs answered.** Same answers
   as (2). The only remaining open question is which pool copy is
   installed on Chris's PC — verify before changing anything.
4. **Session-executor README vs card 10.** The README test plan
   still says "Default session → `container`". Stale — default is
   `local` (revised Nov 6). The card governs.
5. **plugins/README.md vs superseded spec.** The README points to
   `../PLUGIN_SPEC.md` for the SESSION.md format. PLUGIN_SPEC is
   superseded; SESSION.md format is DETAILED_SPEC §10.5. Do not
   open PLUGIN_SPEC.
6. **GitHub repo vs cards.** The `dsh-agent-swarm` repo (HEAD
   `3f5ddd8`) is not installable, its tests cannot fail, its Discord
   bot calls `/api/*` routes the hub never implements, and
   skill-markdowns + judge have no code in it. It must not be
   presented as the implementation of the cards. Build from the
   cards + DETAILED_SPEC. If the repo is the work, the first job is
   installability (§5(c) of the diagnosis: root `package.json` +
   `dsh.bundle` + `prepare`, root patch composing ALL plugins, CI
   running install-twice, remove committed `node_modules/`, delete
   unfailable tests, fix the `/api/*` mismatch). §5 below lists the
   precise defects found by the 2026-11-09 read-only code
   inspection, with file:line anchors — each is a defect to fix,
   not a design choice.
7. **DETAILED_SPEC §14 unit tests vs live pool semantics.** §14
   lists "lease claim/expiry/reaper" unit tests. Those test the
   hub-side lease layer as specified in §10.3 — which is the stale
   model in (2). Until §10.3 is replaced, treat §14's lease tests
   as testing the hub lease API surface (card 00's
   `/leases/checkout|checkin` endpoints), NOT as a description of
   the pool plugin's enforcement. The pool plugin is tested against
   its own requirements doc.
8. **Hub token: code defaults to `dev-token`, spec forbids a
   default.** The env table above says the token is never a default
   and never hardcoded. The repo's `coord-core/index.js:30` defaults
   `DSH_COORD_HUB_TOKEN` to `dev-token`, and the UI mode form
   hardcodes `Bearer dev-token` (`:211`) regardless of the
   configured token. The code must be fixed to the spec (no
   default; token from env or the 0600 file), not the other way
   around.
9. **Hub auth bypass vs requirement 00-1.** 00-1 requires
   `{ok:true,…}` without auth on `/health` and nothing else without
   auth. `coord-core/index.js:259-261` (`checkAuth`) returns true
   when the `Authorization` header is **absent** — only a wrong
   token is rejected. Every non-health/UI route is effectively
   unauthenticated. Fix `checkAuth` to require the token.

## §5 — Inspector findings: precise defects (HEAD `3f5ddd8`, 2026-11-09)

Read-only code inspection of the fresh clone. Repo: 3,237 tracked
files, 3,186 `node_modules`, **51 real files**. No `.gitignore`, no
CI, no `dsh.bundle`, no root `package.json`, no lockfile, no build
step. Root `cordis.patch.yml:1-28` composes exactly `coord-core`,
`mode-system`, `resource-mgr` — not channel-ui/Discord,
skill-markdowns, or any judge. The install command exists only as a
comment with placeholders (`cordis.patch.yml:6`:
`dsh plugin --profile PWtest add "github:<org>/dsh-agent-swarm#<full-sha>"`)
— never a real org/SHA, and installability was not demonstrated.

### coord-core (hub + session-store + broadcast, `coord-core/index.js`, 710 lines)

- **Session-store never observes a real Dsh session — confirmed.**
  `module.exports.inject = []` (`:23`); zero `ctx.on`/`ctx.effect`
  calls. Sessions exist only via `POST /sessions` or
  `coordHub.createSession`. No Dsh session event is subscribed to.
- **Sessions have no `name`, no `last_active`, `status` always
  `'created'`.** POST ignores `name` (`:301-313`); the UI renders
  `last_active` (`:221-240`), so it always shows `N/A`; nothing ever
  sets `'running'`, which `resource-mgr` later checks for.
- **Inbox filter bug** (`:489-498`): the predicate never compares
  `d.broadcast_id` to the subscription's broadcast, so **any**
  subscriber with **any** subscription receives **all** deliveries.
- **Routes the consumers call that do not exist:** `GET
  /subscriptions` (POST only, `:540`), `PUT /deliveries/:id`,
  `POST /sessions/:id/deliveries`, `/sessions/:id/archive`,
  `POST /projects` (required by card 00 / 00-2 — no such route in
  the repo), and no `/api/*` routes at all. Routes that do exist (no `/api` prefix):
  `GET /health` (`:276`), `/ui*` (`:282`), `GET/POST /sessions`,
  `GET/PUT/DELETE /sessions/:id` (`:296-348`),
  `GET/PUT /sessions/:id/state` (`:353-385`),
  `GET/POST/PUT/DELETE /modes[/:id]` (`:387-445`),
  `POST/GET /broadcasts` (`:447-487`), `GET /sessions/:id/inbox`
  (`:489-498`), `GET/POST /leases` with `checkout`/`checkin`
  (`:501-538`), `POST /subscriptions` (`:540`), `GET /deliveries`,
  `POST /deliveries/:id/ack` (`:556-572`).
- **Auth bypass** (`:259-261`) and hardcoded `Bearer dev-token` in
  the UI mode form (`:211`) — see §4 items 8–9.
- **UI dead links:** nav links to `/ui/broadcasts`, `/ui/leases`,
  `/ui/subscriptions` (`:114-116`) but `renderUI` only handles `/ui`,
  `/ui/modes`, `/ui/sessions` (`:124`, `:164`, `:221`) — the other
  three render "Page not found".
- **Store is JSON files in `cwd/.dsh-coord-hub/`** (`:31`, `:49-72`),
  not the frozen SQLite (WAL, single writer). State location depends
  on launch cwd. `store.watcherQueue` is loaded/saved (`:65`, `:69`)
  but never used anywhere.
- Header comment concedes incompleteness (`:14-16`): "focuses on
  cards 3/4 … before incorporating session-store and broadcast
  fully."
- Server starts inside `apply()` (`:579-580`):
  `server.listen(HUB_PORT, '127.0.0.1')`; port from
  `DSH_COORD_HUB_PORT` or `4100` (`:29`), token from
  `DSH_COORD_HUB_TOKEN` or `dev-token` (`:30`).

### mode-system (run-modes + prompt-layers + skill-markdowns, `mode-system/index.js`, 225 lines)

- **Skill-markdowns: no code at all — confirmed.** Only a
  header-comment claim (`:9`: "Skill-markdowns index (card 07)").
  No index, no reader, no command, no file anywhere in the repo.
- **`/mode rollback` advertised but absent** (`:10` lists it; no
  such command in `:127-186`).
- **`/mode set` does not persist** (`:157-172`): it compiles the
  prompt and returns text, but never `PUT`s `mode_id` onto the
  session — "activation" is display-only.
- **`compilePrompt` ignores stored layers** (`:95-124`):
  `mode.prompt_layers_json` and `mode.tools_json` (stored as JSON
  strings by coord-core `:405-411`) are never parsed or included;
  only `description` and `role` are used. The "playbook" line in the
  core layer references `read_playbook(section)`, a tool that does
  not exist.
- **Directory-creation bug** (`:15` vs `:35`): `fs =
  require('fs').promises`, then `fs.mkdirSync(...)` — `mkdirSync`
  does not exist on `fs.promises`, throws `TypeError`, swallowed by
  the empty `catch {}`. The modes dir is therefore never created;
  `/mode create`'s `fs.writeFile` (`:146`) fails with ENOENT unless
  the dir already exists some other way.
- `compileAndSet` (`:197-205`) calls `ctx.get('coordHub')`, but
  `inject = []` (`:19`), so the hub service is silently absent
  unless co-located — the state writes are silently skipped. The
  `session/update` event name is unverified against real Dsh.

### resource-mgr (wake + leases, `resource-mgr/index.js`, 308 lines)

- **Wake only executes `immediate` — confirmed.** Watcher filter
  (`:188`): `d.status === 'pending' && d.wake_policy ===
  'immediate'`. `batchedWake` (`:118-149`) is defined and exported
  but **never called anywhere**; `on-resource-free`, `scheduled`,
  `poll-only` exist only in the header comment (`:8`).
- **`claimDelivery` calls a route the hub never implements —
  confirmed** (`:153-168`): `PUT /deliveries/:id` with
  `{status:'waking'}`; hub has only `POST /deliveries/:id/ack`. The
  404 is ignored (`hubCall` returns `{ok:false,...}`, unchecked)
  and the function returns `{ok:true, delivery}` with a
  locally-mutated, never-persisted copy. Same for `deadLetter`
  (`:170-175`, PUT 404) — and `deadLetter` is never called by
  anything; no retry/dead-letter counting exists despite
  `retry_count: 0` at creation.
- **Watcher status transitions never persist:** every `PUT
  /deliveries/:id` in the watcher (`:195`, `:209`) 404s and is
  ignored, so a delivery is never observably `'waking'`; combined
  with the inbox bug, each pending delivery for one subscriber
  triggers a separate `wakeSession`, each re-reading the whole
  (over-broad) inbox — duplicate wakes. `wakeSession` acks only the
  first 4 deliveries (`:111`) but reports `delivered:
  pendingDeliveries.length` (`:115`); `batchedWake` similarly slices
  10 but reports all (`:148`).
- **Wake mechanism unverified / broken fallback:**
  `agents.resume(sessionId, turn)` (`:101-102`, `:137-138`) depends
  on `ctx.get('agents')` (`:25`) — whether Dsh exposes an `agents`
  service with `resume()` cannot be verified from this repo. The
  fallback (`:103-106`) **creates a brand-new session**
  (`hub.createSession({mode_id:'default', status:'woken'})`) instead
  of resuming anything.
- **Leases have no exclusivity — confirmed.** Hub checkout
  (`coord-core/index.js:511-525`) pushes a lease unconditionally
  with no check for an existing unexpired lease on the same resource.
  Expired leases are never pruned; `GET /leases` returns expired
  ones too. **Zero subagent-pool references in code — confirmed:**
  only `resource-mgr/cordis.patch.yml:3` and `README.md:11,21,30`
  claim "integrates subagent-pool"; no code reads pool state, caps,
  or slots. `/resource register` (`:268-272`) and `leases.register`
  return a success string without storing anything; no `maxSlots`
  enforcement. `claimDelivery` computes `resourceLeases`
  (`:160-162`) and never uses it.

### channel-ui (PWA + Discord)

- **PWA: does not exist — confirmed.** `channel-ui/` contains only
  `README.md` and `discord/`. No manifest, service worker, app
  shell, or server on port 4101 anywhere; `README.md:12,23` and
  `channel-ui/README.md:7-11` claim "PWA served on :4101" with a
  Server=Project / Channel=Session mapping, but nothing serves it.
  `FUNCTIONALITY.md:76` itself admits "PWA + Discord bridge not yet
  implemented" (contradicting `README.md:31` and
  `PROJECT-STATUS.md`).
- **Discord bot (`channel-ui/discord/discord-bot.js`, 449 lines) —
  exists, but cannot work against this hub.** Calls `/api/*` routes
  the hub never defines (`:87` `GET /api/sessions`; `:332` `POST
  /api/sessions/:id/deliveries`; `:397` `GET
  /api/sessions/:id/deliveries?since=…`). `fetchSessions` throws on
  `!response.ok` (`:91-93`), so `syncAllSessions` logs an error and
  the 3 s poll (`:385-410`) fails forever; `postToSession` throws on
  404 (`:343-345`), so Discord→DSH messages are dropped
  (caught/logged in the `messageCreate` handler).
- Expects `session.name` (`:129`, `:151`) — hub sessions have no
  `name` field, so channel naming falls back to the raw session id.
- Thread/reasoning branch is dead: `message.channel.parentId &&
  message.channel.type === ChannelType.GuildText` (`:217`) — a
  thread is never `GuildText`, so `postToSessionAsReasoning` is
  unreachable.
- The bot is a standalone process (`node discord-bot.js`,
  `DISCORD_TOKEN` required, `:46-52`), not a Cordis plugin; its
  `cordis.patch.yml` hooks (`on_session_created`, `on_delivery`,
  etc.) are declarative claims with no code behind them. No code
  exists for the claimed "permission synchronization" or
  session-archive → channel-delete flow (no archive route exists).
- Env vars actually read by the bot: `DISCORD_TOKEN` (required),
  `DISCORD_GUILD_ID`, `DISCORD_CHANNEL_CATEGORY_ID`,
  `DSH_COORD_HUB_URL`, `DSH_COORD_HUB_TOKEN`.

### Integrator-judge

No file, function, or reference to a judge/integrator exists anywhere
in the repo (grep for `judge|integrator` returns nothing in code).
It must be defined and implemented from scratch (what it judges, what
inputs, what verdict/output, where it hooks into broadcast/wake/mode
flows) — there is currently no spec in code to implement against.

### Tests — which cannot fail

18 files under `tests/` + `test-ui.js`. The honestly-verifiable slice
is the hub's own no-prefix REST API (`/health`, `/modes`,
`/sessions`, `/broadcasts`, `/leases`, `/deliveries`, `/ui`)
exercised by `tests/run-tests.js` — which is a real runner (counts
pass/fail, `process.exit(0/1)` at `:172/:175`) but asserts only
`response.ok`, so empty arrays and 2xx-with-wrong-content pass.

- `tests/test-api-direct.js:118-119` prints `✅ ALL TESTS PASSED`
  **unconditionally** — not a single assertion in the file; every
  fetch ignores `response.ok`. Only a network throw reaches the
  `catch` (`:120-121`, exit 1). Test 6 (`:56-58`) `GET /subscriptions`
  hits a nonexistent route → 404 → prints "Found `undefined`
  subscriptions" and still passes.
- `tests/verify-auto-start.sh:17,29` checks nonexistent `/api/health`
  with `curl -s` and **no `-f`** — `curl -s` exits 0 on a 404 body,
  so Test 1 passes whenever *anything* listens on 4100. Test 2 then
  greps for `"status":"ok"` in the 404 body, prints a warning, and
  the final verdict (`:100-103`, "Auto-start mechanism verified!")
  is based only on the Test-1 flag. Also checks a hardcoded Windows
  path (`:61`, `/mnt/f/ai/plugins/...`) and advises `node
  coord-core/index.js` (`:107-108`), which starts nothing (the file
  only defines `module.exports`; `apply` is never invoked
  standalone).
- `tests/discord-integration.test.js`: Test 2 (`:155-165`) and Test 3
  (`:213-222`) record `passed: true` **without checking anything
  arrived** (comments admit it: "This would need actual mapping
  logic", "For now, we verify the message was sent successfully").
  Test 4 (`:275-283`) records `passed: true` without checking the
  channel was deleted. Test 1 (`:95-103`) does honestly check
  `channels.size > 0`. **Screenshot helper confirmed:**
  `takeScreenshot` (`:316-330`) writes a text placeholder into a
  `.png` (`fs.writeFileSync(filepath, placeholder)`), not an image.
  (`tests/discord-test-runner.js:48-66` uses a real
  `page.screenshot`, so only the `.test.js` helper is fake.)
- `tests/discord-test-runner.js`: Test 3 (`:191-215`) records
  `passed: true` with only the note "Sessions ready - bot will
  create channels" — no Discord check. Tests 1, 2, 4, 5 do check
  `response.ok`, but all use `/api/*` routes, so they fail honestly
  against this hub; Tests 1–2 also `waitForSelector('#dashboard')`
  (`:93`) and `'[data-session-id]'` (`:145`), neither of which
  exists in the hub UI.
- `tests/run-discord-tests.sh`: Test 2 (`:84-88`) and Test 4
  (`:120-130`) pass unconditionally — `curl -s` exits 0 on 404, and
  `$?` is tested after assignment/`echo`, so `passed: true` is
  written regardless. Test 1 (`:73-78`) fails honestly (greps `ok`
  in the 404 body → `exit 1`). Test 3 (`:103-106`) checks for `"id"`
  in the 404 body → prints FAIL but does not exit. The fallback
  `node coord-core/index.js &` (`:52-55`) starts nothing. Test 5
  (`:137-139`) greps `/ui` for "DSH Agent Swarm" — the one check
  that would pass against the real hub.
- `tests/playwright-e2e-demo.js`: **cannot fail — worse than the
  diagnosis said.** `makeRequest` (`:42-56`) resolves parsed JSON
  regardless of HTTP status. Tests 1, 3, 4, 6, 7, 8 all push
  `passed: true` after `/api/*` calls that 404 (`:78-86` logs "Hub
  server responding on port `undefined`"; `:114-129` "Session
  created: `undefined`"; `:153-169` delivery `undefined`;
  `:197-203` `/api/broadcast/subscribe` → "Subscriptions working").
  Test 5 pushes no result at all when the session name isn't visible
  (hub UI never renders session names) — a silent skip. Exit code
  (`:252`): `results.tests.every(t => t.passed)` — if the hub is
  down entirely, Test 1 throws before any push, the catch writes
  the report, and `[].every(...)` is `true` → **exit 0**.
- `tests/test-playwright-simple.js:127-133`,
  `tests/test-playwright-ui.js:152-160`,
  `tests/test-plugins-playwright.js` (tail: "✅ All tests
  completed"), `tests/auto-start-demo.js` (tail: "✅ Auto-start
  working perfectly!"), `tests/demo-auto-start.js` (tail: "✅
  Auto-Start Working!"): all print unconditional success banners,
  never set a nonzero exit code, and log per-endpoint `⚠`/`✗`
  without failing. `test-playwright-simple.js` does check
  `response.ok` per endpoint (`:41-52`) but counts nothing.
- `tests/verify-plugins.sh`: prints `✅ ALL PLUGINS VERIFIED AND
  WORKING` unconditionally at the end; counts use `|| echo "0"`
  fallbacks so failures are invisible (Test 1 health check is the
  only hard gate). It also uses `DSH_HUB_PORT`/`DSH_HUB_TOKEN`
  (`:9-10`) — see env mismatch below.
- Note: `tests/run-tests.js` and
  `tests/test-playwright-ui.js:45,70,92,109` /
  `test-playwright-simple.js` / `test-plugins-playwright.js` use the
  **correct** no-prefix routes (`/health`, `/modes`, `/sessions`,
  `/leases`) — the `/api/` prefix disease is confined to the Discord
  code and the Discord/auto-start shell/e2e tests.

### Env-var mismatch (three names for the same setting)

- Plugin code reads `DSH_COORD_HUB_PORT` (default 4100),
  `DSH_COORD_HUB_TOKEN` (default `dev-token`), `DSH_COORD_HUB_URL`
  (default `http://127.0.0.1:4100`, mode-system/resource-mgr only).
- Tests/scripts use `DSH_HUB_PORT` / `DSH_HUB_TOKEN`
  (`verify-plugins.sh:9-10`, `test-config.js`); setting them has no
  effect on the plugins.
- `PORTS.md` says the test hub is `HUB_PORT=4101`. The plugin ignores
  `HUB_PORT` entirely.
- `demo-auto-start.js` suggests `DSH_HUB_PORT=4101` to move the hub
  — ignored by the plugin (and 4101 is the claimed PWA port).
- **One name per setting, used everywhere (code, tests, PORTS.md,
  docs), or the demo is invalid.** The builder picks the name and
  records the choice; the judge verifies it.

### Ports / autostart (from the code)

- Hub `4100` (default, `coord-core/index.js:29`); claimed PWA `:4101`
  (no code); DSH `3080` (main) / `3083` (pwtest) / `3090` (pwtest2)
  appear only in tests/docs, never in plugin code. Config files:
  root + per-plugin `cordis.patch.yml` (keys `hubPort` / `hubToken` /
  `leaseTtl` / `wakePollInterval` / `modesDir`) — these are the
  patch-level config values; they do not override the env vars
  above, and the env-var mismatch in the previous subsection governs
  which value actually takes effect at runtime.
- **Autostart: nothing starts a second server, and no autostart
  mechanism exists.** `DSH_HUB_AUTOSTART` appears nowhere in the
  repo. The hub listener starts *inside* the Dsh process when Cordis
  loads coord-core (`coord-core/index.js:579`); there is no launcher,
  no env-var gate, no second process — the "auto-start" claim rests
  on the assumption that loading the plugin in a profile starts the
  hub, which no test verifies. The Discord bot is a separate manual
  `node` process. `tests/hub-ui-server.js` is a second server on the
  same port 4100 that would collide with the hub (and duplicates
  coord-core's UI while proxying `/ui/api/*` to the hub's no-prefix
  routes).

### Could not verify (not in repo; do not assume)

- Whether `module.exports = {name, inject, apply}`,
  `ctx.get/provide/on/effect`, and `command()` match the real
  Dsh/Cordis API; whether `agents.resume()`, `session/start`,
  `session/end`, `session/update` events/services exist in Dsh.
- Whether root `cordis.patch.yml` is a valid installable composition
  (`dsh plugin add github:…#sha`) — no install was performed
  (read-only task).
- Whether the Discord bot works against a corrected hub (no live
  Discord credentials or Dsh instance were available).
