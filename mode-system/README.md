# mode-system — run modes + prompt layers

Implements run-modes (card 04) and prompt-layers (card 05). A **mode** is a named bundle
(base mode + description + role + optional model route) stored on the hub; **prompt-layer
compilation** turns a mode into a layered prompt for a session.

## Role in the system

mode-system is a **hub client** — it does not hold state itself. It reads
`DSH_COORD_HUB_URL` (default `http://127.0.0.1:4100`) and `DSH_COORD_HUB_TOKEN`
and talks to the hub with a Bearer token (token: env or hub-token file via lib/hub-token.cjs) and a 5 s timeout
([`index.js#L38`](index.js#L38)).

## Entry point

`module.exports.apply(ctx, config)` ([`index.js#L21`](index.js#L21)). Ensures the modes
directory exists (`modesDir` config, default `modes/`) and registers commands + the
`modeSystem` service.

## Modes (CRUD via the hub)

| Operation | Hub call |
|-----------|----------|
| save | `POST /modes` |
| list | `GET /modes` |
| get | `GET /modes/:id` |
| update | `PUT /modes/:id` |

`/mode create` also writes a local markdown file under the modes dir.

## Prompt-layer compilation

`compilePrompt(sessionId, modeId)` ([`index.js#L82`](index.js#L82)) builds up to **three layers**,
joined by `\n\n---\n\n`, and returns them with a sha256 hash:

1. **Core** (always) — session id, hub API, mode name, “return summary + pointers (never raw
   dumps)”, “playbook: read on demand via `read_playbook(section)`”.
2. **Mode slice** — `mode.description` (omitted if empty).
3. **Role slice** — `mode.role` (omitted if empty).

They are assembled as `[core, mode?, role?]` and joined; the result carries the sha256 `hash`,
the source `mode`, and the `sessionId`. (The “Layer 4” comment in the source is just the
assembly step, not a fourth content layer.)

## Commands

- `/mode list`
- `/mode create <name> [--base <base>] [--desc <desc>] [--model <route>]`
- `/mode set <name>` — compiles the prompt and reports token estimate + layers.
- `/mode diff <modeA> <modeB>`

## Service

`ctx.provide('modeSystem', …)` exposes `listModes`, `createMode`, `getMode`, `updateMode`,
`compilePrompt`, `compileAndSet` for other plugins.

## Session-mode event

On a `session/update` event carrying a `mode_id`, the plugin recompiles that session's prompt
and writes `prompt_hash` + `prompt_version` to its state on the hub
([`index.js#L208`](index.js#L208)).

## Files

| File | Role |
|------|------|
| `index.js` | Hub client, mode ops, prompt compilation, `/mode` commands, `modeSystem` service. |
| `cordis.patch.yml` | Standalone single-entry plugin manifest (`modesDir`, `hubToken`). |

## Env / config

- `DSH_COORD_HUB_URL`, `DSH_COORD_HUB_TOKEN` — hub connection.
- `modesDir` (config, `cordis.patch.yml`) — where local mode files are written; default `modes`.

See [`../docs/ENV.md`](../docs/ENV.md#client-plugins-mode-system-resource-mgr).
