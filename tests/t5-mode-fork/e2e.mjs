// T5 E2E verification for mode-system card 05 (TASKGRAPH node T5).
// Self-contained: spawns a throwaway coord-core on :4123 (override with
// DSH_TEST_HUB_PORT) with a fresh temp data dir; reuses an already-healthy
// hub on that port instead of failing. Cleans up hub + temp dir on exit.
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, appendFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const TMP = mkdtempSync('/tmp/t5-e2e-');
const MODES_DIR = path.join(TMP, 'modes');
const PLAYBOOKS_DIR = path.join(TMP, 'playbooks');
const PORT = process.env.DSH_TEST_HUB_PORT || '4123';
const HUB = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test123';
process.env.DSH_COORD_HUB_URL = HUB;
process.env.DSH_COORD_HUB_TOKEN = TOKEN;

const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

const health = async () => {
  try { return (await fetch(`${HUB}/health`)).ok; } catch { return false; }
};

let hubProc = null;
if (!(await health())) {
  hubProc = spawn('node', ['coord-core/index.js'], {
    cwd: REPO,
    env: {
      ...process.env,
      DASH_HUB_DB_DIR: path.join(TMP, 'hub-data'),
      DSH_COORD_HUB_PORT: PORT,
      DSH_COORD_HUB_TOKEN: TOKEN
    },
    stdio: 'ignore'
  });
  for (let i = 0; i < 50 && !(await health()); i++) await new Promise((r) => setTimeout(r, 200));
  if (!(await health())) { console.error(`hub failed to start on :${PORT}`); process.exit(2); }
}

const cleanup = () => { if (hubProc) hubProc.kill(); rmSync(TMP, { recursive: true, force: true }); };
process.on('exit', cleanup);

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 300) : ''}`); }
};

const hub = async (method, pathname, body) => {
  const res = await fetch(HUB + pathname, {
    method, headers: H, body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

// --- load plugin with a mock cordis ctx ---
const mod = await import(path.join(HERE, '..', '..', 'mode-system', 'index.js'));
const provided = {};
const tools = [];
const cmds = [];
const warns = [];
const ctx = {
  get: (n) => (n === 'logger'
    ? { info: () => {}, warn: (m) => warns.push(m), error: (m) => warns.push(m), debug: () => {} }
    : undefined),
  provide: (n, svc) => { provided[n] = svc; },
  effect: (fn) => fn(),
  on: () => {},
  tools: { register: (t) => { tools.push(t); return () => {}; } },
  commands: { register: (c) => { cmds.push(c); return () => {}; } }
};
mkdirSync(MODES_DIR, { recursive: true });
mkdirSync(PLAYBOOKS_DIR, { recursive: true });
mod.apply(ctx, { modesDir: MODES_DIR, playbooksDir: PLAYBOOKS_DIR });
const svc = provided['modeSystem'];

console.log('== service surface ==');
check('modeSystem service provided', !!svc);
for (const fn of ['listModes', 'createMode', 'getMode', 'updateMode', 'compilePrompt',
  'compileForSubagent', 'forkToMode', 'compileAndSet', 'listPlaybooks',
  'listPlaybookSections', 'readPlaybookSection', 'cacheStats']) {
  check(`exports ${fn}`, svc && typeof svc[fn] === 'function');
}
check('read_playbook tool registered', tools.some(t => t.name === 'read_playbook'));
check('mode command registered', cmds.some(c => c.name === 'mode'));

console.log('== A. fork-on-mode-change ==');
const modeRes = await svc.createMode({ name: 'test-mode', description: 'Test mode for T5 verification' });
const mode = modeRes.body || modeRes;
check('mode created with id', !!(mode && mode.id), mode);
const modeId = mode.id;

const parentRes = await hub('POST', '/sessions', { id: 't5-parent', name: 'T5 Parent Session' });
check('parent session created with explicit id', parentRes.status === 201 && parentRes.body.id === 't5-parent', parentRes);
for (const [key, value] of [
  ['foo', 'bar'],
  ['ctx', 'important-context-data'],
  ['prompt_history', [{ prompt_hash: 'oldhash', mode_id: 'oldmode', at: '2026-01-01T00:00:00Z' }]]
]) {
  const r = await hub('PUT', '/sessions/t5-parent/state', { key, value });
  check(`state row ${key} written`, r.status === 200, r);
}

const fork = await svc.forkToMode('t5-parent', 'test-mode');
check('fork ok', fork && fork.ok === true, fork && { error: fork.error });
check('child id differs from parent', fork.child_id && fork.child_id !== 't5-parent', fork.child_id);
check('parent_id recorded', fork.parent_id === 't5-parent');
check('state_copied === 3', fork.state_copied === 3, fork.state_copied);
check('archived true', fork.archived === true);
check('mode_id matches created mode', fork.mode_id === modeId, { got: fork.mode_id, want: modeId });
check('prompt_hash present', typeof fork.prompt_hash === 'string' && fork.prompt_hash.length === 64);
check('token_estimate > 0', typeof fork.token_estimate === 'number' && fork.token_estimate > 0);
check('compiled_preview non-empty', typeof fork.compiled_preview === 'string' && fork.compiled_preview.length > 0);

const child = (await hub('GET', `/sessions/${fork.child_id}`)).body;
check('child status active', child && child.status === 'active', child && child.status);
check('child parent_id set', child.parent_id === 't5-parent');
check('child mode_id set', child.mode_id === modeId);
check('child prompt_hash matches fork', child.prompt_hash === fork.prompt_hash);

const parent = (await hub('GET', '/sessions/t5-parent')).body;
check('parent archived', parent.status === 'archived', parent.status);

const childState = (await hub('GET', `/sessions/${fork.child_id}/state`)).body;
const stateMap = Object.fromEntries((Array.isArray(childState) ? childState : []).map(r => [r.key, r.value]));
check('child has foo=bar copied', stateMap.foo === 'bar', stateMap.foo);
check('child has ctx copied', stateMap.ctx === 'important-context-data');
const hist = stateMap.prompt_history;
check('prompt_history extended to 2 entries', Array.isArray(hist) && hist.length === 2, hist);
check('prompt_history last entry forked_from parent', hist && hist[1] && hist[1].forked_from === 't5-parent');
check('prompt_history last entry carries new hash', hist && hist[1] && hist[1].prompt_hash === fork.prompt_hash);
const summary = stateMap.transcript_summary;
check('transcript_summary written', !!summary && summary.forked_from === 't5-parent', summary);
check('transcript_summary mentions handoff', typeof summary?.note === 'string' && /handoff|archived/i.test(summary.note));

console.log('== B. hash-keyed compile cache ==');
const s1 = await svc.compileForSubagent('t5-child-cache', modeId, 'task card A');
check('subagent compile ok, not cached', s1 && s1.cached === false && s1.subagent === true, s1 && { error: s1.error });
check('subagent layers = core+mode+task (3)', Array.isArray(s1.layers) && s1.layers.length === 3, s1.layers?.length);
check('subagent prompt has NO role layer', s1 && !s1.compiled.includes('# Role'));
check('subagent prompt has task card', s1 && s1.compiled.includes('task card A'));
check('subagent prompt has mode slice', s1 && s1.compiled.includes('test-mode'));
const s2 = await svc.compileForSubagent('t5-child-cache', modeId, 'task card A');
check('identical task card → cache hit', s2.cached === true && s2.hash === s1.hash);
const s3 = await svc.compileForSubagent('t5-child-cache', modeId, 'task card B');
check('changed task card → cache miss, new hash', s3.cached === false && s3.hash !== s1.hash);
const stats = svc.cacheStats();
check('cacheStats hits >= 1', stats.hits >= 1, stats);
check('cacheStats misses >= 2', stats.misses >= 2, stats);
check('cacheStats size >= 3', stats.size >= 3, stats);
const noSession = await svc.compileForSubagent('', modeId, 'x');
check('empty sessionId → error, no throw', noSession && noSession.error, noSession);

console.log('== C. playbooks on disk ==');
writeFileSync(path.join(PLAYBOOKS_DIR, 'project.md'), [
  '# Project Playbook',
  '',
  '## Deployment',
  'Deploy via npm run deploy.',
  '',
  '## Rollback',
  'Restore from snapshot.',
  '',
  '### Detail',
  'Extra text inside rollback.'
].join('\n'));
const pl = await svc.listPlaybooks();
check('listPlaybooks sees project', Array.isArray(pl) ? pl.includes('project') : (pl.ok && JSON.stringify(pl).includes('project')), pl);
const all = await svc.readPlaybookSection('project', '*');
check('wildcard lists sections', all.ok === true && Array.isArray(all.sections) && all.sections.includes('Deployment') && all.sections.includes('Rollback'), all);
const rb = await svc.readPlaybookSection('project', 'rollback');
check('section read case-insensitive', rb.ok === true, rb);
check('H2 section text extracted', rb.text && rb.text.includes('Restore from snapshot'), rb.text);
check('H3 nested under H2 included', rb.text && rb.text.includes('Extra text inside rollback'));
check('sibling section excluded', rb.text && !rb.text.includes('Deploy via npm'));
appendFileSync(path.join(PLAYBOOKS_DIR, 'project.md'), '\n## Fresh Section\nNew content added after first read.\n');
const all2 = await svc.readPlaybookSection('project', '*');
check('edit visible on next read (no cache)', all2.ok === true && all2.sections.includes('Fresh Section'), all2.sections);
const nope = await svc.readPlaybookSection('project', 'nope');
check('missing section → ok:false with guidance', nope.ok === false && !!nope.error && JSON.stringify(nope).includes('Deployment'), nope);
const ghost = await svc.readPlaybookSection('ghost', '*');
check('missing playbook → ok:false', ghost.ok === false && !!ghost.error, ghost);

console.log('== D. read_playbook tool ==');
const tool = tools.find(t => t.name === 'read_playbook');
const tOut = await tool.execute({ playbook: 'project', section: 'Deployment' });
const tText = typeof tOut === 'string' ? tOut : JSON.stringify(tOut);
check('tool executes named playbook+section', tText.includes('Deploy via npm'), tText.slice(0, 200));
const tDef = await tool.execute({});
const tDefText = typeof tDef === 'string' ? tDef : JSON.stringify(tDef);
check('tool defaults to project playbook, wildcard', tDefText.includes('Deployment') && tDefText.includes('Rollback'), tDefText.slice(0, 200));

console.log('== E. /mode command handler ==');
// dsh-commands parseCommand strips "/mode" from the line, so rawInput is args-only.
const cmd = cmds.find(c => c.name === 'mode');
const h1 = await cmd.handler({ rawInput: 'list' });
check('mode list succeeds', h1 && h1.kind === 'success', h1);
check('mode list shows test-mode', h1 && String(h1.text).includes('test-mode'), h1 && h1.text);
const h2 = await cmd.handler({ rawInput: 'help' });
check('mode help succeeds', h2 && h2.kind === 'success', h2);
check('mode help mentions fork + read_playbook', h2 && /fork/i.test(h2.text) && /read_playbook/i.test(h2.text));
const hU = await cmd.handler({ rawInput: 'bogus-sub' });
check('unknown subcommand → guidance', hU && /Unknown/i.test(hU.text) && /read_playbook/i.test(hU.text), hU && hU.text);
// real fork through the command: source session must end up archived
await hub('POST', '/sessions', { id: 't5-cmd-src', name: 'T5 Command Source' });
await hub('PUT', '/sessions/t5-cmd-src/state', { key: 'marker', value: 'from-command' });
const h3 = await cmd.handler({ rawInput: 'set test-mode', agent: { sessionId: 't5-cmd-src' } });
check('mode set reports success', h3 && h3.kind === 'success', h3);
check('mode set output shows fork details', h3 && /fork/i.test(h3.text) && /prompt_hash/i.test(h3.text), h3 && h3.text);
const srcAfter = (await hub('GET', '/sessions/t5-cmd-src')).body;
check('command-fork archived the source session', srcAfter && srcAfter.status === 'archived', srcAfter && srcAfter.status);
const srcState = (await hub('GET', '/sessions/t5-cmd-src/state')).body;
check('command-fork source keeps its rows (never mutated)', Array.isArray(srcState) && srcState.some(r => r.key === 'marker' && r.value === 'from-command'));
const h4 = await cmd.handler({ rawInput: 'set nonexistent-mode', agent: { sessionId: 't5-cmd-src' } });
check('mode set unknown mode → error', h4 && h4.kind === 'error', h4);

console.log('== F. compileAndSet legacy alias ==');
const alias = await svc.compileAndSet(fork.child_id, modeId);
check('compileAndSet returns fork result', alias && alias.ok === true && alias.child_id !== fork.child_id, alias && { error: alias.error });

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
if (warns.length) console.log('plugin warnings:', warns.slice(0, 5));
process.exit(fail ? 1 : 0);