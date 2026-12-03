# TASKGRAPH — dsh-agent-swarm spec close-out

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

### Current state snapshot (update each round)
- **Done:** N0 audit of all cards vs HEAD `a08cf9c` (report delivered 2026-12-03).
- **Working on:** T1 token+auth (branch `t01-token-auth`).
- **Next after T1:** T2 wake-path fix (branch `t02-wake-path`), then merge both → **CP-01 "hardened core"**.
- **Test stack state:** GUI 3090 boot still running from 2026-12-03 verification (token `UX0OZg681JauZclAhLNNMJVBd6UdYV_36a_-ADC3mjs`); will be torn down + rebooted with new code for T1 validation.

### Decision log
| # | Date | Decision | Why |
|---|------|----------|-----|
| 1 | 12-03 | `web-test` profile switches from `github:#a08cf9c` pin to `link:` install during iteration; SHA re-verified at each checkpoint | fast dev loop; keeps G1 proof at checkpoints |
| 2 | 12-03 | Token rule (frozen): `DSH_COORD_HUB_TOKEN` env → else 0600 `<hub-data>/hub-token` file, generated random; **no default, no .env committed value** | REQUIREMENTS.md frozen rule; STATUS open #1/#2 |
| 3 | 12-03 | `/health` + GET `/ui*` stay token-free; everything else requires Bearer | frozen spec; UI page embeds its token server-side |

---

## Task graph (branching, with merge points)

```
base/audit-a08cf9c  (N0 ✅ 2026-12-03)
│
├── A: core correctness (sequential)
│   ├── T1 token+auth            (t01-token-auth)      ─┐
│   ├── T2 wake-path fix         (t02-wake-path)  dep: ─┼─→ CP-01 "hardened core"
│   └── T3 dead-listener cleanup (folded into T2)  dep:┘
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

## Node table

| ID | Card | Task | Branch | Deps | Validation (once) | Status | Evidence |
|----|------|------|--------|------|-------------------|--------|----------|
| N0 | all | Audit cards vs HEAD a08cf9c | — | — | report delivered | ✅ done | report 2026-12-03 |
| T1 | 00/pkg | Token env→0600 file (no default); kill `dev-token`; `checkAuth` requires Bearer; UI embeds token; bot/mode-system/resource-mgr resolve env→file | t01-token-auth | N0 | boot test hub: `/health` open; `/sessions` no-token→401, token→200; `hub-token` file 0600 exists; UI form works; no `dev-token` in git grep | 🔨 doing | — |
| T2 | 03 | Wake path: `agents.resume({resumeSessionId, …})` → `handle`, then `handle.agent.followup(summaryTurn)`; verify paused session actually resumes | t02-wake-path | N0 | paused harness session receives delivery → status running, one summary turn in transcript; no double-wake | ⬜ todo | — |
| T3 | 03 | Remove dead `ctx.on('session/start'|'end')` listeners; replace with harness heartbeat (STATUS open, vet bug #3) | (in T2) | T2 | no `ctx.on('session/` in grep; watcher starts within ~2s of hub boot | ⬜ todo | — |
| T4 | 02 | Agent tools `coord.publish/inbox/subscribe/unsubscribe/ack` (flat names) + replay endpoint (last-N/since) | t04-coord-tools | CP-01 | in-session agent calls coord.publish; second session's coord.inbox shows delivery; late subscriber replays; ack removes from inbox | ⬜ todo | — |
| T5 | 04/05 | `read_playbook(section)` tool; `/mode set` **forks** (new session row, same lineage/state, old archived); token estimate | t05-mode-fork | CP-01 | `/mode set` produces child row (parent_id set, old row archived) with new prompt_hash; read_playbook returns section text | ⬜ todo | — |
| T6 | 03 | Wake-policy routing in watcher: batched, scheduled, on-resource-free, poll-only; dead-letter → notify parent | t06-wake-policies | CP-01 | each policy produces the right wake timing in test; dead-lettered delivery yields parent notification | ⬜ todo | — |
| T7 | 01 | SESSION.md writer (spawn/status-change/completion) + decision: real session-event seam vs gateway-mirror-only | t07-session-md | base | SESSION.md appears for a spawned session with correct frontmatter; decision recorded in Decision log | ⬜ todo | — |
| T8 | 00 | Store → SQLite WAL (frozen spec) | t08-sqlite | RC-01 | all existing endpoints pass unchanged on SQLite; store survives restart | ⬜ todo (post-MVP) | — |
| T9 | 09 | bridge-safe flag + confirm step + access docs (Tailscale/CF Tunnel, never bare port) | t09-bridge-safe | base | non-bridge-safe project refuses bridge with message; docs present in channel-ui README | ⬜ todo | — |
| T9b | 09 | PWA channel-ui (default surface per card) | t9b-pwa | RC-01 | PWA served from hub, tree access + offline queue | ⬜ todo (post-MVP) | — |
| T10 | 08 | Integrator: 2-host-process e2e, `integration/README.md`, `DECISIONS.md`, per-card acceptance checks | t10-integration | RC-01 | e2e run passes; docs committed; per-card PASS/FAIL table | ⬜ todo (post-MVP) | — |

**Merge points:** CP-01 ← T1+T2(+T3) · CP-02 ← T4+T5 · CP-03 (MVP) ← CP-02+T6+T9(+T7-min)

## Checkpoint ledger

| Tag | Date | Validated (user perspective) | Visual verdict (bonzai-rtx-img) | RC? |
|-----|------|------------------------------|----------------------------------|-----|
| `base/audit-a08cf9c` | 12-03 | baseline: audit complete, repo at a08cf9c | — | no |

## Progress log
- **12-03:** N0 done — per-card remaining-work report delivered (00 ◑, 01 ✗, 02 ◑, 03 ◑, 04 ◑, 05 ◑, 06 ✗, 07 ✗/missing card, 08 ✗, 09 ◑).
- **12-03:** TASKGRAPH.md created; process rules + MVP definition locked.
