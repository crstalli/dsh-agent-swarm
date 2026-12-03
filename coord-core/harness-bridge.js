/**
 * DSH Agent Swarm — coord-core harness bridge
 *
 * A hub-owned supervisor that runs a dedicated `dsh` gateway server under an
 * isolated profile (default: `discord-bridge`) and exposes it to the hub REST
 * API under /api/harness/*.
 *
 * Why this exists:
 * - The hub's own session store (coord-core store) only knows about sessions
 *   created through the hub. Discord wants ALL DSH sessions (hundreds of
 *   them), including ones created in the GUI, CLI, or other profiles, plus
 *   live assistant output and rename tracking.
 * - `dsh` keeps every session log-backed under ~/.dsh and serves them through
 *   its public gateway RPC API (session/list, session/state, session/events,
 *   session/prompt, session/create, session/rename). We consume that API over
 *   HTTP — no DSH core is modified.
 *
 * What this module does:
 * 1. Bootstraps the profile directory (package.json + cordis.patch.yml) so
 *    `dsh web --profile <name>` can start.
 * 2. Launches (or adopts) `dsh web --profile <name> --port <port>`, captures
 *    the one-time launch token from its stdout log, and authenticates with a
 *    long-lived cookie (GET /connect?token=...).
 * 3. Respawns on crash with exponential backoff; re-authenticates when the
 *    cookie dies (server restart) by re-reading the token from the log.
 * 4. Polls session/list (~60s) to keep a normalized inventory, diffs titles
 *    for rename events, and tails session/events (~2s) for the active set.
 * 5. Emits a monotonic event feed (assistant text, errors, titles, turn end)
 *    that clients consume via GET /harness/poll?since=<globalSeq>.
 *
 * REST surface (mounted by index.js behind hub auth):
 *   GET  /harness/status
 *   GET  /harness/sessions
 *   POST /harness/sessions                    {cwd?, agentPreset?} -> {apiId}
 *   GET  /harness/sessions/:apiId/state
 *   POST /harness/sessions/:apiId/prompt      {text, mode?}
 *   POST /harness/sessions/:apiId/rename      {title}
 *   GET  /harness/poll?since=<seq>            {events, cursor, resync?, inventory}
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- Tunables -------------------------------------------------------------
const PROFILE = process.env.DSH_HARNESS_PROFILE || 'discord-bridge';
const PORT = parseInt(process.env.DSH_HARNESS_PORT || '3120', 10);
const HOST = '127.0.0.1';
const BASE = `http://${HOST}:${PORT}`;

const INVENTORY_INTERVAL_MS = parseInt(process.env.DSH_HARNESS_INVENTORY_MS || '60000', 10);
const TAIL_INTERVAL_MS = parseInt(process.env.DSH_HARNESS_TAIL_MS || '2000', 10);
const DELIVERY_INTERVAL_MS = parseInt(process.env.DSH_HARNESS_DELIVERY_MS || '2000', 10);
// Pending rows whose subscriber is not a live harness session are expired
// into the hub's acked archive after this long, keeping the live queue (and
// its unacked count) meaningful.
const PENDING_TTL_MS = (parseFloat(process.env.DASH_HUB_PENDING_TTL_H || '24') || 24) * 3600000;
// A delivery that fails to submit this many times is dead-lettered into the
// archive (status 'dead-lettered') instead of retrying forever.
const DELIVERY_MAX_RETRIES = parseInt(process.env.DASH_HUB_DELIVERY_MAX_RETRIES || '5', 10);
// A delivery whose subscriber is not visible to the gateway is counted once
// per scan; after this many invisible scans (~30 s at the 2 s tick) it is
// dead-lettered rather than sitting in the live queue for the 24 h TTL.
const DELIVERY_MAX_INVISIBLE = parseInt(process.env.DASH_HUB_DELIVERY_MAX_INVISIBLE || '15', 10);
// Max rows folded into one batched wake turn for a single subscriber.
const WAKE_BATCH_MAX = parseInt(process.env.DASH_HUB_WAKE_BATCH_MAX || '10', 10);
const ACTIVE_WINDOW_MS = 120000;      // sessions updated within 2 min are "hot"
const PENDING_PROMPT_WINDOW_MS = 10 * 60000;
const EVENT_CAP = 5000;
const SERVER_BOOT_TIMEOUT_MS = parseInt(process.env.DSH_HARNESS_BOOT_TIMEOUT_MS || '60000', 10);
const MAX_BACKOFF_MS = 5 * 60000;

// --- Module state ---------------------------------------------------------
let logger = console;
let baseDir = null;
let started = false;
let stopping = false;

let cookie = null;
let child = null;
let restartTimer = null;
let restartCount = 0;

let inventoryTimer = null;
let tailTimer = null;
let deliveryTimer = null;

let store = null;       // hub store (set via init opts) — the live delivery queue
let saveAll = null;     // hub saveAll (set via init opts)

const state = {
  status: 'starting',        // starting | online | offline | restarting | error
  detail: '',
  pid: null,
  startedAt: null,
  lastInventoryAt: null,
  sessions: [],
  globalSeq: 0,
};
let events = [];
let inventoryDirty = false;
let inventoryVersion = 0;
const prevTitles = new Map();      // apiId -> last seen title (null = untitled)
const lastEmittedTitle = new Map();// apiId -> last title emitted (dedupe)
const eventCursors = new Map();    // apiId -> last processed event seq
const pendingPrompts = new Map();  // apiId -> {at}
let seqSaveTimer = null;

// --- Helpers ---------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const authFile = () => path.join(baseDir, 'harness-auth.json');
const seqFile = () => path.join(baseDir, 'harness-seq.json');
const pidFile = () => path.join(baseDir, 'harness.pid');
// Server stdout log lives in the profile dir (not baseDir) so the token
// harvest path is identical whether the bridge spawned the server or
// start-harness.sh did.
const serverLog = () => path.join(profileDir(), 'server.log');

function findDshBin() {
  if (process.env.DSH_HARNESS_BIN) return process.env.DSH_HARNESS_BIN;
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const p = path.join(dir, 'dsh');
    try { if (fs.statSync(p).isFile()) return p; } catch {}
  }
  const nvmRoot = process.env.NVM_DIR || path.join(os.homedir(), '.nvm');
  try {
    const versions = fs.readdirSync(path.join(nvmRoot, 'versions', 'node')).sort().reverse();
    for (const v of versions) {
      const p = path.join(nvmRoot, 'versions', 'node', v, 'bin', 'dsh');
      if (fs.existsSync(p)) return p;
    }
  } catch {}
  return 'dsh';
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function profileDir() {
  return path.join(dshHome(), 'profiles', PROFILE);
}

/**
 * Ensure the profile can boot. `dsh web --profile X` hard-fails when
 * ~/.dsh/profiles/X is missing; a minimal package.json declaring the base
 * bundles is sufficient. The cordis.patch.yml (model routing config) is
 * copied from the bundled template when absent.
 */
function ensureProfile() {
  const dir = profileDir();
  fs.mkdirSync(dir, { recursive: true });
  const pkg = path.join(dir, 'package.json');
  if (!fs.existsSync(pkg)) {
    fs.writeFileSync(pkg, JSON.stringify({
      name: `dsh-profile-${PROFILE}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
    }, null, 2) + '\n');
    logger.log && logger.log(`📄 Wrote harness profile package.json → ${pkg}`);
  }
  const patch = path.join(dir, 'cordis.patch.yml');
  if (!fs.existsSync(patch)) {
    const template = path.join(__dirname, 'harness-patch-template.yml');
    if (fs.existsSync(template)) {
      fs.copyFileSync(template, patch);
      logger.log && logger.log(`📄 Copied cordis.patch.yml template → ${patch}`);
    }
  }
}

/**
 * Collect *KEY=... exports from ~/.bashrc so the spawned server gets the same
 * provider credentials (e.g. NVIDIA_API_KEY) an interactive shell would.
 */
function serverEnv() {
  const env = { ...process.env };
  try {
    const bashrc = fs.readFileSync(path.join(os.homedir(), '.bashrc'), 'utf8');
    for (const m of bashrc.matchAll(/^export\s+([A-Z0-9_]*KEY[A-Z0-9_]*)\s*=\s*"?([^"\n]+)"?\s*$/gm)) {
      env[m[1]] = m[2];
    }
  } catch {}
  return env;
}

/**
 * Read the most recent launch token printed in the server log. The dsh web
 * server logs a line like:  dsh web: http://127.0.0.1:3120/?token=<T>
 * The token CHANGES on every restart, so always take the last match.
 */
function readTokenFromLog() {
  try {
    const txt = fs.readFileSync(serverLog(), 'utf8');
    const all = txt.match(/token=([A-Za-z0-9\-_]+)/g);
    if (!all) return null;
    return all[all.length - 1].slice(6);
  } catch {
    return null;
  }
}

function persistSeq() {
  try { fs.writeFileSync(seqFile(), JSON.stringify({ globalSeq: state.globalSeq })); } catch {}
}
function scheduleSeqSave() {
  if (seqSaveTimer) return;
  seqSaveTimer = setTimeout(() => { seqSaveTimer = null; persistSeq(); }, 1500);
  seqSaveTimer.unref && seqSaveTimer.unref();
}

function loadPersisted() {
  try {
    const a = JSON.parse(fs.readFileSync(authFile(), 'utf8'));
    if (a && typeof a.cookie === 'string') cookie = a.cookie;
  } catch {}
  try {
    const s = JSON.parse(fs.readFileSync(seqFile(), 'utf8'));
    if (s && Number.isFinite(s.globalSeq)) state.globalSeq = s.globalSeq;
  } catch {}
}

// --- Gateway RPC client -----------------------------------------------------

async function portUp() {
  try {
    const res = await fetch(`${BASE}/`, { signal: AbortSignal.timeout(1500) });
    res.body && res.body.cancel && res.body.cancel();
    return true;
  } catch {
    return false;
  }
}

/**
 * Authenticate against the gateway: the one-time launch token can only be
 * exchanged for a session cookie via GET /connect?token=... (any other
 * forged cookie is rejected). The cookie is a 30-day HMAC and dies with the
 * server process — recovery is re-reading the token from our own log.
 */
async function authenticate() {
  const token = readTokenFromLog();
  if (!token) throw new Error('no launch token found in ' + serverLog());
  const res = await fetch(`${BASE}/connect?token=${encodeURIComponent(token)}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  const setCookies = (res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || '']).filter(Boolean);
  const authCookie = setCookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('dsh-auth-'));
  if (!authCookie) {
    throw new Error(`gateway /connect did not return an auth cookie (HTTP ${res.status})`);
  }
  cookie = authCookie;
  try { fs.writeFileSync(authFile(), JSON.stringify({ cookie, at: Date.now() })); } catch {}
}

async function gatewayFetch(url, opts) {
  return fetch(url, {
    ...opts,
    headers: { 'content-type': 'application/json', cookie: cookie || '', ...(opts.headers || {}) },
  });
}

/**
 * Call a gateway RPC. Wire format:
 *   POST /api/<method>  {"type":"client-request","rpcId":...,"method":<method>,
 *                        "payload":{"args":{...one plain object...}}}
 * On 401 (dead cookie after a server restart) re-authenticate and retry once.
 */
async function rpc(method, arg, timeoutMs = 8000) {
  const body = JSON.stringify({
    type: 'client-request',
    rpcId: `hb-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    method,
    payload: { args: arg || {} },
  });
  let res;
  try {
    res = await gatewayFetch(`${BASE}/api/${method}`, {
      method: 'POST', body, signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw Object.assign(new Error(`gateway unreachable: ${e.message}`), { code: 'unreachable' });
  }
  if (res.status === 401) {
    await authenticate();
    try {
      res = await gatewayFetch(`${BASE}/api/${method}`, {
        method: 'POST', body, signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw Object.assign(new Error(`gateway unreachable: ${e.message}`), { code: 'unreachable' });
    }
  }
  if (res.status === 401) throw new Error('gateway auth failed (401) after re-authenticate');
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j || !j.result || !j.result.ok) {
    const err = (j && j.result && j.result.error) || j || { message: `HTTP ${res.status}` };
    throw new Error(`${method} failed: ${err.message || JSON.stringify(err).slice(0, 200)}`);
  }
  return j.result.value;
}

// --- Server lifecycle -------------------------------------------------------

function spawnServer() {
  ensureProfile();
  const logFd = fs.openSync(serverLog(), 'a');
  const bin = findDshBin();
  logger.log && logger.log(`🚀 Spawning harness server: ${bin} --profile ${PROFILE} --port ${PORT}`);
  child = spawn(bin, ['--profile', PROFILE, '--port', String(PORT), '--no-open'], {
    env: serverEnv(),
    stdio: ['ignore', logFd, logFd],
    detached: true,
  });
  child.unref && child.unref();
  state.pid = child.pid;
  try { fs.writeFileSync(pidFile(), String(child.pid) + '\n'); } catch {}
  child.on('error', (err) => {
    logger.error && logger.error(`❌ Harness server spawn error: ${err.message}`);
    markOffline(`spawn error: ${err.message}`);
  });
  child.on('exit', (code) => {
    if (stopping || code === 0) return;
    logger.warn && logger.warn(`⚠️ Harness server exited (code ${code}); scheduling restart`);
    markOffline(`exited code ${code}`);
  });
}

async function ensureServer() {
  let waited = 0;
  while (waited < SERVER_BOOT_TIMEOUT_MS) {
    if (await portUp()) break;
    if (!child || child.exitCode !== null) spawnServer();
    await sleep(1000);
    waited += 1000;
  }
  if (!(await portUp())) throw new Error(`harness server did not come up within ${SERVER_BOOT_TIMEOUT_MS / 1000}s`);
  // Auth retry loop: on slow boots (profile webserver patches, heavy plugin
  // loads) the port accepts connections — or the token line lands in the log —
  // before /connect is ready to exchange a cookie, and launch tokens are
  // one-time, so a single-shot authenticate loses the race. Retry for up to
  // 90s, re-reading the freshest token each attempt.
  let authErr;
  for (let i = 0; i < 60; i++) {
    if (!child || child.exitCode !== null) spawnServer();
    try {
      await authenticate();
      authErr = null;
      break;
    } catch (e) { authErr = e; }
    await sleep(1500);
  }
  if (authErr) throw authErr;
  const token = readTokenFromLog();
  try {
    const st = fs.readFileSync(pidFile(), 'utf8');
    state.pid = parseInt(st, 10) || state.pid;
  } catch {}
  state.startedAt = Date.now();
  state.status = 'online';
  state.detail = token ? 'online (cookie auth)' : 'online (token not found in log)';
  restartCount = 0;
  logger.log && logger.log(`✅ Harness server online: ${BASE} (pid ${state.pid || 'unknown'})`);
}

function stopLoops() {
  if (inventoryTimer) { clearInterval(inventoryTimer); inventoryTimer = null; }
  if (tailTimer) { clearInterval(tailTimer); tailTimer = null; }
  if (deliveryTimer) { clearInterval(deliveryTimer); deliveryTimer = null; }
}

function scheduleRestart(baseDelayMs) {
  if (restartTimer || stopping) return;
  const delay = Math.min(baseDelayMs * 2 ** restartCount, MAX_BACKOFF_MS);
  state.status = 'restarting';
  state.detail = `retrying in ${Math.round(delay / 1000)}s`;
  restartTimer = setTimeout(async () => {
    restartTimer = null;
    restartCount += 1;
    try {
      if (child && child.exitCode === null) {
        try { process.kill(child.pid, 'SIGTERM'); } catch {}
      }
      stopLoops();
      cookie = null;
      await ensureServer();
      startLoops();
    } catch (e) {
      state.status = 'error';
      state.detail = e.message;
      logger.error && logger.error(`❌ Harness restart failed: ${e.message}`);
      scheduleRestart(5000);
    }
  }, delay);
  restartTimer.unref && restartTimer.unref();
}

function markOffline(detail) {
  if (state.status === 'restarting' || state.status === 'offline' || stopping) return;
  state.status = 'offline';
  state.detail = detail;
  logger.warn && logger.warn(`⚠️ Harness offline: ${detail}`);
  scheduleRestart(10000);
}

// --- Event feed --------------------------------------------------------------

function emitEvent(evt) {
  evt.globalSeq = ++state.globalSeq;
  evt.ts = Date.now();
  if (evt.kind === 'title') lastEmittedTitle.set(evt.apiId, evt.title);
  events.push(evt);
  if (events.length > EVENT_CAP) events.splice(0, events.length - EVENT_CAP);
  scheduleSeqSave();
}

function contentText(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const c of content) {
    if (c && c.type === 'text' && typeof c.text === 'string' && c.text.trim()) parts.push(c.text);
  }
  return parts.join('\n\n');
}

function extractAssistantText(data) {
  return contentText(data && data.message && data.message.content);
}

/**
 * Translate one gateway event record (session/events) into relay events.
 * Primary source of assistant text is assistant/message (final message of a
 * step); assistant/attempt finish failures surface as errors; session/title
 * is deduped against the inventory diff.
 */
function processEventRecord(apiId, ev) {
  const type = ev && ev.type;
  if (type === 'assistant/message') {
    const text = extractAssistantText(ev.data);
    if (text) emitEvent({ kind: 'assistant', apiId, text });
  } else if (type === 'session/title') {
    const t = ev.data && ev.data.title;
    if (t && lastEmittedTitle.get(apiId) !== t) {
      emitEvent({ kind: 'title', apiId, title: t, text: t });
    }
  } else if (type === 'assistant/attempt') {
    const stream = (ev.data && ev.data.stream) || [];
    for (const item of stream) {
      const chunk = item && item.chunk;
      if (chunk && chunk.type === 'finish' && chunk.reason && chunk.reason.failure && chunk.reason.failure.message) {
        emitEvent({ kind: 'error', apiId, text: chunk.reason.failure.message });
      }
    }
  } else if (type === 'turn/end') {
    emitEvent({ kind: 'turn_end', apiId });
  } else if (type === 'command/run') {
    const d = ev.data || {};
    if (d.name) emitEvent({ kind: 'command_run', apiId, commandId: d.commandId, text: '/' + d.name });
  } else if (type === 'command/done') {
    const d = ev.data || {};
    emitEvent({
      kind: 'command_done',
      apiId,
      commandId: d.commandId,
      outcome: d.kind === 'error' ? 'error' : 'success',
      text: (typeof d.text === 'string' && d.text) || '',
    });
  }
}

// --- Inventory ----------------------------------------------------------------

function readWorkspaceState() {
  // The GUI sidebar is driven by ~/.dsh/storages/workspace.json: sessions are
  // grouped under tables.workspaces.*.sessionIds and archived sessions live in
  // global.archivedSessionIds. Fall back to the legacy flat layout when the
  // storages file is absent.
  try {
    const ws = JSON.parse(fs.readFileSync(path.join(dshHome(), 'storages', 'workspace.json'), 'utf8'));
    const archived = new Set(ws && ws.global && ws.global.archivedSessionIds || []);
    const members = new Set();
    for (const w of Object.values((ws && ws.tables && ws.tables.workspaces) || {})) {
      for (const id of (w && w.sessionIds) || []) members.add(id);
    }
    return { archived, members };
  } catch {
    try {
      const legacy = JSON.parse(fs.readFileSync(path.join(dshHome(), 'workspace.json'), 'utf8'));
      return {
        archived: new Set(legacy && legacy.global && legacy.global.archivedSessionIds || []),
        members: new Set(),
      };
    } catch {
      return { archived: new Set(), members: new Set() };
    }
  }
}

let refreshing = false; // reentrancy guard: REST endpoint + interval may overlap

// Sessions created through this bridge, kept visible for a grace window so a
// fresh (blank) session's Discord channel survives the first inventory
// refreshes before it lands in a workspace's sessionIds list.
const RECENT_CREATE_GRACE_MS = parseInt(process.env.DSH_HARNESS_CREATE_GRACE_MS || String(15 * 60 * 1000), 10);
const recentCreates = new Map(); // apiId -> expiresAt (ms)

async function refreshInventory() {
  if (refreshing) return;
  refreshing = true;
  return runInventoryRefresh().finally(() => { refreshing = false; });
}

async function runInventoryRefresh() {
  // Descriptor names the (reserved, mostly empty) arg field `_request`.
  const value = await rpc('session/list', { _request: {} }, 15000);
  const items = (value && value.items) || (Array.isArray(value) ? value : []);
  const wsState = readWorkspaceState();
  const archived = wsState.archived;
  for (const [id, exp] of recentCreates) if (exp <= Date.now()) recentCreates.delete(id);
  let sessions = items.map((it) => {
    const proj = (it && it.projections && it.projections.values) || {};
    const apiId = String(it.sessionId);
    return {
      apiId,
      id: apiId.replace(/^session-/, ''),
      title: proj.title || null,
      cwd: it.cwd || null,
      running: !!it.running,
      updatedAt: it.updatedAt || null,
      agentPreset: proj.agentPreset || null,
      agentAvailable: it.agentAvailable === true,
      blank: !!it.blank,
      origin: it.origin || null,
      archived: archived.has(apiId) || archived.has(apiId.replace(/^session-/, '')),
    };
  });
  // Mirror the DSH GUI sidebar exactly (validated 2026-11-17 against the
  // live 36-session ground truth): a session is visible iff it is a member of
  // a stored workspace (tables.workspaces.*.sessionIds in
  // ~/.dsh/storages/workspace.json), is not archived, is not a subagent
  // session, and is not a blank placeholder. `agentAvailable` alone is NOT
  // reproducible cross-process (it is true only where an Agent is attached in
  // that process), so sessions currently running in this gateway or freshly
  // created within the grace window are always kept as a safety net.
  // Set DSH_HARNESS_FILTER=0 to expose every session.
  const filterEnabled =
    process.env.DSH_HARNESS_FILTER !== '0' && process.env.DSH_HARNESS_FILTER !== 'false';
  if (filterEnabled) {
    const before = sessions.length;
    sessions = sessions.filter((s) => {
      if (s.archived) return false;
      if (s.origin === 'subagent') return false;
      if (s.agentAvailable || s.running) return true;
      if (recentCreates.has(s.apiId)) return true;
      return wsState.members.has(s.apiId) && !s.blank;
    });
    if (sessions.length !== before) {
      logger.log && logger.log(`🔍 visible-session filter: ${before} → ${sessions.length} sessions`);
    }
  }
  // Rename diff → title events (covers GUI/CLI renames missed by the tail).
  for (const s of sessions) {
    const prev = prevTitles.has(s.apiId) ? prevTitles.get(s.apiId) : undefined;
    if (prev !== undefined && s.title && prev !== s.title && lastEmittedTitle.get(s.apiId) !== s.title) {
      emitEvent({ kind: 'title', apiId: s.apiId, title: s.title, text: s.title, source: 'inventory' });
    }
    prevTitles.set(s.apiId, s.title || null);
  }
  for (const apiId of [...eventCursors.keys()]) {
    if (!sessions.some((s) => s.apiId === apiId)) eventCursors.delete(apiId);
  }
  state.sessions = sessions;
  state.lastInventoryAt = Date.now();
  inventoryDirty = true;
  inventoryVersion += 1;
  if (state.status !== 'error' && state.status !== 'restarting') {
    state.status = 'online';
    state.detail = `${sessions.length} sessions`;
  }
  logger.log && logger.log(`📚 Harness inventory: ${sessions.length} sessions (${sessions.filter((s) => s.archived).length} archived)`);
}

// --- Event tailing --------------------------------------------------------------

function activeSessionIds() {
  const nowMs = Date.now();
  const ids = new Set();
  for (const s of state.sessions) {
    if (s.running) ids.add(s.apiId);
    else if (s.updatedAt && nowMs - s.updatedAt < ACTIVE_WINDOW_MS) ids.add(s.apiId);
  }
  for (const [apiId, p] of pendingPrompts) {
    if (nowMs - p.at < PENDING_PROMPT_WINDOW_MS) ids.add(apiId);
    else pendingPrompts.delete(apiId);
  }
  return [...ids];
}

async function tailActiveSessions() {
  const ids = activeSessionIds();
  for (const apiId of ids) {
    let value;
    try {
      value = await rpc('session/events', {
        request: { address: { kind: 'session', sessionId: apiId }, maxMessages: 300 },
      }, 8000);
    } catch (e) {
      if (e.code === 'unreachable') { markOffline(e.message); return; }
      continue; // transient per-session failure; retry next tick
    }
    const tailCursor = (value && value.cursor) || 0;
    const records = ((value && value.records) || [])
      .filter((r) => r && r.event && Number.isFinite(r.event.seq));
    if (!eventCursors.has(apiId)) {
      // First sight of this session: anchor at the tail so we never replay
      // history; subsequent tails emit only genuinely new events.
      eventCursors.set(apiId, tailCursor);
      continue;
    }
    const lastSeq = eventCursors.get(apiId);
    const fresh = records
      .filter((r) => r.event.seq > lastSeq && r.event.seq <= tailCursor)
      .sort((a, b) => a.event.seq - b.event.seq);
    for (const r of fresh) {
      processEventRecord(apiId, r.event);
      eventCursors.set(apiId, r.event.seq);
    }
    if (fresh.length) logger.log && logger.log(`📥 Tail ${apiId}: ${fresh.length} new event(s) (cursor → ${eventCursors.get(apiId)})`);
  }
}

// --- Actions ------------------------------------------------------------------

async function createSession(opts) {
  const request = {};
  if (opts && opts.cwd) request.cwd = opts.cwd;
  if (opts && opts.agentPreset) request.agentPreset = opts.agentPreset;
  const value = await rpc('session/create', { request }, 15000);
  const apiId = (value && (value.sessionId || (value.session && value.session.id) || value.id)) || null;
  if (!apiId) throw new Error('session/create returned no id: ' + JSON.stringify(value).slice(0, 200));
  recentCreates.set(apiId, Date.now() + RECENT_CREATE_GRACE_MS);
  try { await refreshInventory(); } catch {}
  return apiId;
}

async function promptSession(apiId, text, mode) {
  const known = state.sessions.some((s) => s.apiId === apiId);
  if (!known) throw new Error(`unknown session: ${apiId}`);
  // The tail loop anchors first-seen sessions at their current tail. An idle
  // session that only becomes "active" through this prompt would otherwise
  // anchor past its own prompt events on the first tick; anchor now, before
  // the prompt is submitted, so its events land after the cursor. Same fix as
  // commandSession — the wake-loop delivery path needs it too: a failed turn
  // can end before the pending-prompt window opens, so the anchor would
  // swallow the error event and the Discord channel never gets its ⚠️ post.
  if (!eventCursors.has(apiId)) {
    try {
      const value = await rpc('session/events', {
        request: { address: { kind: 'session', sessionId: apiId }, maxMessages: 300 },
      }, 8000);
      eventCursors.set(apiId, (value && value.cursor) || 0);
    } catch { /* next tail tick will anchor */ }
  }
  const requestId = `hb-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  let value;
  try {
    value = await rpc('session/prompt', {
      request: { requestId, sessionId: apiId, mode: mode || 'queue', content: [{ type: 'text', text }] },
    }, 15000);
  } catch (error) {
    // Write-handle ownership is global per session across dsh processes: a
    // session open in the GUI (or any CLI) rejects prompts from this gateway.
    if (/active write handle/i.test((error && error.message) || '')) {
      const busy = new Error(
        `session ${apiId} is busy: another client holds its write handle (e.g. it is open in the DSH GUI). Try again shortly.`
      );
      busy.busy = true;
      throw busy;
    }
    throw error;
  }
  pendingPrompts.set(apiId, { at: Date.now() });
  return value;
}

// Execute a DSH slash command server-side — the same `commands/execute` RPC
// the GUI composer uses. An admission miss (invalid syntax or unknown name)
// resolves to undefined without logging anything; a hit resolves to the
// settled CommandExecution. Arms the pending-prompt window so the event tail
// is guaranteed to pick up the command/run + command/done events.
async function commandSession(apiId, line) {
  const known = state.sessions.some((s) => s.apiId === apiId);
  if (!known) throw new Error(`unknown session: ${apiId}`);
  pendingPrompts.set(apiId, { at: Date.now() });
  // The tail loop anchors first-seen sessions at their current tail. An idle
  // session that only becomes "active" through this command would otherwise
  // anchor past its own command events on the first tick; anchor now, before
  // the command is submitted, so its run/done events land after the cursor.
  if (!eventCursors.has(apiId)) {
    try {
      const value = await rpc('session/events', {
        request: { address: { kind: 'session', sessionId: apiId }, maxMessages: 300 },
      }, 8000);
      eventCursors.set(apiId, (value && value.cursor) || 0);
    } catch { /* next tail tick will anchor */ }
  }
  return rpc('commands/execute', { agentId: apiId, line, submittedAttachments: [] }, 30000);
}

// --- Queue wake loop -----------------------------------------------------------
// Drains the hub's LIVE delivery queue. Topic messages addressed to a live
// harness session (wake_policy 'immediate') are injected with the same '/'
// command admission as a GUI send, then acked — which pops them out of the
// live queue into the hub's acked archive. Pending rows whose subscriber is
// not a live session are expired into the archive after PENDING_TTL_MS.

function composeQueueMessage(b) {
  let text = (b && b.summary) || '';
  if (b && b.payload_ref) {
    try {
      if (fs.existsSync(b.payload_ref)) {
        const content = fs.readFileSync(b.payload_ref, 'utf8').slice(0, 50000);
        text = text ? `${text}\n\n${content}` : content;
      } else {
        text = text ? `${text}\n\n[artifact: ${b.payload_ref}]` : `[artifact: ${b.payload_ref}]`;
      }
    } catch { /* payload unreadable — summary only */ }
  }
  if (b && b.name && b.name !== 'default') text = `[topic:${b.name}] ${text}`;
  return text;
}

// Submit text to a session with GUI-parity command handling: a '/'-prefixed
// line is admitted as a DSH slash command first; unknown commands and free
// text fall through to an ordinary prompt. Throws for unknown sessions.
async function submitText(apiId, text, mode) {
  if (typeof text === 'string' && text.startsWith('/')) {
    try {
      const value = await commandSession(apiId, text);
      if (value !== undefined) return { accepted: true, command: true, value: value || null };
    } catch (error) {
      if (/unknown session/i.test((error && error.message) || '')) throw error;
      // Timeout / transient RPC failure: the command may still be running
      // server-side; the event tail will deliver its result.
      return { accepted: true, command: true, pending: true, value: null };
    }
  }
  const value = await promptSession(apiId, text, mode);
  return { accepted: true, value: value || null };
}

// Move a live-queue row to the archive as dead-lettered. Returns false if
// the row is already gone (acked/expired earlier in the same tick).
function deadLetterDelivery(d, reason) {
  const archived = store.expireDelivery(d.id, null);
  if (!archived) return false;
  archived.status = 'dead-lettered';
  archived.dead_letter_reason = reason;
  archived.dead_lettered_at = new Date().toISOString();
  saveAll && saveAll();
  const n = (d.retry_count && d.retry_count > 0)
    ? `after ${d.retry_count} retries`
    : `after ${d.invisible_count || 1} invisible scans`;
  logger.log && logger.log(`⛔ dead-lettered delivery ${d.id} ${n}: ${reason}`);
  return true;
}

// Bump a failed row's retry count and either dead-letter it (cap reached) or
// schedule the next attempt with capped exponential backoff.
function recordDeliveryFailure(d, error, batched) {
  d.retry_count = (d.retry_count || 0) + 1;
  if (d.retry_count >= DELIVERY_MAX_RETRIES) {
    deadLetterDelivery(d, (error && error.message) || String(error));
  } else {
    d.next_attempt_at = new Date(Date.now() + Math.min(30000, 1000 * 2 ** Math.min(d.retry_count, 5))).toISOString();
    logger.log && logger.log(`${batched ? '⚠️ batched queue delivery' : '⚠️ queue delivery'} to ${d.subscriber_id} failed (retry ${d.retry_count}): ${(error && error.message) || error}`);
  }
}

async function tickDeliveries() {
  if (!store || !Array.isArray(store.deliveries) || typeof store.ackDelivery !== 'function') return;
  try {
    const now = Date.now();
    const live = new Set(state.sessions.map(s => s.apiId));
    // F2: group due rows by subscriber so each consumer gets ONE wake turn.
    const dueBySubscriber = new Map(); // subscriberId -> [row, ...]

    for (const d of [...store.deliveries]) {
      if (!store.deliveries.includes(d)) continue; // acked/expired earlier this tick
      const isReceive = Boolean(d.broadcast_id);
      const knownConsumer = isReceive && live.has(d.subscriber_id);
      if (knownConsumer && state.status === 'online') {
        if (d.wake_policy && d.wake_policy !== 'immediate') continue; // batched/scheduled: poll-only for now
        if (d.deliver_at && now < new Date(d.deliver_at).getTime()) continue;
        if (d.next_attempt_at && now < new Date(d.next_attempt_at).getTime()) continue;
        if (!store.broadcasts.find(x => x.id === d.broadcast_id)) continue;
        if (!dueBySubscriber.has(d.subscriber_id)) dueBySubscriber.set(d.subscriber_id, []);
        dueBySubscriber.get(d.subscriber_id).push(d);
        continue;
      }
      if (knownConsumer && state.status !== 'online') continue; // gateway down: stay pending (TTL backstop below)
      if (isReceive && !knownConsumer) {
        // F1: subscriber not visible to the gateway (hub-only session, or
        // deleted): count scans instead of skipping silently.
        d.invisible_count = (d.invisible_count || 0) + 1;
        if (d.invisible_count >= DELIVERY_MAX_INVISIBLE) {
          deadLetterDelivery(d, `subscriber ${d.subscriber_id} not visible to gateway (hub-only session?)`);
        } else {
          saveAll && saveAll();
        }
        continue;
      }
      if (now - new Date(d.created_at).getTime() > PENDING_TTL_MS) {
        store.expireDelivery(d.id, 'no live consumer after pending TTL');
        logger.log && logger.log(`⌛ expired queued delivery ${d.id} for ${d.subscriber_id}`);
      }
    }

    // F2: one gateway turn per subscriber, folding up to WAKE_BATCH_MAX rows.
    for (const [apiId, rows] of dueBySubscriber) {
      const batch = rows.slice(0, WAKE_BATCH_MAX);
      if (batch.length === 1) {
        const d = batch[0];
        const b = store.broadcasts.find(x => x.id === d.broadcast_id);
        if (!b) continue;
        const text = composeQueueMessage(b);
        try {
          const result = await submitText(apiId, text);
          if (result && result.accepted) {
            store.ackDelivery(d.id, 'harness-bridge');
            logger.log && logger.log(`📨 queue → ${apiId} ${text.slice(0, 120)}`);
          }
        } catch (error) {
          recordDeliveryFailure(d, error, false);
          saveAll && saveAll();
        }
        continue;
      }
      const lines = batch.map(d => {
        const b = store.broadcasts.find(x => x.id === d.broadcast_id);
        const summary = ((b && b.summary) || '').replace(/\s+/g, ' ').trim().slice(0, 200) || '(no summary)';
        return `- [${(b && b.name) || d.broadcast_id}] ${summary}`;
      });
      const text = `Batched wake — ${batch.length} delivery(s):\n${lines.join('\n')}`;
      try {
        const result = await submitText(apiId, text);
        if (result && result.accepted) {
          for (const d of batch) store.ackDelivery(d.id, 'harness-bridge');
          logger.log && logger.log(`📨 batched queue → ${apiId} (${batch.length} rows)`);
        }
      } catch (error) {
        // The rows travel together: a busy/failed turn fails all of them.
        for (const d of batch) recordDeliveryFailure(d, error, true);
        saveAll && saveAll();
      }
    }
  } catch (e) {
    logger.log && logger.log(`⚠️ delivery tick failed: ${(e && e.message) || e}`);
  }
}

async function renameSession(apiId, title) {
  return rpc('session/rename', { request: { sessionId: apiId, title } }, 10000);
}

async function sessionState(apiId) {
  return rpc('session/state', { request: { sessionId: apiId } }, 10000);
}

/**
 * Pull the visible conversation history of a session straight from the
 * gateway's event log (the same source tailActiveSessions consumes). Only real
 * user messages (source.kind === 'user') and final assistant messages are
 * returned — injected runtime-context / skill-catalog / time-context snapshots
 * are noise for a chat UI. Returns the last `limit` visible messages in order.
 */
async function sessionMessages(apiId, limit) {
  const max = Math.max(1, Math.min(limit || 15, 60));
  const value = await rpc('session/events', {
    request: { address: { kind: 'session', sessionId: apiId }, maxMessages: 300 },
  }, 10000);
  const records = ((value && value.records) || []).filter((r) => r && r.event);
  const out = [];
  for (const r of records) {
    const ev = r.event;
    if (ev.type === 'user/message') {
      const src = ev.data && ev.data.source;
      if (!src || src.kind !== 'user') continue;
      const text = contentText(ev.data && ev.data.content);
      if (text) out.push({ role: 'user', text, seq: ev.seq });
    } else if (ev.type === 'assistant/message') {
      const text = extractAssistantText(ev.data);
      if (text) out.push({ role: 'assistant', text, seq: ev.seq });
    }
  }
  return out.slice(-max);
}

// --- REST dispatch ---------------------------------------------------------------

function status() {
  return {
    status: state.status,
    detail: state.detail,
    profile: PROFILE,
    port: PORT,
    pid: state.pid,
    sessions: state.sessions.length,
    lastInventoryAt: state.lastInventoryAt,
    cursor: state.globalSeq,
    startedAt: state.startedAt,
  };
}

/**
 * Handle hub HTTP requests. Returns true when the request was ours.
 * ctx: {pathname, method, sendJson, parseBody}
 */
async function handle(req, res, ctx) {
  const { pathname, method, sendJson, parseBody } = ctx;
  if (!pathname.startsWith('/harness')) return false;
  try {
    if (method === 'GET' && pathname === '/harness/status') {
      sendJson(res, 200, status());
      return true;
    }
    if (method === 'GET' && pathname === '/harness/sessions') {
      // Live list: the bot polls this endpoint every tick, so refresh from the
      // gateway first (guarded + cheap over localhost). The background inventory
      // loop still runs every INVENTORY_INTERVAL_MS for rename diffs + pruning.
      await refreshInventory().catch(() => {});
      sendJson(res, 200, { online: state.status === 'online', sessions: state.sessions });
      return true;
    }
    if (method === 'POST' && pathname === '/harness/sessions') {
      const body = await parseBody(req);
      const apiId = await createSession({ cwd: body.cwd, agentPreset: body.agentPreset });
      sendJson(res, 200, { apiId });
      return true;
    }
    if (method === 'GET' && pathname === '/harness/poll') {
      const since = parseInt(new URL(req.url, 'http://127.0.0.1').searchParams.get('since') || '0', 10);
      const out = {
        events: since <= state.globalSeq ? events.filter((e) => e.globalSeq > since) : [],
        cursor: state.globalSeq,
        resync: since > state.globalSeq,
        inventory: { dirty: inventoryDirty, version: inventoryVersion },
        status: state.status,
      };
      inventoryDirty = false;
      sendJson(res, 200, out);
      return true;
    }
    // Dual session-id formats: new gateway sessions are `session-<uuid>`,
    // pre-existing on-disk sessions are bare `<uuid>`. Accept both — the raw
    // id is passed straight through to the gateway, which knows each shape.
    const m = pathname.match(/^\/harness\/sessions\/((?:session-)?[0-9a-f]{8}-[0-9a-f-]+)\/(state|messages|prompt|rename)$/);
    if (m) {
      const apiId = m[1];
      const action = m[2];
      if (method === 'GET' && action === 'state') {
        sendJson(res, 200, await sessionState(apiId));
        return true;
      }
      if (method === 'GET' && action === 'messages') {
        const qs = new URL(req.url, 'http://127.0.0.1').searchParams;
        const limit = parseInt(qs.get('limit') || '15', 10);
        sendJson(res, 200, { apiId, messages: await sessionMessages(apiId, limit) });
        return true;
      }
      if (method === 'POST' && action === 'prompt') {
        const body = await parseBody(req);
        if (!body.text) { sendJson(res, 400, { error: 'text is required' }); return true; }
        // GUI parity for '/' command admission (also used by the queue wake
        // loop so topic messages can carry slash commands).
        const result = await submitText(apiId, body.text, body.mode);
        sendJson(res, 200, result);
        return true;
      }
      if (method === 'POST' && action === 'rename') {
        const body = await parseBody(req);
        if (!body.title) { sendJson(res, 400, { error: 'title is required' }); return true; }
        const value = await renameSession(apiId, body.title);
        sendJson(res, 200, { ok: true, value: value || null });
        return true;
      }
    }
    sendJson(res, 404, { error: 'unknown harness route', pathname });
    return true;
  } catch (error) {
    const status_ = /unknown session/i.test(error.message || '') ? 404 : 502;
    sendJson(res, status_, { error: error.message || String(error) });
    return true;
  }
}

// --- Boot ----------------------------------------------------------------------

function startLoops() {
  stopLoops();
  const tickInventory = async () => {
    try {
      await refreshInventory();
    } catch (e) {
      if (e.code === 'unreachable') markOffline(e.message);
      else if (state.status === 'online') state.detail = `inventory error: ${e.message}`;
    }
  };
  const tickTail = async () => {
    if (state.status !== 'online') return;
    try {
      await tailActiveSessions();
    } catch (e) {
      if (e && e.code === 'unreachable') markOffline(e.message);
      else logger.log && logger.log(`⚠️ tail tick failed: ${(e && e.message) || e}`);
    }
  };
  tickInventory();
  inventoryTimer = setInterval(tickInventory, INVENTORY_INTERVAL_MS);
  tailTimer = setInterval(tickTail, TAIL_INTERVAL_MS);
  deliveryTimer = setInterval(tickDeliveries, DELIVERY_INTERVAL_MS);
  inventoryTimer.unref && inventoryTimer.unref();
  tailTimer.unref && tailTimer.unref();
  deliveryTimer.unref && deliveryTimer.unref();
}

function init(opts) {
  if (started) return;
  started = true;
  logger = (opts && opts.logger) || console;
  store = (opts && opts.store) || null;
  saveAll = (opts && opts.saveAll) || null;
  baseDir = (opts && opts.baseDir) || path.join(process.cwd(), '.dsh-coord-hub');
  fs.mkdirSync(baseDir, { recursive: true });
  loadPersisted();
  state.status = 'starting';
  state.detail = 'booting';
  (async () => {
    try {
      await ensureServer();
      startLoops();
    } catch (e) {
      state.status = 'error';
      state.detail = e.message;
      logger.error && logger.error(`❌ Harness bridge init failed: ${e.message}`);
      scheduleRestart(5000);
    }
  })();
}

function stop() {
  stopping = true;
  stopLoops();
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (child && child.exitCode === null) {
    try { process.kill(child.pid, 'SIGTERM'); } catch {}
  }
  persistSeq();
}

export { init, stop, status, handle };
