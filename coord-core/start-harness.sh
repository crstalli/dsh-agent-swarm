#!/usr/bin/env bash
# Launch the DSH harness server owned by the isolated bridge profile.
# Usage: bash start-harness.sh   (idempotent: no-ops if already listening)
#
# The server stdout log lives in the profile directory (server.log) so the
# coord-core harness bridge can harvest the launch token from the same
# place whether it spawned the server or this script did.
set -uo pipefail

PROFILE="${DSH_HARNESS_PROFILE:-discord-bridge}"
PORT="${DSH_HARNESS_PORT:-3120}"
PROFILE_DIR="${DSH_HOME:-$HOME/.dsh}/profiles/$PROFILE"
LOG="$PROFILE_DIR/server.log"
PIDFILE="$PROFILE_DIR/server.pid"

if ss -tln 2>/dev/null | grep -q ":$PORT "; then echo "already listening on $PORT"; exit 0; fi

# Locate the dsh CLI: explicit override -> PATH -> newest nvm install.
DSH_BIN="${DSH_HARNESS_BIN:-}"
if [ -z "$DSH_BIN" ]; then
  if command -v dsh >/dev/null 2>&1; then DSH_BIN="$(command -v dsh)"; fi
fi
if [ -z "$DSH_BIN" ]; then
  for NVM_ROOT in "${NVM_DIR:-}" "$HOME/.nvm" "/mnt/f/nvm"; do
    [ -d "$NVM_ROOT/versions/node" ] || continue
    DSH_BIN="$(ls -1d "$NVM_ROOT"/versions/node/*/bin/dsh 2>/dev/null | sort -V | tail -1 || true)"
    [ -n "$DSH_BIN" ] && break
  done
fi
[ -n "$DSH_BIN" ] || { echo "FATAL: dsh CLI not found (set DSH_HARNESS_BIN)" >&2; exit 1; }

# Load *KEY exports (NVIDIA_API_KEY, ...) from the user's bashrc so provider
# credentials carry into the spawned server.
source <(grep -E '^export [A-Z0-9_]*KEY=' ~/.bashrc 2>/dev/null) || true

mkdir -p "$PROFILE_DIR"
nohup "$DSH_BIN" --profile "$PROFILE" --port "$PORT" --no-open >> "$LOG" 2>&1 &
echo $! > "$PIDFILE"
echo "launched pid=$(cat "$PIDFILE") log=$LOG"
