# Tests & probes

An ad-hoc **probe / integration / UI** harness — not a jest/vitest runner. The scripts hit a
**running hub** (and, for some, the gateway + Discord bot) and print or screenshot results.

> See [`../docs/STATUS.md`](../docs/STATUS.md) for what is actually **verified** and which
> claims were retracted. This directory is the source of that evidence.

## The key probe: delivery retry + dead-letter

- **`busy-probe.js`** — drives a subscriber session into the *busy* state so the hub's delivery
  engine can't deliver, and lets it run until the delivery is **dead-lettered**. This is the
  evidence behind the delivery-engine verification in
  [`../docs/STATUS.md`](../docs/STATUS.md) (see also `../docs/ARCHITECTURE.md`, "The message
  delivery engine"). Captured output lives at `/mnt/f/ai/probe-busy.txt` and
  `/mnt/f/ai/hubdb-demo/deliveriesAcked.json`.

## Integration / functionality

| Script | What it exercises |
|--------|-------------------|
| `functional-integration-test.js` | End-to-end hub flows (sessions, subscriptions, deliveries). |
| `comprehensive-functionality-test.js` | Broad sweep of hub features. |
| `broadcast-test.js` / `broadcasting-verification.js` | Broadcast → subscriber fan-out. |
| `mode-system-test.js` | Mode CRUD + prompt compilation via the hub. |
| `cross-client-prompt.js` | Prompt behavior across clients/sessions. |
| `test-api-direct.js` | Raw hub REST API calls. |
| `run-tests.js` | Runs the general test batch. |

## Discord

| Script | What it exercises |
|--------|-------------------|
| `discord-integration.test.js` | Full Discord bot integration (hub-store + harness layers). |
| `discord-test-runner.js` | Orchestrates the Discord test run. |
| `run-discord-tests.sh` | Shell entry point. |
| `hub-ui-server.js` | A small helper hub/UI server for UI tests. |

These need the **Discord bot running** against a real guild, plus a live hub.

## UI (Playwright)

`test-playwright-ui.js`, `playwright-integration.js`, `playwright-e2e-demo.js`,
`playwright-demo.js` — drive the hub's HTML dashboard in a headless browser and write screenshots
to [`screenshots/`](screenshots/). (The `dsh-plugin-creator` skill covers isolated
`dsh web` Playwright verification for plugin work.)

## Auto-start / demos

`demo-auto-start.js`, `auto-start-demo.js`, `verify-auto-start.sh`, `verify-plugins.sh` —
demonstrate and check the plugin autostart path (see
[`../docs/BOOTING.md`](../docs/BOOTING.md)).

## Test-only env vars

The scripts accept their own knobs (`DSH_HUB_PORT`/`DSH_HUB_TOKEN` legacy aliases,
`DSH_PROFILE`, `DSH_PORT`, `DSH_BASE`, `DSH_DEADLINE_MS`, `PROBE_TIMEOUT_MS`,
`SCREENSHOT_DIR`, `TARGET_SESSION`, etc.). Full list with defaults:
[`../docs/ENV.md`](../docs/ENV.md#test-only-variables).

## Output / artifacts

- [`screenshots/`](screenshots/) — UI captures.
- [`reports/`](reports/) and [`results/`](results/) — structured test output.
- `comprehensive-test-report.json`, `gui-visible-36.json` — sample reports.
- `TEST-SUMMARY.md`, `TESTING-GUIDE.md`, `USAGE.md` — older prose write-ups (historical; prefer
  the `docs/` set).

## Safety

Tests are non-destructive and run against isolated profiles/ports, so the main DSH instance is
never disturbed.
