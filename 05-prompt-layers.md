# Task card: prompt-layers

## Purpose
Compose the system prompt and keep it small. Most of what agents
need should be retrievable, not resident.

## Files you own (exclusive)
- `plugins/prompt-layers/` — plugin code
- `plugins/prompt-layers/README.md`

## Do NOT touch
- Mode files themselves (card 04 owns the format/storage).
- Skill Markdown files (card 07). You load them on demand, you
  do not paste them into prompts.

## Layers, in order
1. Core (tiny, always sent): identity, hub tool contract, return
   contract (summary + pointers + verdict, never raw dumps).
2. Mode slice (from the mode, card 04).
3. Role slice (optional, from the role Markdown).
4. Project playbook: NOT sent up front. Stored as Markdown, read
   on demand via a tool (`read_playbook(section)`).

## Rules
- Compile at spawn, cache by hash.
- A subagent gets core + its slice + a task card, never the
  parent's full prompt.
- Changing a session's mode or prompt = fork: new session
  version, same lineage and state, old transcript summarised
  into the hub, new compiled prompt, old session paused/archived.
  Prompt versions are kept for rollback.
- Playbook tweaks take effect on the next step with no fork,
  because they were never in the system prompt.

## Acceptance criteria
- A spawned subagent's compiled prompt is measurably smaller
  than the parent's, and contains only its slice + task card.
- A mode change forks a session and preserves its state and
  lineage; the old session is archived, not mutated.
- A playbook edit is visible to a running session on its next
  step without a restart or fork.
- Compiled prompts are cached by hash; identical layers do not
  recompile.
