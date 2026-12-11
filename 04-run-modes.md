# Task card: run-modes

## Purpose
Mode registry + creation UI. A mode is per-session, not global,
and creating one should feel like filling in a form, not editing
five configs.

## Files you own (exclusive)
- `plugins/run-modes/` — plugin code + commands
- `modes/` — mode Markdown files (one per mode, frontmatter +
  layers). You own the format; the mode UI writes these files.
- `plugins/run-modes/README.md`

## Do NOT touch
- Prompt-layer compilation internals (card 05) — you call it.
- Skill Markdown files (card 07) — you read their index, you do
  not edit them.
- Hub server code (card 00) — you call its modes API.

## What you build
- Mode row: name (kebab-case), base_mode, description, model_route,
  tools allowed, autonomy level, context budget, prompt-layer ids,
  version.
- Storage, kept in sync: Markdown file (editable source) + hub DB
  row (queryable index). File change -> hub re-index, same
  pattern as dsh skill files (no restart).
- Commands: `/mode list`, `/mode create`, `/mode clone <name>`,
  `/mode set <name>` (forks the session — never mutates a running
  prompt, see card 05), `/mode diff <a> <b>`,
  `/mode rollback <version>`.
- Mode UI, served by the hub: modes list (clone/edit/archive),
  create/edit form (name, description, base dropdown, model-route
  dropdown populated from leases/card 06, tools checklist
  populated from the skill index/card 07 with GPU/side-effect
  badges, autonomy + budget controls), prompt-layer tabs with a
  live compiled-prompt token estimate, "Spawn test session"
  button (throwaway session in this mode, then archive it),
  save = write Markdown + hub row + version bump + diff view.
- CLI/chat fallback: `/mode create creator --base standard`
  opens the same wizard in chat. Web UI is nicer, not the only path.

## Acceptance criteria
- A new mode can be created from the UI, cloned from standard,
  and used by a real session, without a dsh restart.
- The model picker never offers a route that is not configured
  or not on dsh's allowlist.
- The tools checklist matches the skill-markdown index exactly.
- Saving shows a diff vs the previous version; rollback forks
  to an old version.
- Two sessions can run different modes at the same time.
