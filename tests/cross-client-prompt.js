#!/usr/bin/env node
/**
 * Cross-client DSH session prompt — a standalone, self-contained client that
 * reproduces the EXACT wire format the harness-bridge (coord-core) uses to
 * drive a DSH web session from an EXTERNAL process (i.e. not the GUI, and not
 * the same dsh process that owns the session).
 *
 * End to end it does:
 *   1. Mint an auth cookie (token-to-cookie) from the profile's server.log.
 *   2. Create a fresh session (session/create)            -> apiId
 *   3. Anchor the event cursor (session/events) BEFORE the prompt, so only the
 *      prompt's own events are picked up (no history replay).
 *   4. Prompt the session (session/prompt, mode queue|steer) -> { accepted }
 *   5. Poll session/events until turn/end; print the assistant text.
 *
 * Every RPC body is printed verbatim, so the wire format is fully documented
 * and reproducible from this single file. The envelope is:
 *
 *   POST /api/<method>
 *   { "type":"client-request", "rpcId":<str>, "method":<method>,
 *     "payload": { "args": { ...one plain object... } } }
 *   response: { "type":"server-response", "rpcId":<str>,
 *               "result": { "ok":true, "value":{...} } }
 *
 * Env overrides:
 *   DSH_BASE         gateway base URL   (default http://127.0.0.1:3088)
 *   DSH_PROFILE_DIR  profile dir w/ server.log (default ~/.dsh/profiles/pwtest-audit2)
 *   DSH_TEXT         prompt text        (default a short echo)
 *   DSH_MODE         queue | steer      (default queue)
 *   DSH_CWD          working dir for the created session (default /mnt/f/ai)
 *   DSH_SESSION_ID   reuse an existing session id instead of creating one
 *   DSH_POLL_MS      event-poll interval (default 1500)
 *   DSH_DEADLINE_MS  max time to wait for turn/end (default 90000)
 */
'use strict';
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const BASE = (process.env.DSH_BASE || 'http://127.0.0.1:3088').replace(/\/+$/, '');
const HOST = '127.0.0.1';
const PORT = Number((BASE.match(/:(\d+)$/) || [])[1] || 3088);
const PROFILE_DIR = process.env.DSH_PROFILE_DIR
  || path.join(os.homedir(), '.dsh/profiles/pwtest-audit2');
const TEXT = process.env.DSH_TEXT || 'Reply with exactly: cross-client OK.';
const MODE = process.env.DSH_MODE || 'queue';
const CWD = process.env.DSH_CWD || '/mnt/f/ai';
const POLL_MS = Number(process.env.DSH_POLL_MS || 1500);
const DEADLINE_MS = Number(process.env.DSH_DEADLINE_MS || 90000);

let cookie = '';

const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Auth: token-to-cookie ----------------------------------------------------
// The gateway has no stable token file; each minted token is logged as
// `token=<value>` in the profile's server.log. The newest such token is the
// currently-valid one. Hitting `/?token=<t>` sets the `dsh-auth-<hash>=<t>`
// cookie we send on every request.
function newestToken() {
  const p = path.join(PROFILE_DIR, 'server.log');
  if (!fs.existsSync(p)) return null;
  const m = fs.readFileSync(p, 'utf8').match(/token=([A-Za-z0-9_-]{20,})/g);
  return m ? m[m.length - 1].slice('token='.length) : null;
}
function mint() {
  const token = newestToken();
  if (!token) throw new Error('no auth token found in ' + p() + '/server.log');
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port: PORT, path: '/?token=' + token }, (res) => {
      res.resume();
      const sc = res.headers['set-cookie'] || [];
      const auth = sc.find((c) => c.startsWith('dsh-auth-'));
      resolve(auth ? auth.split(';')[0] : 'dsh_token=' + token);
    });
    req.on('error', () => resolve('dsh_token=' + token));
  });
}
function p() { return PROFILE_DIR; }
async function authenticate() {
  cookie = await mint();
  const [k, v] = cookie.split('=');
  log(`  cookie   = ${k}=${(v || '').slice(0, 10)}…`);
}

// --- RPC envelope -------------------------------------------------------------
function rpcId() { return `cc-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`; }
async function post(method, args, timeoutMs = 15000) {
  const body = JSON.stringify({
    type: 'client-request',
    rpcId: rpcId(),
    method,
    payload: { args: args || {} },
  });
  log(`\n  -> POST ${BASE}/api/${method}`);
  log(`     body  : ${body}`);
  const res = await fetch(BASE + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const t = await res.text();
  let j; try { j = JSON.parse(t); } catch { j = t; }
  log(`  <- HTTP ${res.status}  ${String(t).slice(0, 300)}`);
  if (res.status === 401) return { status: 401, unauth: true, body: j };
  return { status: res.status, body: j };
}
async function rpc(method, arg, timeoutMs = 15000) {
  let r = await post(method, arg, timeoutMs);
  if (r.unauth) { await authenticate(); r = await post(method, arg, timeoutMs); }
  if (r.status === 401) throw new Error(`${method}: 401 after re-authenticate`);
  const j = r.body;
  if (r.status >= 400 || !j || !j.result || !j.result.ok) {
    const err = (j && j.result && j.result.error) || j || { message: `HTTP ${r.status}` };
    const msg = (err && err.message) || JSON.stringify(err).slice(0, 300);
    const e = new Error(`${method} failed: ${msg}`);
    e.busy = /active write handle|writer-held|is busy|another client|already owned/i.test(msg);
    throw e;
  }
  return j.result.value;
}

// --- Event text extraction (mirrors the bridge) --------------------------------
function contentText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string' && c.text.trim())
    .map((c) => c.text).join('\n\n');
}
const assistantText = (ev) => contentText(ev && ev.data && ev.data.message && ev.data.message.content);

// --- Main ----------------------------------------------------------------------
async function main() {
  log('=== Cross-client DSH prompt client ===');
  log(`base     = ${BASE}`);
  log(`profile  = ${PROFILE_DIR}`);
  log(`mode     = ${MODE}`);
  await authenticate();

  // 1. Create (or reuse) a session.
  let apiId = process.env.DSH_SESSION_ID;
  if (!apiId) {
    const v = await rpc('session/create', { request: { cwd: CWD } }, 15000);
    apiId = v && (v.sessionId || (v.session && v.session.id) || v.id);
    if (!apiId) throw new Error('session/create returned no id');
  }
  log(`\n  apiId    = ${apiId}`);

  // 2. Anchor the event cursor BEFORE prompting.
  const anchor = await rpc('session/events', {
    request: { address: { kind: 'session', sessionId: apiId }, maxMessages: 300 },
  }, 8000);
  let cursor = (anchor && anchor.cursor) || 0;
  let lastSeq = cursor;
  log(`\n  anchored cursor = ${cursor}`);

  // 3. Prompt.
  const requestId = `cc-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  let promptRes;
  try {
    promptRes = await rpc('session/prompt', {
      request: { requestId, sessionId: apiId, mode: MODE, content: [{ type: 'text', text: TEXT }] },
    }, 15000);
  } catch (e) {
    if (e.busy) {
      log(`\n  BUSY: ${e.message}`);
      log(`  -> Rejection captured. (The session's write handle is held by another process.)`);
      process.exit(2);
    }
    throw e;
  }
  log(`\n  prompt accepted = ${JSON.stringify(promptRes)}`);

  // 4. Poll events until turn/end (or deadline).
  const texts = [];
  let ended = false;
  const start = Date.now();
  while (Date.now() - start < DEADLINE_MS) {
    await sleep(POLL_MS);
    const v = await rpc('session/events', {
      request: { address: { kind: 'session', sessionId: apiId }, maxMessages: 300 },
    }, 8000).catch(() => null);
    if (!v) continue;
    cursor = (v && v.cursor) || cursor;
    const records = ((v && v.records) || []).filter((r) => r && r.event && Number.isFinite(r.event.seq));
    for (const r of records.sort((a, b) => a.event.seq - b.event.seq)) {
      const ev = r.event;
      if (ev.seq <= lastSeq) continue;
      lastSeq = ev.seq;
      if (ev.type === 'assistant/message') { const t = assistantText(ev); if (t) texts.push(t); }
      else if (ev.type === 'assistant/attempt') {
        for (const it of ((ev.data && ev.data.stream) || [])) {
          const c = it && it.chunk;
          if (c && c.type === 'finish' && c.reason && c.reason.failure) texts.push(`[error] ${c.reason.failure.message}`);
        }
      } else if (ev.type === 'turn/end') { ended = true; }
    }
    if (ended) break;
  }

  console.log('\n===================== RESULT =====================');
  console.log(`  apiId        : ${apiId}`);
  console.log(`  mode         : ${MODE}`);
  console.log(`  accepted     : ${JSON.stringify(promptRes)}`);
  console.log(`  turn ended   : ${ended}`);
  console.log(`  final cursor : ${cursor}`);
  console.log(`  assistant    : ${texts.join(' ').trim() || '(none captured)'}`);
  console.log('====================================================');
  process.exit(0);
}

main().catch((e) => { console.error(`\nERROR: ${e.message}`); process.exit(1); });
