/**
 * DSH Mode System — mode-system
 *
 * Implements cards 04 (run-modes) and 05 (prompt-layers).
 *
 * Features:
 * - Mode registry with CRUD via hub API
 * - 4-layer prompt compilation: core / mode slice / role slice, with a
 *   hash-keyed cache (identical layers are never recompiled)
 * - Playbooks: Markdown files read on demand via the read_playbook tool —
 *   never pasted into the system prompt; edits are visible to running
 *   sessions on the next step, with no restart and no fork (card 05)
 * - Mode change = FORK: new session row (same lineage + state), old
 *   transcript summarised into the hub, fresh compiled prompt, old session
 *   archived (card 05)
 * - Subagent prompts: core + own mode slice + task card only
 * - Skill-markdowns index (card 07)
 * - Commands: /mode list, /mode create, /mode set, /mode show, /mode diff, /mode help
 *
 * Install: dsh plugin --profile PWtest add "github:<org>/dsh-agent-swarm#<sha>"
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { resolveHubToken } from '../lib/hub-token.cjs';

const name = 'mode-system';
const inject = ['commands', 'tools'];

function apply(ctx, config) {
  const logger = ctx.get('logger') || { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  logger.info('Mode System starting...');

  // The dsh-commands service (a CommandRuntime) is injected as `commands` so cordis
  // defers this fiber until it is ready and exposes it on `ctx.commands` — the same
  // pattern used by the official command plugins (dsh-command-goal, dsh-command-compact,
  // dsh-command-feedback). We still fall back to ctx.get() and guard, so a host without
  // the service degrades to a warning instead of crashing apply().
  const commands = ctx.commands ?? ctx.get('commands');

  // --- Configuration ---
  const cfg = config || {};
  const HUB_URL = process.env.DSH_COORD_HUB_URL || 'http://127.0.0.1:4100';
  // Token resolved lazily per call: env DSH_COORD_HUB_TOKEN, else 0600
  // <hub-data>/hub-token file (lib/hub-token.cjs). Never a default.
  const MODES_DIR = cfg.modesDir || path.join(process.cwd(), 'modes');
  // Playbooks live as Markdown files on disk (card 05). They are NEVER part
  // of the system prompt; agents read them on demand via the read_playbook
  // tool, which re-reads from disk every call (no cache).
  const PLAYBOOKS_DIR = cfg.playbooksDir || path.join(process.cwd(), 'playbooks');

  // Ensure modes directory exists
  try { fs.mkdirSync(MODES_DIR, { recursive: true }); } catch {}
  // Playbooks dir: `fs` here is the promises API, so fire-and-forget to keep
  // apply() synchronous.
  fs.mkdir(PLAYBOOKS_DIR, { recursive: true }).catch(() => {});

  // --- Hub API Client ---
  const hubCall = async (method, pathname, body) => {
    const url = HUB_URL + pathname;
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${resolveHubToken()}`
    };
    const opts = {
      method,
      headers,
      signal: AbortSignal.timeout(5000)
    };
    if (body) opts.body = JSON.stringify(body);

    try {
      const res = await fetch(url, opts);
      const data = await res.text();
      if (res.ok && data) return JSON.parse(data);
      return { ok: res.ok, status: res.status, body: data };
    } catch (err) {
      logger.warn(`Hub call failed (${method} ${pathname}): ${err.message}`);
      return { ok: false, error: err.message };
    }
  };

  // --- Mode Operations ---
  const saveMode = async (mode) => {
    const result = await hubCall('POST', '/modes', mode);
    return result;
  };

  const listModes = async () => {
    return await hubCall('GET', '/modes');
  };

  const getMode = async (modeId) => {
    return await hubCall('GET', `/modes/${modeId}`);
  };

  const updateMode = async (modeId, updates) => {
    return await hubCall('PUT', `/modes/${modeId}`, updates);
  };

  // --- hash-keyed compile cache (card 05) --------------------------------------
  // Compiled prompts are cached by the hash of their compiled text: identical
  // layers hit the same entry and are never recompiled. Every compile result
  // carries a `cached` flag; cacheStats() exposes the hit/miss counters.
  const compileCache = new Map(); // hash -> { compiled, layers, hash, mode, sessionId }
  let cacheHits = 0;
  let cacheMisses = 0;
  const cacheStats = () => ({ size: compileCache.size, hits: cacheHits, misses: cacheMisses });

  const storeCompiled = (usedLayers, mode, sessionId) => {
    const compiled = usedLayers.join('\n\n---\n\n');
    const hash = createHash('sha256').update(compiled).digest('hex');
    const cached = compileCache.get(hash);
    if (cached) {
      cacheHits++;
      return { ...cached, cached: true };
    }
    cacheMisses++;
    const result = { compiled, layers: usedLayers, hash, mode, sessionId, cached: false };
    compileCache.set(hash, result);
    return result;
  };

  // --- Prompt Layer Compilation ---

  const compilePrompt = async (sessionId, modeId) => {
    const session = await hubCall('GET', `/sessions/${sessionId}`);
    if (!session || session.error) {
      return { compiled: '', layers: [], hash: '' };
    }

    const mode = await getMode(modeId);
    if (!mode || mode.error) return { compiled: '', layers: [], hash: '' };

    // Layer 1: Core (always included)
    const coreLayer = `# Session ${sessionId}
- Hub API: ${HUB_URL}
- Mode: ${mode.name || modeId}
- Return: summary + pointers (never raw dumps)
- Playbook: read on demand via read_playbook(section)`;

    // Layer 2: Mode slice
    const modeLayer = mode.description ? `# ${mode.name} Mode\n${mode.description}` : '';

    // Layer 3: Role slice
    const roleLayer = mode.role ? `# Role\n${mode.role}` : '';

    // Layer 4: Prompt layers
    const layers = [coreLayer];
    if (modeLayer) layers.push(modeLayer);
    if (roleLayer) layers.push(roleLayer);

    return storeCompiled(layers, mode, sessionId);
  };

  // --- subagent prompts (card 05) ------------------------------------------------
  // A subagent's prompt is core + its own mode slice + its task card ONLY:
  // never the parent's full prompt, never the role layer, never a playbook.
  // Routed through the same hash-keyed cache as parent compiles.
  const compileForSubagent = async (sessionId, modeId, taskCard) => {
    if (!sessionId) return { compiled: '', layers: [], hash: '', error: 'sessionId required' };
    let mode = null;
    if (modeId) {
      const m = await getMode(modeId);
      if (m && !m.error && m.id) mode = m;
    }
    const coreLayer = `# Session ${sessionId} (subagent)
- Hub API: ${HUB_URL}
- Return: summary + pointers (never raw dumps)
- Playbook: read on demand via read_playbook(section)`;
    const modeLayer = mode ? `# ${mode.name} Mode\n${mode.description || ''}`.trim() : '';
    const taskLayer = taskCard ? `# Task Card\n${String(taskCard)}` : '';
    const layers = [coreLayer, modeLayer, taskLayer].filter(Boolean);
    const result = storeCompiled(layers, mode, sessionId);
    return { ...result, subagent: true };
  };

  // --- playbooks (card 05) --------------------------------------------------------
  // Playbooks are Markdown files on disk. They are NEVER compiled into the
  // system prompt; agents read the section they need on demand. Every read
  // goes to disk fresh (no cache), so a Markdown edit is visible to a running
  // session on its next step — no restart, no fork.
  const playbookPath = (name) => path.join(PLAYBOOKS_DIR, `${String(name).replace(/[^\w.-]/g, '_')}.md`);

  const listPlaybooks = async () => {
    try {
      const files = await fs.readdir(PLAYBOOKS_DIR);
      return files.filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)).sort();
    } catch { return []; }
  };

  const readPlaybookFile = async (name) => {
    try { return await fs.readFile(playbookPath(name), 'utf8'); }
    catch { return null; }
  };

  const listPlaybookSections = async (name) => {
    const md = await readPlaybookFile(name);
    if (md === null) return null;
    return md.split('\n')
      .filter(l => /^##\s+/.test(l))
      .map(l => l.replace(/^##\s+/, '').trim());
  };

  // Extract one `## Section` (case-insensitive exact match on the heading;
  // H3+ subsections belong to their parent H2 and are included).
  const extractSection = (md, section) => {
    const lines = md.split('\n');
    const want = String(section).toLowerCase().trim();
    let start = -1;
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^##\s+(.+?)\s*$/);
      if (m && m[1].toLowerCase().trim() === want) { start = i; break; }
    }
    if (start === -1) return null;
    const out = [lines[start]];
    for (let i = start + 1; i < lines.length; i++) {
      if (/^##\s+/.test(lines[i])) break;
      out.push(lines[i]);
    }
    return out.join('\n').trimEnd();
  };

  const readPlaybookSection = async (playbookName, section) => {
    const md = await readPlaybookFile(playbookName);
    if (md === null) {
      return { ok: false, error: `Playbook '${playbookName}' not found`, available_playbooks: await listPlaybooks() };
    }
    if (!section || section === '*') {
      return { ok: true, playbook: playbookName, sections: (await listPlaybookSections(playbookName)) || [] };
    }
    const text = extractSection(md, section);
    if (text === null) {
      return {
        ok: false,
        error: `Section '${section}' not found in playbook '${playbookName}'`,
        sections: (await listPlaybookSections(playbookName)) || []
      };
    }
    return { ok: true, playbook: playbookName, section, text };
  };

  // --- read_playbook tool (card 05) ------------------------------------------------
  const toolsSvc = ctx.tools ?? (ctx.get && ctx.get('tools'));
  if (toolsSvc && typeof toolsSvc.register === 'function') {
    ctx.effect(() => {
      const dispose = toolsSvc.register({
        name: 'read_playbook',
        description:
          'Read a section of a playbook (Markdown file on disk). Playbooks are never pasted into the ' +
          'system prompt — read only the section you need. Pass section "*" to list available sections. ' +
          'Edits to the playbook file are visible on the next call; no restart required.',
        parameters: {
          type: 'object',
          properties: {
            playbook: {
              type: 'string',
              description: "Playbook name without the .md extension (default: 'project')."
            },
            section: {
              type: 'string',
              description: "Section heading to read, e.g. 'Deployment'. Use '*' to list available sections."
            }
          },
          required: ['section'],
          additionalProperties: false
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              playbook: { type: 'string' },
              section: { type: 'string' },
              text: { type: 'string' },
              sections: { type: 'array', items: { type: 'string' } },
              error: { type: 'string' },
              available_playbooks: { type: 'array', items: { type: 'string' } }
            },
            required: ['ok']
          },
          render: (out) => JSON.stringify(out, null, 2)
        },
        async execute(args) {
          const a = args || {};
          const playbook = (a.playbook && String(a.playbook).trim()) || 'project';
          const section = a.section ? String(a.section).trim() : '*';
          return readPlaybookSection(playbook, section);
        }
      });
      return () => { try { if (typeof dispose === 'function') dispose(); } catch {} };
    });
  } else {
    logger.warn('Mode System: "tools" service unavailable; read_playbook not registered (/mode still works)');
  }

  // --- fork on mode change (card 05) ----------------------------------------------
  // Changing a session's mode = FORK: a NEW session row carrying the same
  // lineage and state, the old transcript summarised into the hub, a freshly
  // compiled prompt, and the old session archived — never mutated in place.
  // Composes entirely over existing coord-core REST routes; no new endpoints.
  const failed = (r) => !r || r.ok === false || !!r.error;

  const forkToMode = async (sessionId, modeNameOrId) => {
    const oldSession = await hubCall('GET', `/sessions/${encodeURIComponent(sessionId)}`);
    if (failed(oldSession)) {
      return { error: `Session lookup failed: ${oldSession?.error || oldSession?.status || 'unknown'}` };
    }

    const modes = await listModes();
    if (failed(modes) || !Array.isArray(modes)) {
      return { error: `Mode lookup failed: ${modes?.error || 'unknown'}` };
    }
    const want = String(modeNameOrId || '').toLowerCase();
    const mode = modes.find(m => m.id === modeNameOrId)
      || modes.find(m => String(m.name || '').toLowerCase() === want);
    if (!mode) {
      return { error: `Mode '${modeNameOrId}' not found. Run /mode list to see available modes.` };
    }

    // 1. Create the child session (same lineage; explicit id so we can wire
    //    state before the parent is archived). coord-core honours body.id.
    const childId = `session-${randomUUID()}`;
    const created = await hubCall('POST', '/sessions', {
      id: childId,
      name: `${oldSession.name || sessionId} → ${mode.name}`,
      parent_id: sessionId,
      project_id: oldSession.project_id || 'default',
      mode_id: mode.id,
      model_route: mode.model_route || oldSession.model_route || null
    });
    if (failed(created) || created.id !== childId) {
      return { error: `Child session create failed: ${created?.error || created?.status || 'unknown'}` };
    }

    // 2. Preserve state: copy every state row from the old session onto the
    //    child (PUT /sessions/:id/state upserts per key).
    const oldState = await hubCall('GET', `/sessions/${encodeURIComponent(sessionId)}/state`);
    let stateCopied = 0;
    if (Array.isArray(oldState)) {
      for (const row of oldState) {
        const put = await hubCall('PUT', `/sessions/${encodeURIComponent(childId)}/state`, { key: row.key, value: row.value });
        if (!failed(put)) stateCopied++;
      }
    }

    // 3. Summarise the old transcript into the hub. The full transcript stays
    //    in the archived session's own store; this row is the handoff pointer.
    const forkedAt = new Date().toISOString();
    const transcriptSummary = {
      forked_from: sessionId,
      forked_at: forkedAt,
      mode_before: oldSession.mode_id || null,
      mode_after: mode.id,
      note: `Session forked on mode change to '${mode.name}'. The full transcript of ${sessionId} remains in the archived session; this summary is the handoff.`
    };
    await hubCall('PUT', `/sessions/${encodeURIComponent(childId)}/state`, { key: 'transcript_summary', value: transcriptSummary });

    // 4. Compile the child's fresh prompt (hash-keyed cache lives in storeCompiled).
    const compiled = await compilePrompt(childId, mode.id);
    if (!compiled || !compiled.compiled) {
      return { error: `Prompt compile failed for mode '${mode.name}' on child ${childId}` };
    }

    // 5. Keep a rollback chain: every prompt version ever compiled for this
    //    lineage is recorded on the child as a state row. The old session's
    //    prompt_history (copied in step 2) is preserved and extended.
    const histRes = await hubCall('GET', `/sessions/${encodeURIComponent(childId)}/state`);
    let history = [];
    if (Array.isArray(histRes)) {
      const row = histRes.find(r => r.key === 'prompt_history');
      if (row && row.value != null) {
        // coord-core stores state values as-is: a row written as an array comes
        // back as an array. JSON.parse would coerce it via String() and throw.
        if (Array.isArray(row.value)) history = row.value;
        else {
          try { history = JSON.parse(row.value); if (!Array.isArray(history)) history = []; }
          catch { history = []; }
        }
      }
    }
    history.push({
      prompt_hash: compiled.hash,
      mode_id: mode.id,
      mode_name: mode.name,
      prompt_version: compiled.layers.length,
      forked_from: sessionId,
      at: forkedAt
    });
    await hubCall('PUT', `/sessions/${encodeURIComponent(childId)}/state`, { key: 'prompt_history', value: history });

    // 6. Point the child at its new prompt and mark it active (POST /sessions
    //    hardcodes status 'created', so the fork must promote it explicitly).
    await hubCall('PUT', `/sessions/${encodeURIComponent(childId)}/state`, { key: 'prompt_hash', value: compiled.hash });
    await hubCall('PUT', `/sessions/${encodeURIComponent(childId)}/state`, { key: 'prompt_version', value: compiled.layers.length });
    await hubCall('PUT', `/sessions/${encodeURIComponent(childId)}`, {
      prompt_hash: compiled.hash,
      prompt_version: compiled.layers.length,
      status: 'active'
    });

    // 7. Archive the old session via the dedicated route — it is never
    //    mutated in place beyond the archive flag itself.
    const archived = await hubCall('POST', `/sessions/${encodeURIComponent(sessionId)}/archive`);

    const lines = compiled.compiled.split('\n');
    return {
      ok: true,
      child_id: childId,
      parent_id: sessionId,
      archived: !failed(archived),
      state_copied: stateCopied,
      mode_id: mode.id,
      mode_name: mode.name,
      prompt_hash: compiled.hash,
      prompt_version: compiled.layers.length,
      cached: !!compiled.cached,
      compiled_preview: lines.slice(0, 12).join('\n') + (lines.length > 12 ? '\n…' : ''),
      token_estimate: Math.ceil(compiled.compiled.split(/\s+/).length / 1.3),
      transcript_summary: transcriptSummary
    };
  };

  // --- Mode Commands ---
  // One `/mode` command registered through the dsh-commands service. The handler
  // parses `invocation.rawInput` into subcommands and returns { kind, text }.
  // Wrapped in try/catch: on a cordis fiber reload (re-apply) a duplicate `register`
  // throws, so we warn and keep the first registration live instead of crashing apply.

  const MODE_HELP =
    '/mode — manage run-modes (prompt layers + mode registry)\n' +
    '  /mode list                                             List configured modes\n' +
    '  /mode create <name> [--base <b>] [--desc <d>] [--model <route>]   Create a mode\n' +
    '  /mode set <name>                                        Fork this session onto <name> (state preserved, old session archived)\n' +
    '  /mode show <name>                                       Show one mode\n' +
    '  /mode diff <a> <b>                                      Diff two modes\n' +
    '  /mode help                                             This help\n' +
    'Playbooks are never pasted into prompts — agents read them on demand via the read_playbook tool.';

  if (commands && typeof commands.register === 'function') {
    try {
      commands.register({
        name: 'mode',
        description: 'Manage run-modes: list, create, set, show, diff, help',
        input: { hint: '[list|create <name>|set <name>|show <name>|diff <a> <b>|help]' },
        handler: async (invocation) => {
          const ok = (text) => ({ kind: 'success', text });
          const err = (text) => ({ kind: 'error', text });
          const raw = (invocation.rawInput || '').trim();
          const tokens = raw.split(/\s+/).filter(Boolean);
          const sub = (tokens[0] || 'list').toLowerCase();
          const rest = tokens.slice(1);
          // Current session: `invocation.agent` is the live Agent; `.session.id` is its SessionId.
          const sessionId =
            invocation?.agent?.session?.id ??
            invocation?.agent?.session?.sessionId ??
            invocation?.agent?.sessionId;

          try {
            switch (sub) {
              case 'list': {
                const modes = await listModes();
                if (!modes || modes.error) return err(`Hub error: ${modes.error || JSON.stringify(modes)}`);
                if (!modes.length) return ok('No modes configured. Use `/mode create <name>` to add one.');
                return ok(modes.map(m => `- **${m.name}** (v${m.version}) — ${m.description || 'No description'}`).join('\n'));
              }
              case 'create': {
                const name = rest[0];
                if (!name) return err('Usage: /mode create <name> [--base <b>] [--desc <d>] [--model <route>]');
                const flags = {};
                for (let i = 1; i < rest.length; i++) {
                  if (!rest[i].startsWith('--')) continue;
                  const key = rest[i].slice(2);
                  const hasVal = rest[i + 1] && !rest[i + 1].startsWith('--');
                  flags[key] = hasVal ? rest[i + 1] : 'true';
                  if (hasVal) i++;
                }
                const mode = await saveMode({
                  name,
                  base_mode: flags.base || 'standard',
                  description: flags.desc || `Mode: ${name}`,
                  model_route: flags.model || null
                });
                if (!mode || mode.error) return err(`Failed: ${mode.error || JSON.stringify(mode)}`);

                // Keep a local markdown file in sync with the hub DB row.
                const modeFile = path.join(MODES_DIR, `${name}.md`);
                const content = `---\nid: ${mode.id}\nname: ${name}\nbase_mode: ${mode.base_mode}\nversion: ${mode.version}\n---\n\n# ${name}\n\n${mode.description || ''}`;
                await fs.writeFile(modeFile, content, 'utf8');

                return ok(`✅ Mode '${name}' created (${mode.id}). File: ${modeFile}`);
              }
              case 'set': {
                const name = rest[0];
                if (!name) return err('Usage: /mode set <name>');
                if (!sessionId) return err('No active session to fork onto this mode.');
                // Card 05: mode change = FORK. New session row (same lineage +
                // state), old transcript summarised into the hub, fresh prompt,
                // old session archived. Never mutated in place.
                const fork = await forkToMode(sessionId, name);
                if (fork.error) return err(fork.error);
                return ok(
                  `✅ Mode '${fork.mode_name}' activated via fork.\n` +
                  `New session: ${fork.child_id} (parent ${sessionId} archived; ${fork.state_copied} state rows carried over)\n` +
                  `~${fork.token_estimate} tokens · ${fork.prompt_version} layers · prompt_hash ${fork.prompt_hash}${fork.cached ? ' (cache hit)' : ''}\n` +
                  `Transcript summary stored on the child; prompt history kept for rollback.\n\n` +
                  `Preview:\n${fork.compiled_preview}`
                );
              }
              case 'show': {
                const name = rest[0];
                if (!name) return err('Usage: /mode show <name>');
                const modes = await listModes();
                if (!modes || modes.error) return err(`Hub error: ${modes.error}`);
                const mode = modes.find(m => m.name === name);
                if (!mode) return err(`Mode '${name}' not found.`);
                return ok(`**${mode.name}** (id \`${mode.id}\`, v${mode.version})\nbase_mode: ${mode.base_mode || '—'}\nmodel_route: ${mode.model_route || '—'}\n\n${mode.description || ''}`);
              }
              case 'diff': {
                const [nameA, nameB] = rest;
                if (!nameA || !nameB) return err('Usage: /mode diff <modeA> <modeB>');
                const modes = await listModes();
                if (!modes || modes.error) return err(`Hub error: ${modes.error}`);
                const modeA = modes.find(m => m.name === nameA);
                const modeB = modes.find(m => m.name === nameB);
                if (!modeA) return err(`Mode '${nameA}' not found.`);
                if (!modeB) return err(`Mode '${nameB}' not found.`);

                const diff = [];
                if (modeA.description !== modeB.description) diff.push(`  description: '${modeA.description}' → '${modeB.description}'`);
                if (modeA.model_route !== modeB.model_route) diff.push(`  model_route: '${modeA.model_route}' → '${modeB.model_route}'`);
                if (modeA.autonomy !== modeB.autonomy) diff.push(`  autonomy: ${modeA.autonomy} → ${modeB.autonomy}`);
                if (modeA.context_budget !== modeB.context_budget) diff.push(`  context_budget: ${modeA.context_budget} → ${modeB.context_budget}`);
                return ok(diff.length ? `Diff ${nameA} ↔ ${nameB}:\n${diff.join('\n')}` : `Modes '${nameA}' and '${nameB}' are identical.`);
              }
              case 'help':
                return ok(MODE_HELP);
              default:
                return ok(`Unknown /mode subcommand '${sub}'.\n\n${MODE_HELP}`);
            }
          } catch (e) {
            return err(`/mode ${sub} failed: ${e.message}`);
          }
        }
      });
      logger.info('Mode System: /mode command registered');
    } catch (e) {
      // Duplicate registration (fiber reload) or a registry reject — degrade to a warning.
      logger.warn(`Mode System: could not register /mode command: ${e.message}`);
    }
  } else {
    logger.warn('Mode System: "commands" service unavailable; /mode not registered');
  }

  // --- Cordis Service: modeSystem ---
  ctx.provide('modeSystem', {
    listModes,
    createMode: (params) => saveMode(params),
    getMode,
    updateMode,
    // Prompt compilation (parent + subagent, both hash-keyed cached)
    compilePrompt,
    compileForSubagent,
    // Mode change = fork (card 05). compileAndSet is kept as a legacy alias
    // so any in-place caller now gets fork semantics.
    forkToMode,
    compileAndSet: (sessionId, modeId) => forkToMode(sessionId, modeId),
    // Playbooks + cache introspection
    listPlaybooks,
    listPlaybookSections,
    readPlaybookSection,
    cacheStats
  });

  // --- Effect: Listen for session/mode events ---
  ctx.effect(() => {
    ctx.on('session/update', async (event) => {
      if (event?.mode_id && event?.session_id) {
        logger.info(`Mode changed for session ${event.session_id}: ${event.mode_id}`);
        const hub = ctx.get('coordHub');
        if (hub) {
          const compiled = await compilePrompt(event.session_id, event.mode_id);
          hub.updateState(event.session_id, 'prompt_hash', compiled.hash);
          hub.updateState(event.session_id, 'prompt_version', compiled.layers.length);
        }
      }
    });

    return () => {};
  });

  logger.info('Mode System initialized');
}

export { name, inject, apply };
