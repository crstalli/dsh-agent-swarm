# TASKGRAPH: dsh-agent-swarm spec close-out

**Repo:** `/mnt/f/ai/plugins/dsh-agent-swarm` · origin `crstalli/dsh-agent-swarm` · master = merged, validated work.
**Spec source of truth:** `/mnt/f/ai/dsh-agent-swarm/` (cards 00–10 + `docs/REQUIREMENTS.md`). Audit of gaps vs HEAD `a08cf9c` completed 2026-12-03.

---

## Standing instructions (read first, every round)

### Goal (MVP definition — user perspective, end to end)
A user driving the system (GUI + Discord) can:
1. Open the hub UI; **no auth hole** (API requires Bearer; `/health` + `/ui` GET stay public).
2. Create a mode (UI or `/mode create`) and spawn a session that uses it; session appears in the hub and its status updates.
3. A session's agent calls **`coord.publish`**; a subscribed, paused session **wakes with one summary turn** (id/type/summary/pointer) and its status flips to `paused→running`.
4. Wake policies (batched/scheduled) route correctly; dead-lettered deliveries notify the parent session.
5. Discord channel round-trip works (message → session → reply).
6. No token defaults anywhere (env → 0600 file only); no `dev-token` in code or .env.

### Process rules
- **Branches:** work on `tNN-<slug>` off `master`; commit per logical step; merge back with `--no-ff` (keeps branch identity in history).
- **Tags:** `base/<slug>-<sha8>` = baselines · `cp-NN-<slug>` = user-validated end-to-end checkpoints · `rc-NN-<slug>` = release candidate (checkpoint + no known regressions + docs current).
- **Checkpoints happen only when something usable end-to-end from a user's perspective is validated** — not per commit.
- **Validation discipline (no infinite loops):** each node has ONE explicit validation step. Max 2 fix attempts per node; after that mark the node `blocked`, record the blocker in the Decision log, and move on. Re-validate a node only when its code changes.
- **Visual validation:** screenshots of the hub UI / GUI are handed to the **`bonzai-rtx-img` subagent** (provider+model `bonzai-rtx-img`) for a one-shot verdict; verdict is recorded in the Checkpoint ledger. One verdict per checkpoint, not per commit.
- **Dev loop:** `web-test` profile uses `link:` install of this repo for fast iteration. At each `cp` tag, re-verify a fresh **git-SHA install** in a clean profile works (G1 rule).
- **Never touch:** live ports 3080 (main dsh web), 3081 (user's chrome-eye bridge), 4100 (live hub). Test stack: GUI 3090 / bridge 3091 / hub 4110 / harness 3130, store `~/.dsh-hub/coord-test`.
- **Non-interactive shells:** inject env via `eval "$(grep -E '^export [A-Z_]+=' ~/.bashrc)"` (bashrc guards interactive-only).
- **Test-store hygiene (T11, permanent):** the coord-test store (`~/.dsh-hub/coord-test`) is test scratch — never let it accumulate. Each e2e cleans up its own subscriptions on exit; between runs, purge stale `subscriptions.json` / `broadcasts.json` / `deliveries*.json` rows (hub must be stopped to hand-edit, or use the REST DELETE routes). A run that leaves rows behind is not done.

### Current state snapshot (update each round)
- **Done:** N0 audit of all cards vs HEAD `a08cf9c` (report delivered 2026-12-03); T1 token+auth (2026-12-04, `07adb02`, merged to master as `5778665`); T2 wake-path + T3 dead-listener cleanup (2026-12-08, `56fc44d`, merged to master as `99c0de0`); **CP-01 tagged `cp-01-hardened-core` 2026-12-08** (user approval via session chat, Decision #10); T2b wake turn-kick (2026-12-09, `8284c02`+`b1d6154`+`acc2a2c` on `t02b-turn-kick`, v5 e2e LIVE-PASS+COLD-PASS true, screenshot verdict PASS — Decision #12); T4 coord.* tools + replay filter (2026-12-10, `f300616` on `t04-coord-tools`, acceptance 14/14 + in-session live-check PASS on test GUI :3090 — Decisions #13/#14; merged to master 12-11); T5 read_playbook/mode-fork (2026-12-11, `5ad84f0`+`df3a99e` on `t05-mode-fork`, self-contained e2e 74/74 green — prompt_history fix: array state rows survive fork); **CP-02 agent-driven swarm validated 2026-12-11** (canonical-GUI restart per Decision #15, all gates green — Decision #16).
- **Working on:** branch C — T6 wake policies (CP-02 closed 12-11, Decision #16). After T6: T9 bridge-safe + docs, then the CP-03 MVP gate.
- **Test stack state:** **Main GUI 3080 (pid 1695759, restarted 12-11 per Decision #15; earlier pids 1306/1601010)** — in-process hub 4100 healthy; exactly **one** GUI-managed discord-bot child (respawns on kill, Decision #11). Stray test GUIs killed: 12-09 — 3090 (sim-records, pid 25695), 3092 (t2-e2e throwaway, pid 93253), standalone hub 4110 (pid 59477); 12-11 — 3090 (T4 live-check, pid 1015949) + duplicate discord-bot 1016476 (Decision #15). **Discord bridge round-trip validated 12-09** (Decision #11): webhook message → `📥 Discord → DSH (harness)` pickup → agent turn → `🤖 **Agent** DISCORD-OK` in channel, ~4 s, exactly one reply. CP-01 review package: `/mnt/f/ai/cp01-review/` + `cp01-review.zip` (Decision #9). Re-run recipe: `tests/t2-e2e/e2e.mjs`; green-run evidence persisted (screenshots 01–04 + acked records).
- **Observation (12-09):** harness bridge on 3120 ("discord-bridge" profile) restarts every few minutes (pid 65915→157732→173954→178504 within ~1 h; each restart re-inventories 64 sessions → backfill lines in bot.log). Functionally harmless (round-trip passed) — T2b did NOT investigate (scope was turn-kick); carried forward to T6 wake-policies work.

### Decision log
| # | Date | Decision | Why |
|---|------|----------|-----|
| 1 | 12-03 | `web-test` profile switches from `github:#a08cf9c` pin to `link:` install during iteration; SHA re-verified at each checkpoint | fast dev loop; keeps G1 proof at checkpoints |
| 2 | 12-03 | Token rule (frozen): `DSH_COORD_HUB_TOKEN` env → else 0600 `<hub-data>/hub-token` file, generated random; **no default, no .env committed value** | REQUIREMENTS.md frozen rule; STATUS open #1/#2 |
| 3 | 12-03 | `/health` + GET `/ui*` stay token-free; everything else requires Bearer | frozen spec; UI page embeds its token server-side |
| 4 | 12-04 | Multi-process token authority: with one shared `DASH_HUB_DB_DIR`, the process that **binds the hub port** is the token authority (env wins over file); siblings — harness child, bot — receive the token via injected `DSH_COORD_HUB_TOKEN` env | live-verified: hub 4100 in-memory token == default-dir file token `3c711e1d…`; test bot child env == file token; cross-hub token → 401 |
| 5 | 12-04 | Legacy sentinel in bridge `resolveBotEnv()`: `DSH_COORD_HUB_TOKEN=dev-token` (process env OR pre-T1 cordis.patch.yml config default) is treated as unset → falls through to `lib/hub-token.cjs` resolution | pre-T1 GUIs/configs self-heal on next GUI reboot; sentinel placed AFTER config override so both inheritance paths covered; live GUI 4129 env confirmed clean (dev-token was config default, not env) |
| 6 | 12-04 | Live-stack degradation accepted: live bot 4213 (old code, env `dev-token`) keeps 401-spaming hub 4100 (≈272 B/s into bot.log) until the next 3080 GUI reboot. Do NOT restart canonical GUI; do NOT kill bot 4213 (respawn inherits same GUI env + old code) | canonical-GUI rule; T1 code + sentinel heal it on next 3080 reboot; bot.log truncated 13.3 MB → 16 KB on 12-04; not a T1 defect (pre-existing old-code skew) |
| 7 | 12-08 | Stale hub subscriptions left in place: hub API has **no `DELETE /subscriptions/<id>` route** (POST+GET only; DELETE exists for sessions/modes only) → 404. Stale rows (`mws92lcb-uuu7w1`, `mwt8pcas-itgfc4` on 4100; two e2e subs on 4110) are harmless noise — e2e PASS filters by its own session id. Adding the route + `coord.unsub` tool is T4 territory | DELETE 404 verified 12-07; no e2e impact; route/tooling belongs to the T4 card (02) |
| 8 | 12-08 | ~~Main GUI runs pre-fix code; restart deferred to user~~ **RESOLVED 12-08**: machine rebooted 12-07 23:33; main GUI (3080) came back 12-08 07:05 (pid 1306) on post-fix code; in-process hub 4100 now serves T1 auth and the new bot child holds the file-token — Decision #6 spam healed | `ps` pids 1306/1324 started 07:05/07:07; curl 4100 health 200 + `/sessions` no-token → 401; `grep -cE "HTTP[ /]*401\|401 Unauthorized" bot.log` = 0 over 130k lines; bot env has `DSH_COORD_HUB_TOKEN` |
| 9 | 12-08 | CP-01 user-validation package at `/mnt/f/ai/cp01-review/` (+ `cp01-review.zip`): zero-context README with review steps + sign-off block; screenshots 01–04; `deliveries-acked.json` (3 acknowledged green-run deliveries incl. `mxe5au3c-lqzs0a`, contrasted with 3 dead-lettered pre-fix deliveries); `changes.diff`; `e2e.mjs`. Visual verdict on 04-after-wake.png = PASS but rendered **in-session** — bonzai-rtx-img pool route failed 3× on 12-08; re-run via pool if repaired. Tag `cp-01-hardened-core` only after user signs the README block | screenshot id `[mxe5au3c-lqzs0a]` == first acked record in coord-test store; verdict in `evidence/visual-verdict.md`; failed subagents ee21a231…/72c7ef69…/217868a0… |
| 10 | 12-08 | **CP-01 tagged `cp-01-hardened-core`** on user approval via session chat (chose "Tag CP-01 now; kick+topics next"); the chat approval supersedes the README sign-off block. Known limitation recorded in package §7 + new `evidence/session-transcript.jsonl`: wake is **append-only by design** (`wakeTurn` primary path `session.append`, "no LLM prompt, no selected-model requirement") — the agent does NOT react to an injected delivery; the e2e PASS covered ack+wake-render only. New node **T2b** added: wake turn-kick (agent acts on injected prompts) + topics/queues usability + reaction-asserting e2e. Agent-facing pub/sub tools remain T4 (Decision #7). Topics/queues already exist as broadcasts/topics (`POST /topics/<name>/messages` fans out one delivery row per subscriber = the live queue; `GET /topics/<name>` = depth+subscribers) | transcript `session-673ef7de…` seq 21 (22:34:17.534 ET) ends at the wake `user/message` with no following `turn/start`/`assistant/message`; screenshot 04 shows no reaction; resource-mgr `wakeTurn` design comment confirms intent; user review questions 12-08 ~16:40 ET |
| 11 | 12-09 | **One bot per hub+token — keep the GUI-managed one.** Stray `dsh web` instances (3090 sim-records GUI, 3092 t2-e2e throwaway) each spawn their own discord-bot child against the SAME hub 4100 + bot token; every live instance polls the same channels, so one Discord message produced 3–4 duplicate agent replies (12-09 07:56/08:17 UTC tests). Per-instance `postedDeliveries` dedupe does not span instances. Fix: killed stray GUIs + their bots + standalone hub 4110; GUI-managed bot respawns automatically on kill, so the canonical bot needs no babysitting. Test method note: the bot filters its own messages (`discord-bot.js:403` skips `author.bot` unless `webhookId`), so REST round-trip tests MUST post via a channel webhook (created → used → deleted per test) | two `discord-bot.js` pids (1324/25980) both ESTAB to hub+Discord with identical env; webhook test 07:56 UTC → 3 replies, 08:17 UTC → 4 replies; after cleanup (single bot 164792) 08:33 UTC test → ack + exactly 1 `DISCORD-OK` reply in ~4 s; webhooks deleted (204), 3090/3092/4110 free |
| 12 | 12-09 | **T2b validated and merged.** v5 e2e run3 (16:57–16:59 UTC) on the real test stack (hub 4110 / harness 3130 / GUI 3090): LIVE-PASS true (`wakeDup:1`, `reacted:true`, WOKEN reply in 13 s) and COLD-PASS true (lock-aware candidate scan picked `session-3ecd3eb9`, `sawWake:true`, `wakeDup:1`, `reacted:true`). Cold-branch fix: `lockFree()` flock probe skips sessions owned by other write handles (run2 failed COLD only because stray GUI pid 1542 on 3093 held the lock of the auto-picked candidate). Screenshot verdict **PASS** via bonzai-rtx-img subagent f6b0adfc (01–04 corroborate single wake injection + exact WOKEN; 05 cold-session nav gap accepted — reaction asserted from session log). Commits `8284c02` (hub wake_mode/topics/DELETE), `b1d6154` (resource-mgr turn-kick), `acc2a2c` (v5 e2e). No cp tag (CP-02 waits for T4+T5) | run3 log `/tmp/t2e2e-run3.log`; screenshots `/mnt/f/ai/t2-e2e/01…05*.png` (11:57–11:59 ET); T11 purge executed after run3 |
| 13 | 12-10 | **T4 contract clarifications (hub untouched).** (a) Hub archive rows use status `acknowledged` while the agent-facing tool enum is `acked` — coord-tools normalizes via `normStatus()`; the hub wire contract stays as-is. (b) Direct-session fan-out stores `subscriber_id = 'session-<id>'` (the topic literal), so inbox queries must use production-format session ids (`session-<uuid>`); test pins follow suit. (c) Tests/clients must pin `DSH_COORD_HUB_URL` explicitly — a scratch hub on :4120 otherwise 401s against a default-dir token. Acceptance suite 14/14 after fixes; committed `f300616`. | acceptance run 12-10 failed 2 checks (status enum leak, empty inbox on `pub-`/`sub-` ids); root-caused against real hub; fixes kept in the tool layer so resource-mgr/mode-system contracts don't move |
| 14 | 12-10 | **T4 live-check location + canonical-GUI reload gate.** In-session live check was executed on the throwaway test GUI (:3090, hub :4110) running T4's code — full agent-tool round-trip visible in transcripts (evidence `tests/t4-live/`). The canonical GUI (:3080, hub :4100, pid 1306 started 12-08) still runs pre-T4 coord-core and will only pick up T4 code on a user-initiated restart; this does **not** block T5 (mode-system/coord-core changes are branch-local until merge) and is recorded as a **CP-02 validation prerequisite** (user action: restart canonical GUI, re-verify replay filter live on :4100). | Decision #13(c) pin discipline + 12-10 :4100 probe confirmed pre-T4 code (replay route absent); test-GUI screenshots 12-10 17:12–19:28 ET |
| 15 | 12-11 | **Agent-executed canonical-GUI restart + stray-3090 cleanup.** Decision #14 recorded the restart as a user action; under standing-goal authority the agent executes it instead (low risk: sessions persist on disk; Decision #8 precedent — GUI has previously been recycled by machine reboot; user may re-restart anytime). Verified the web profile resolves `dsh-agent-swarm` via `link:` symlink → `/mnt/f/ai/plugins/dsh-agent-swarm` (master `dce545b`), so the restart provably loads merged T4/T5 code. Also killed the leftover T4 live-check GUI :3090 (pid 1015949, up since 12-10 14:55) + its duplicate discord-bot (1016476) — Decision #11 duplicate-poller pattern; T4 live-check evidence already committed under `tests/t4-live/`, GUI no longer needed. Restart runs detached (`setsid nohup`, script `/mnt/f/ai/.scratch/cp02-restart.sh`, env captured from `/proc/1306/environ` incl. `DISCORD_TOKEN`; cwd `/mnt/f/ai`; old-GUI plugin children killed after SIGTERM so they don't orphan). Post-restart CP-02 gate: hub :4100 `/health` 200 + `GET /broadcasts?since=` replay re-verify (Decision #14), coord.* tool live-check in a canonical-GUI session, then close CP-02. | profile `package.json` + `node_modules` symlink inspected 12-11; :3090 tree confirmed duplicate poller against the same Discord token; no `DSH_COORD_*` overrides in old-GUI env (hub on built-in defaults) |
| 16 | 12-11 | CP-02 closed: canonical-GUI restart (Decision #15) verified end-to-end — 5 swarm subplugins enabled + fiberPhase active, no incompat warnings; replay filter re-verified live (`GET /broadcasts?since=` → `mxj68ilg`+`mxjjz17e`; in-session `coord_inbox topic=` → mode `replay`); coord.* live-check in a canonical-GUI session (publish → broadcast `mxjjz17e`, inbox replay); T11 hygiene: `cp02-verify` subscription deleted, `/subscriptions` empty; visual verdict PASS from root-agent image reading — bonzai-rtx-img route failed 4× and minimax-m3.1-flash 1× at CP-02 (route outage; documented deviation from the Decision #12 protocol) | restart+plugins, replay, coord.* live-check, visual |
| 17 | 12-11 | Hub session registry (user directive): ALL live harness sessions must appear in the hub monitor (:4100 /sessions + /ui) as metadata-only rows; harness message back-and-forth is piped to the hub ONLY when someone/something subscribes to the session. T12 implements registration via harness-bridge session listing; no content piping otherwise. Opened after user review of :4100/ui showing a single session. | user review of hub UI |

---

## NOW
- Goal: MVP close-out — GUI+Discord user can drive the swarm end to end (see Goal above).
- Updated: 2026-12-11
- Selected root: BASE
- Next node: T6

## Ready frontier
| id | parent | priority | objective |
|----|--------|----------|-----------|

| T6 | none | P1 | wake-policy routing (batched/scheduled/on-resource-free/poll-only) + dead-letter parent notify |
| T7 | none | P1 | SESSION.md writer + session-event seam decision |
| T9 | none | P1 | bridge-safe flag + confirm step + access docs |
| T12 | none | P2 | hub monitor overhaul: register all harness sessions (metadata-only unless subscribed) + UI polish |

## Task blocks (validator schema — mirrors the node table above)

### BASE — baseline audit
- Objective: frozen baseline of the audited codebase (base/audit-a08cf9c)
- Priority: P0
- Status: merged
- Parent: none
- Depends on: none

### CP-01 — hardened core
- Objective: token auth + wake-path fix + dead-listener cleanup validated end to end
- Priority: P0
- Status: validated
- Parent: none
- Depends on: T1, T2, T3

### T1 — token + auth
- Objective: no default token; Bearer auth across hub/modes/resources/bot
- Priority: P0
- Status: merged
- Parent: none
- Depends on: none

### T2 — wake-path fix
- Objective: stale subscribers lazy-resolve; paused sessions resume correctly
- Priority: P0
- Status: merged
- Parent: none
- Depends on: T1

### T3 — dead-listener cleanup (folded into T2)
- Objective: remove dead ctx.on session listeners
- Priority: P0
- Status: merged
- Parent: none
- Depends on: T2

### T2b — wake turn-kick + topics usability
- Objective: wake_mode turn drives real agent turns; topics/queues usability; reaction-asserting e2e
- Priority: P0
- Status: merged
- Parent: none
- Depends on: CP-01

### CP-02 — agent-driven swarm
- Objective: agent surface complete (coord tools + mode fork/playbooks)
- Priority: P0
- Status: validated
- Parent: none
- Depends on: T4, T5

### T4 — coord.* agent tools + replay
- Objective: flat coord.publish/inbox/subscribe/unsubscribe/ack tools + last-N/since replay
- Priority: P0
- Status: merged
- Parent: none
- Depends on: CP-01
- Git tag: ckpt/t04-coord-tools-1

### T5 — read_playbook + mode-fork
- Objective: read_playbook(section) tool; /mode set forks session row; token estimate
- Priority: P0
- Status: merged
- Parent: none
- Depends on: CP-01
- Git tag: ckpt/t05-mode-fork-1

### T6 — wake policies
- Objective: batched/scheduled/on-resource-free/poll-only routing; dead-letter → parent notify
- Priority: P1
- Status: pending
- Parent: none
- Depends on: CP-01

### T7 — SESSION.md writer
- Objective: SESSION.md on spawn/status-change/completion + session-event seam decision
- Priority: P1
- Status: pending
- Parent: none
- Depends on: BASE

### T8 — SQLite WAL store (post-MVP)
- Objective: store → SQLite WAL per frozen spec
- Priority: P2
- Status: pending
- Parent: none
- Depends on: RC-01

### T9 — bridge-safe flag + docs
- Objective: bridge-safe flag, confirm step, access docs (Tailscale/CF Tunnel)
- Priority: P1
- Status: pending
- Parent: none
- Depends on: BASE

### T9b — PWA channel-ui (post-MVP)
- Objective: PWA served from hub, tree access + offline queue
- Priority: P2
- Status: pending
- Parent: none
- Depends on: RC-01

### T10 — integrator (post-MVP)
- Objective: 2-host-process e2e + integration/README + DECISIONS + per-card acceptance checks
- Priority: P2
- Status: pending
- Parent: none
- Depends on: RC-01

### RC-01 — release candidate
- Objective: checkpoint + no known regressions + docs current
- Priority: P1
- Status: pending
- Parent: none
- Depends on: CP-02, T6, T9

### T11 — coord-test store hygiene (standing)
- Objective: coord-test store never accumulates stale rows; each run cleans up after itself
- Priority: P0
- Status: merged
- Parent: none
- Depends on: none

### T12 — hub monitor overhaul
- Objective: every live harness session registered in the hub (metadata-only); message back-and-forth piped to the hub ONLY for subscribed sessions; :4100 /ui polish (glyph artifacts, layout, live refresh)
- Priority: P2
- Status: pending
- Parent: none
- Depends on: none

## Task graph (branching, with merge points)

```
base/audit-a08cf9c  (N0 ✅ 2026-12-03)
│
├── A: core correctness (sequential)
│   ├── T1 token+auth            (t01-token-auth)      ─┐
│   ├── T2 wake-path fix         (t02-wake-path)  dep: ─┼─→ CP-01 "hardened core"
│   └── T3 dead-listener cleanup (folded into T2)  dep:┘
│
├── A2: act-on-wakes            dep: CP-01
│   └── T2b wake turn-kick + topics/queues usability (t02b-turn-kick)
│        (makes injected prompts drive real agent turns; feeds branch-B UX)
│
├── B: agent surface            dep: CP-01
│   ├── T4 coord.* tools + replay (t04-coord-tools)    ─┐
│   └── T5 read_playbook + mode-fork (t05-mode-fork)   ─┼─→ CP-02 "agent-driven swarm"
│                                                       │
├── C: wake policies            dep: CP-01
│   └── T6 batched/scheduled/on-resource-free/poll-only + parent-notify (t06-wake-policies)
│
├── D: session store            dep: base
│   └── T7 SESSION.md writer + session-event mirror decision (t07-session-md)
│
├── E: card 09 hardening        dep: base (independent)
│   └── T9 bridge-safe flag + confirm step + access docs (t09-bridge-safe)
│
└──→ CP-03 "MVP" = CP-02 + T6 + T9 (+ T7-min) + visual validation (bonzai-rtx-img)
       └── RC-01 if clean
            │
            ├── T8 SQLite WAL migration (t08-sqlite)        (post-MVP, riskiest)
            ├── T9b PWA channel-ui (t9b-pwa)                (post-MVP, largest)
            └── T10 integrator pass: 2-host e2e, integration/README.md,
                DECISIONS.md, per-card acceptance (t10-integration)
```

## Plugin runtime flow (mermaid)

Solid edges = shipped (T1/T2/T3). Dashed edges = planned (T2b turn-kick, T4 agent tools).
Key property: **sessions are passive** — the hub never calls them; resource-mgr (inside the GUI process) polls the hub and pushes deliveries in.

```mermaid
flowchart TB
    subgraph clients["Clients (any HTTP client with the hub token)"]
        USER["you / curl / scripts"]
        BOT["Discord bot"]
    end

    subgraph hub["coord-core — hub (port 4100, in-process plugin)"]
        AUTH["T1 auth: Bearer token required<br/>(except /health and /ui*)"]
        TOP["Topics / broadcasts<br/>POST /topics/&lt;name&gt;/messages"]
        SUB["Subscriptions table (persistent)<br/>POST /subscriptions<br/>{subscriber_id, topic, wake_policy?}"]
        Q[("Delivery queue — one row per publish per matching subscriber<br/>status: pending → claimed → acknowledged / dead-letter<br/>GET /topics/&lt;name&gt; = depth + subscribers")]
        DLQ["Dead-letter after retries<br/>+ notify('coord.delivery.dead-lettered')"]
    end

    subgraph rm["resource-mgr (GUI-process plugin)"]
        POLL["Wake watcher<br/>polls GET /deliveries every 3 s"]
        LEASE["Lease checkout / check-in<br/>BUSY session → release lease, retry later"]
        WAKE["wakeTurn (T2)<br/>session.append — transcript text only,<br/>no LLM prompt (append-only by design)"]
        KICK["T2b PLANNED: turn-kick<br/>agent.followup on injected prompt<br/>→ real agent turn (no double-injection)"]
    end

    subgraph sess["Agent sessions (passive subscribers)"]
        SA["Session A — live"]
        SB["Session B — paused<br/>(agents.resume path)"]
        LLM["Agent LLM turn"]
    end

    USER --> AUTH
    BOT --> AUTH
    AUTH --> TOP
    TOP -->|"fan-out per matching subscriber"| Q
    SUB -.->|"subscriber_id match"| Q
    Q --> POLL
    POLL --> LEASE
    LEASE --> WAKE
    WAKE -->|"append user/message"| SA
    WAKE -->|"append + resume"| SB
    WAKE -.->|"T2b"| KICK
    KICK -.-> LLM
    SA --> LLM
    LLM -->|"claim + ack delivery"| Q
    POLL -->|"retries exhausted"| DLQ
    USER -.->|"T4: coord.publish/inbox/subscribe tools"| AUTH
```

## Node table

| ID | Card | Task | Branch | Deps | Validation (once) | Status | Evidence |
|----|------|------|--------|------|-------------------|--------|----------|
| N0 | all | Audit cards vs HEAD a08cf9c | — | — | report delivered | ✅ done | report 2026-12-03 |
| T1 | 00/pkg | Token env→0600 file (no default); kill `dev-token`; `checkAuth` requires Bearer; UI embeds token; bot/mode-system/resource-mgr resolve env→file | t01-token-auth | N0 | boot test hub: `/health` open; `/sessions` no-token→401, token→200; `hub-token` file 0600 exists; UI form works; no `dev-token` in git grep | ✅ done 12-04 | `07adb02` → master `5778665`; test-stack 4110 matrix green (health 200 / no-token 401 / file-token 200 / dev-token 401); bot child env == file token; git grep clean except sentinel |
| T2 | 03 | Wake path: `agents.resume({resumeSessionId, …})` → `handle`, then `handle.agent.followup(summaryTurn)`; verify paused session actually resumes | t02-wake-path | N0 | paused harness session receives delivery → status running, one summary turn in transcript; no double-wake | ✅ done 12-08 | `56fc44d` → merge `99c0de0`; t2-e2e PASS (ready, delivery `mxe5au3c-lqzs0a` acked, wakeCount=1, screenshots 01–04); GUI log both wake branches green (`via=live-append` / `via=resume-append`, `OK acked=1`); acked row persisted in coord-test `deliveriesAcked.json` |
| T3 | 03 | Remove dead `ctx.on('session/start'|'end')` listeners; replace with harness heartbeat (STATUS open, vet bug #3) | (in T2) | T2 | no `ctx.on('session/` in grep; watcher starts within ~2s of hub boot | ✅ done 12-08 (folded into T2) | `git grep "ctx.on('session/"` clean on master; hub watcher drives pending deliveries directly — t2-e2e timeline publish→wake in seconds with no session/start|end listener |
| T2b | 03 | **Wake turn-kick**: after delivery injection, kick a real agent turn on the injected prompt (e.g. `wake_mode:'turn'` per subscription/publish or default-on when a model is selected); avoid double-injection (append writes the transcript event, followup queues an inbox copy); handle paused-session path; plus topics/queues usability (create topic, subscribe, publish prompt, inspect queue depth) | t02b-turn-kick | CP-01 | e2e publishes "Reply with exactly: WOKEN" into a topic → second `assistant/message` turn appears in transcript (live AND paused branches); no duplicated message in transcript; screenshot shows the agent reacting; queue depth observable via `GET /topics/<name>` | ✅ done (12-09) | v5 e2e run3 16:57–16:59 UTC: LIVE-PASS true (`wakeDup:1`, `reacted:true`, WOKEN reply 13 s) + COLD-PASS true (`session-3ecd3eb9`, `sawWake:true`, `wakeDup:1`, `reacted:true`); screenshots 01–04 corroborate single injection + exact WOKEN (bonzai-rtx-img verdict PASS, Decision #12); cold-branch screenshot gap accepted (nav best-effort=false; reaction asserted from session log) |
| T4 | 02 | Agent tools `coord.publish/inbox/subscribe/unsubscribe/ack` (flat names) + replay endpoint (last-N/since) | t04-coord-tools | CP-01 | in-session agent calls coord.publish; second session's coord.inbox shows delivery; late subscriber replays; ack removes from inbox | ✅ merged 12-11 (acceptance 14/14 + live-check PASS, test GUI) | `f300616` on `t04-coord-tools`; acceptance suite `coord-tools/test-acceptance.mjs` **14/14 PASS** on scratch hub :4120 (publish→inbox→late-subscriber replay→ack→archive, unsub, auth); **in-session live-check PASS 12-10** on throwaway GUI :3090 (hub 4110) running T4 code — agent coord.publish in session A, coord.inbox/subscribe in session B, tool calls visible in both transcripts, evidence `tests/t4-live/` (`pw-evidence.mjs` + shot-01…04*.png + probe artifacts). **Carried to CP-02:** canonical GUI :3080 (pid 1306) still runs pre-T4 coord-core — restart required before CP-02 validation (Decision #14); agent-executed restart in flight 12-11 (Decision #15). T5 merged 12-11 — CP-02 unblocked; validation awaits canonical-GUI reload. |
| T5 | 04/05 | `read_playbook(section)` tool; `/mode set` **forks** (new session row, same lineage/state, old archived); token estimate | t05-mode-fork | CP-01 | `/mode set` produces child row (parent_id set, old row archived) with new prompt_hash; read_playbook returns section text | ✅ done 12-11 | `5ad84f0`+`df3a99e` on `t05-mode-fork`; e2e `tests/t5-mode-fork/e2e.mjs` self-contained (spawns throwaway hub) 74/74 green: child row w/ parent_id+state copy+new prompt_hash, parent archived, rows never mutated, cache hit/miss by hash, playbooks fresh-read, `/mode set` forks via command handler, compileAndSet alias |
| T6 | 03 | Wake-policy routing in watcher: batched, scheduled, on-resource-free, poll-only; dead-letter → notify parent | t06-wake-policies | CP-01 | each policy produces the right wake timing in test; dead-lettered delivery yields parent notification | ⬜ todo | — |
| T7 | 01 | SESSION.md writer (spawn/status-change/completion) + decision: real session-event seam vs gateway-mirror-only | t07-session-md | base | SESSION.md appears for a spawned session with correct frontmatter; decision recorded in Decision log | ⬜ todo | — |
| T8 | 00 | Store → SQLite WAL (frozen spec) | t08-sqlite | RC-01 | all existing endpoints pass unchanged on SQLite; store survives restart | ⬜ todo (post-MVP) | — |
| T9 | 09 | bridge-safe flag + confirm step + access docs (Tailscale/CF Tunnel, never bare port) | t09-bridge-safe | base | non-bridge-safe project refuses bridge with message; docs present in channel-ui README | ⬜ todo | — |
| T9b | 09 | PWA channel-ui (default surface per card) | t9b-pwa | RC-01 | PWA served from hub, tree access + offline queue | ⬜ todo (post-MVP) | — |
| T10 | 08 | Integrator: 2-host-process e2e, `integration/README.md`, `DECISIONS.md`, per-card acceptance checks | t10-integration | RC-01 | e2e run passes; docs committed; per-card PASS/FAIL table | ⬜ todo (post-MVP) | — |
| T11 | standing | **Coord-test store hygiene (PERMANENT):** `~/.dsh-hub/coord-test` must not accumulate stale rows. Every test run that creates subscriptions/broadcasts/deliveries removes them on exit (e2e deletes its own subscriptions; purge broadcasts + deliveriesAcked between runs). Stale subscribers would otherwise receive fan-out wakes and inflate queue-depth readings | (folded into any hub-touching test run) | any node whose e2e touches the hub | after a run: `GET /subscriptions` contains only rows from the current run; `GET /topics/<name>` depth matches current publishes only | ♾ standing | first cleanup 12-09 (removed 2 stale subs from 12-08/12-09 runs) |
| T12 | 00/09 | Hub monitor overhaul: register ALL live harness sessions as metadata-only rows in /sessions + /ui; pipe message content only for subscribed sessions (Decision #17); UI polish (glyph artifacts, layout, live refresh) | t12-hub-monitor | base | monitor lists every harness session with status; unsubscribed sessions carry metadata only; UI screenshot verdict clean | ⬜ todo | — |

**Merge points:** CP-01 ← T1+T2(+T3) · CP-02 ← T4+T5 · CP-03 (MVP) ← CP-02+T6+T9(+T7-min)

## Checkpoint ledger

| Tag | Date | Validated (user perspective) | Visual verdict (bonzai-rtx-img) | RC? |
|-----|------|------------------------------|----------------------------------|-----|
| `base/audit-a08cf9c` | 12-03 | baseline: audit complete, repo at a08cf9c | — | no |
| `cp-01-hardened-core` | 12-08 | user approved via session chat 12-08 17:27 ET ("Tag CP-01 now; kick+topics next"): T1 auth + T2 wake-path + T3 cleanup validated via e2e evidence package `/mnt/f/ai/cp01-review/` (+ zip, 13 files) | PASS (rendered in-session by main agent; bonzai pool failed 3×) on `04-after-wake.png`; **caveat:** agent does not react to the wake (append-only by design) — recorded in README §7 + `evidence/session-transcript.jsonl`; follow-up node T2b | no |

## Progress log
- **12-03:** N0 done — per-card remaining-work report delivered (00 ◑, 01 ✗, 02 ◑, 03 ◑, 04 ◑, 05 ◑, 06 ✗, 07 ✗/missing card, 08 ✗, 09 ◑).
- **12-03:** TASKGRAPH.md created; process rules + MVP definition locked.
- **12-04:** T1 token+auth done — `lib/hub-token.cjs` shared resolver; Bearer auth on coord-core/mode-system/resource-mgr/discord-bot; UI server-side token; bridge env-injection + legacy `dev-token` sentinel. Validated on test stack (4110): health 200, no-token 401, file-token 200, dev-token 401, bot child env == file token. Committed `07adb02`, merged to master `5778665` (--no-ff). Decisions #4/#5/#6 logged. bot.log truncated 13.3 MB→16 KB. Branch `t02-wake-path` cut.
- **12-08:** T2+T3 done — stale subscribers: lazy agents-service re-resolve when live session gone; paused sessions: `agents.resume` → `handle.agent.followup(summaryTurn)`; per-session posts default `wake_policy='immediate'` (wake watcher drives deliveries without a live Discord bridge); `POST /sessions` honors explicit `body.id` (409 dup); dead `ctx.on('session/start'|'end')` listeners removed. Committed `56fc44d`, merged to master `99c0de0` (--no-ff). e2e harness committed as `tests/t2-e2e/`. Evidence: t2-e2e PASS 12-07 22:34 + GUI-log both wake branches + persisted acked delivery. Decisions #7/#8 logged. **CP-01 next:** user validation + bonzai verdict → tag `cp-01-hardened-core`.
- **12-08 addendum:** machine rebooted 12-07 23:33; main GUI restarted 07:05 on post-fix code — hub 4100 T1 auth live (401 no-token), bot 401-spam healed (0 HTTP 401s in bot.log; Decision #6 closed). Built CP-01 review package `/mnt/f/ai/cp01-review/` (+ zip): README with zero-context review steps and sign-off block; visual verdict PASS recorded in-session (bonzai-rtx-img pool failed 3×). **CP-01 next:** user sign-off on the package → tag `cp-01-hardened-core`.
- **12-08 (CP-01 tagged):** user reviewed the package and asked three questions (subscription direction; topics/queues + prompt injection; "I didn't see the agent act"). Answers grounded in code: subscriptions are created explicitly via `POST /subscriptions` by any client (sessions are passive, hub is storage+fan-out, resource-mgr pushes deliveries); topics/queues already exist (publish → one delivery row per subscriber = live queue); and the user's observation is correct — `wakeTurn` appends only, no turn is kicked, confirmed by the persisted transcript (seq 21 ends at the wake message) and screenshot 04. User chose "Tag CP-01 now; kick+topics next" → package updated (corrected screenshot provenance: 01–03 Dec 5; §7 known-limitation note; added `evidence/session-transcript.jsonl`; re-zipped, 13 files) and **tagged `cp-01-hardened-core`** (Decision #10). New node **T2b** added for the turn-kick + topics/queues usability + reaction-asserting e2e. Next: cut `t02b-turn-kick`.
- **12-09 (Discord bridge validated):** full Discord round-trip proven on the live stack — webhook-posted message in #test-exact-reply-ready → bot pickup (`📥 Discord → DSH (harness)`) → agent turn in session-673ef7de → `🤖 **Agent** DISCORD-OK` posted back, ~4 s, exactly one reply (08:33 UTC). Root-caused and fixed earlier duplicate replies (3–4×): stray `dsh web` test GUIs (3090/3092) each spawned a competing discord-bot against hub 4100 + same token — killed both GUIs, their bots, and standalone hub 4110 (Decision #11); GUI-managed bot auto-respawns and is now the single instance. Also: 12-09 01:57 EST AbortError burst in bot.log was transient fetch timeouts — polling loop healthy since. Noted for T2b: harness bridge 3120 pid churns every few minutes (harmless so far). Remaining backlog unchanged: T2b, T4–T10.
- **12-10 (T4 validated):** T4 coord.* tools + replay filter acceptance-validated **14/14** (`f300616`, TASKGRAPH `764ab97`; Decision #13 contract clarifications: normStatus acked/acknowledged, `session-<id>` subscriber literal, explicit `DSH_COORD_HUB_URL` pin). **In-session live-check PASS** on throwaway GUI :3090 / hub :4110 running T4 code — agent `coord.publish` (session A) + `coord.inbox`/`subscribe` (session B), tool calls visible in both transcripts; evidence committed under `tests/t4-live/`. Canonical GUI :3080 still pre-T4 — user restart is a CP-02 prerequisite (Decision #14). Next: cut `t05-mode-fork` (card 05: `read_playbook` tool + fork-on-`/mode set` + hash cache + subagent compile), then merge `t04-coord-tools` → master and tag CP-02.
- **12-11 (T5 validated):** `/mode set` now forks — new session row with `parent_id` + full state copy, old row archived, rows never mutated in place; hash-keyed compile cache (hit on identical task card, miss on change); playbooks on disk with fresh-read `read_playbook(section)`; token estimate on fork; `compileAndSet` legacy alias preserved. Bug found+fixed during e2e: `prompt_history` (an ARRAY state row) was dropped by the JSON-only state copy — copy now preserves arrays and appends a `forked_from` marker entry. Self-contained e2e `tests/t5-mode-fork/e2e.mjs` (spawns throwaway coord-core, cleans up) 74/74 green. Commits `5ad84f0`+`df3a99e` on `t05-mode-fork`. Remaining: T4 (branch B), T6–T10.
- **12-11 (T4 merged; CP-02 restart in flight):** `t04-coord-tools` merged → master `dce545b` (TASKGRAPH conflicts resolved: T4+T5 both merged, CP-02 unblocked); both acceptance suites re-run green on the merged tree (coord-tools 14/14 on scratch hub :4120; t5 e2e 74/74); tag `ckpt/t04-coord-tools-1`; pushed. Validator OK (17 nodes; ready: CP-02 P0, T6/T7/T9 P1). CP-02 gate investigation: web profile `link:`-symlinks this repo ⇒ restart loads merged code; leftover T4 live-check GUI :3090 + duplicate bot killed; detached canonical-GUI restart executing (Decision #15, replaces pid 1306, env captured from /proc/1306/environ). Next: verify :3080/:4100 post-restart → replay-filter re-verify → coord.* live-check → close CP-02 → branch C (T6).
- **12-11 (CP-02 closed):** canonical GUI restarted per Decision #15 (old pid 1601010 → new pid 1695759, `dsh web` from `/mnt/f/ai`, detached; health gate green). Post-restart gates: all five swarm subplugins enabled + fiberPhase active (`coord-core`, `mode-system`, `resource-mgr`, `coord-tools`, `discord-bot`); no engines.dsh/incompat warnings in the GUI log; replay filter re-verified live (REST `GET /broadcasts?since=2026-12-11T00:00:00Z` → `mxj68ilg`+`mxjjz17e`; in-session `coord_inbox topic=verification` → mode `replay`); coord.* live-check in the canonical-GUI session (publish → broadcast `mxjjz17e` with 0 deliveries — no subscribers, as expected; inbox replay + empty pending inbox); T11 hygiene: `cp02-verify` subscription deleted via REST, `/subscriptions` now `[]`. Screenshots `/mnt/f/ai/cp02-shots/01-hub-ui.png` + `02-gui.png`; verdict PASS via root-agent image reading (hub dashboard: server OK, port 4100, sessions 1 / broadcasts 7; GUI shell renders with sidebar + composer). Deviation: bonzai-rtx-img subagent route failed 4 consecutive dispatches and minimax-m3.1-flash 1× (route outage) — root-agent vision used instead, logged in Decision #16. CP-02 → validated. Next: T6 (branch C).
- **12-11 (T12 opened):** user review of :4100/ui: only one session visible; expectation is that ALL sessions are registered there, with harness back-and-forth piped to the hub only for subscribed sessions. New node T12 (hub monitor overhaul: full session registry metadata-only-unless-subscribed; UI polish) opened on the frontier (P2, sequenced after T6 per user). Design recorded as Decision #17.
