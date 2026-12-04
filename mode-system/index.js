/**
 * DSH Mode System — mode-system
 *
 * Implements cards 04 (run-modes) and 05 (prompt-layers).
 *
 * Features:
 * - Mode registry with CRUD via hub API
 * - Prompt-layer compilation (core + mode + role + playbook)
 * - Skill-markdowns index (card 07)
 * - Commands: /mode list, /mode create, /mode set, /mode show, /mode diff, /mode help
 *
 * Install: dsh plugin --profile PWtest add "github:<org>/dsh-agent-swarm#<sha>"
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveHubToken } from '../lib/hub-token.cjs';

const name = 'mode-system';
const inject = ['commands'];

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

  // Ensure modes directory exists
  try { fs.mkdirSync(MODES_DIR, { recursive: true }); } catch {}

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

    const compiled = layers.join('\n\n---\n\n');
    const hash = createHash('sha256').update(compiled).digest('hex');

    return { compiled, layers, hash, mode, sessionId };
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
    '  /mode set <name>                                        Compile + activate a mode for this session\n' +
    '  /mode show <name>                                       Show one mode\n' +
    '  /mode diff <a> <b>                                      Diff two modes\n' +
    '  /mode help                                             This help';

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
                if (!sessionId) return err('No active session to bind this mode to.');
                const modes = await listModes();
                if (!modes || modes.error) return err(`Hub error: ${modes.error}`);
                const mode = modes.find(m => m.name === name);
                if (!mode) return err(`Mode '${name}' not found. Run /mode list to see available modes.`);

                const compiled = await compilePrompt(sessionId, mode.id);
                if (!compiled.compiled) return err(`Failed to compile prompt for mode '${name}'`);

                // Record the compiled hash/version on the session (drives fork tracking).
                const hub = ctx.get('coordHub');
                if (hub && hub.updateState) {
                  hub.updateState(sessionId, 'prompt_hash', compiled.hash);
                  hub.updateState(sessionId, 'prompt_version', compiled.layers.length);
                }

                const tokenEstimate = Math.ceil(compiled.compiled.split(/\s+/).length / 1.3);
                const lines = compiled.compiled.split('\n');
                const preview = lines.slice(0, 12).join('\n') + (lines.length > 12 ? '\n…' : '');
                return ok(`✅ Mode '${name}' activated for this session.\n~${tokenEstimate} tokens · ${compiled.layers.length} layers\n\nPreview:\n${preview}`);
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
    compilePrompt,
    compileAndSet: async (sessionId, modeId) => {
      const compiled = await compilePrompt(sessionId, modeId);
      const hub = ctx.get('coordHub');
      if (hub) {
        hub.updateState(sessionId, 'prompt_hash', compiled.hash);
        hub.updateState(sessionId, 'prompt_version', compiled.layers.length);
      }
      return compiled;
    }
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
