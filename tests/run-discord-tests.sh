#!/usr/bin/env bash
# Run the REAL Discord ↔ DSH integration test suite end-to-end.
#
# Prerequisites this script enforces:
#   1. Coord hub reachable at $DSH_COORD_HUB_URL (started here if down)
#   2. Discord bridge process running (checked; started here if missing)
#   3. Guild in a sane state (verified live by the test client)
# Then it executes tests/discord-integration.test.js, which:
#   - creates real sessions via the hub REST API
#   - creates real Discord channels via the bridge (live sync)
#   - asserts every DISCORD-TESTING.md case with live Discord + hub data
#   - captures real Playwright screenshots of live state (tests/screenshots/)
#   - writes tests/screenshots/test-report.json
# Exit code: 0 = all tests passed, 1 = any failure, 2 = environment problem.

set -uo pipefail

PLUGIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PLUGIN_ROOT"

# --- Config (env-overridable) -------------------------------------------------
export DSH_COORD_HUB_URL="${DSH_COORD_HUB_URL:-http://127.0.0.1:4100}"
# Hub token resolved from env DSH_COORD_HUB_TOKEN or the hub-token file (no default)
export DISCORD_GUILD_ID="${DISCORD_GUILD_ID:-1567802724874059926}"
export DISCORD_CHANNEL_CATEGORY_ID="${DISCORD_CHANNEL_CATEGORY_ID:-1567802725704409159}"
[ -n "${DISCORD_TOKEN:-}" ] || { echo "ERROR: DISCORD_TOKEN not set" >&2; exit 2; }

log() { echo "[runner] $*"; }

# --- 1. Hub health ------------------------------------------------------------
hub_ok() { curl -sf "$DSH_COORD_HUB_URL/api/health" >/dev/null 2>&1; }
if hub_ok; then
  log "Hub is up: $(curl -s "$DSH_COORD_HUB_URL/api/health")"
else
  log "Hub is down — starting it..."
  # NB: the `&` must apply to the nohup command alone, not the `cd && nohup`
  # list — otherwise a lingering bash wrapper keeps the runner's stdout pipe
  # open and this script never returns.
  ( cd "$PLUGIN_ROOT/coord-core"
    nohup node index.js >> "$PLUGIN_ROOT/hub.log" 2>&1 &
    echo $! > "$PLUGIN_ROOT/.hub.pid" )
  for i in $(seq 1 30); do hub_ok && break; sleep 1; done
  hub_ok || { echo "ERROR: hub failed to start" >&2; exit 2; }
  log "Hub started: $(curl -s "$DSH_COORD_HUB_URL/api/health")"
fi

# --- 2. Bot process (with readiness gate) ---------------------------------------
bot_ok() { pgrep -f "node discord-bot\.js" >/dev/null 2>&1; }
BOT_LOG="$PLUGIN_ROOT/channel-ui/discord/bot.log"

# A live bot can still be stale: after a hub restart its polling may be wedged
# in ECONNREFUSED/ETIMEDOUT, or its gateway may have flapped. If the log was
# written recently and its tail shows polling/gateway errors, restart the bot
# so the bridge is healthy before the first test.
# NB: use `grep -Ec` (count mode) here, not `grep -q`. This WSL's `tail`
# (Rust/uutils) PANICS with rc=134 on SIGPIPE, and an early-exiting `grep -q`
# under `set -o pipefail` triggers that panic. Count mode consumes all input.
bot_needs_restart=0
if [ -f "$BOT_LOG" ]; then
  log_age=$(( $(date +%s) - $(stat -c %Y "$BOT_LOG") ))
  if [ "$log_age" -lt 300 ]; then
    err_count=$(tail -400 "$BOT_LOG" | grep -Ec 'Polling error|ETIMEDOUT|ECONNREFUSED' || true)
    if [ "${err_count:-0}" -ge 1 ]; then
      log "Bridge has recent polling errors in bot.log — restarting it..."
      bot_needs_restart=1
    fi
  fi
fi

if [ "$bot_needs_restart" -eq 1 ]; then
  pkill -f "node discord-bot\.js" 2>/dev/null
  sleep 2
fi
if bot_ok && [ "$bot_needs_restart" -eq 0 ]; then
  log "Bridge process is running (pid $(pgrep -f 'node discord-bot\.js' | tr '\n' ' '))"
else
  log "Bridge not running — starting it..."
  ( cd "$PLUGIN_ROOT/channel-ui/discord"
    DISCORD_TOKEN="$DISCORD_TOKEN" DISCORD_GUILD_ID="$DISCORD_GUILD_ID" \
    DSH_COORD_HUB_URL="$DSH_COORD_HUB_URL" DSH_COORD_HUB_TOKEN="$DSH_COORD_HUB_TOKEN" \
    DISCORD_CHANNEL_CATEGORY_ID="$DISCORD_CHANNEL_CATEGORY_ID" \
    nohup node discord-bot.js >> "$BOT_LOG" 2>&1 &
    echo $! > "$PLUGIN_ROOT/.bot.pid" )
  sleep 8
  bot_ok || { echo "ERROR: bridge failed to start" >&2; tail -20 "$BOT_LOG" >&2; exit 2; }
  log "Bridge started"
fi
tail -5 "$BOT_LOG" | sed 's/^/[runner:bot.log] /'

# --- 3. Run the real test suite ------------------------------------------------
echo
log "Running real integration suite..."
echo "======================================================================"
node "$PLUGIN_ROOT/tests/discord-integration.test.js"
status=$?
echo "======================================================================"

if [ $status -eq 0 ]; then
  log "ALL TESTS PASSED — screenshots + report in tests/screenshots/"
else
  log "TEST SUITE FAILED (exit $status) — see output and test-report.json above"
fi
exit $status
