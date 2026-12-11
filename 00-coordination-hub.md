# Task card: coordination-hub (light server)

## Purpose
One small server that all dsh plugins talk to. Single writer to
one SQLite file, one HTTP API, the watcher, and the static host
for the mode UI. General-purpose: a project is just a `project_id`,
no film / Unity / job logic lives here.

## Files you own (exclusive)
- `hub/` — server code, schema, migrations
- `hub/hub.db` — created at runtime, never committed with real data
- `hub/README.md` — how to run it: `hub start`, `hub stop`, `hub status`

## Do NOT touch
- Any dsh plugin code (cards 01-07). You provide the API they call.
- The existing subagent-pool plugin. Card 06 integrates it.

## API you provide (frozen, see README for full contract)
- `GET /sessions`, `GET /sessions/:id`, `GET /sessions/:id/subtree`
- `POST /sessions` (create, with parent_id + project_id + mode_id)
- `GET/PUT /sessions/:id/state` (key/value, versioned)
- `POST /broadcasts`, `GET /sessions/:id/inbox`,
  `POST /deliveries/:id/ack`, `POST /subscriptions`
- `GET /modes`, `POST /modes`, `GET /modes/:id`
- `POST /leases/checkout`, `POST /leases/checkin`, `GET /leases`
- `GET /health`

## DB schema (SQLite, WAL mode)
sessions(id, parent_id, project_id, mode_id, prompt_version,
status, model_route, created_at, updated_at)
state(session_id, key, value, version, updated_at)
modes(id, name, base_mode, model_route, tools_json, autonomy,
context_budget, prompt_layers_json, version, created_at)
broadcasts(id, project_id, name, summary, payload_ref, created_at)
subscriptions(session_id, broadcast_name, wake_policy, created_at)
deliveries(id, broadcast_id, subscriber_id, status, claimed_at,
retry_count, deliver_at)
leases(id, resource, holder_session_id, acquired_at, expires_at)

## Watcher (part of this server, no LLM)
Poll deliveries every 2-5s. Claim a wakeable delivery atomically
(pending -> waking). Check session not already running and
resource leases free. Then resume that dsh session with a summary
turn (via card 03's resume mechanism). On failure: backoff, keep
row pending, dead-letter after 5 attempts.

## Acceptance criteria
- Server starts with one command, no cluster, no broker required.
- Two separate dsh host processes (web + TUI) both see the same
  sessions, broadcasts, and leases through the API.
- Watcher never double-wakes a session, never wakes a session
  whose resource lease is held.
- All endpoints return JSON errors, never crash the server on a
  bad request.
- A README a human can follow to run it on Windows/WSL.
