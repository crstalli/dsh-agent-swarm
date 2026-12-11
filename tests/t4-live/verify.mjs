// T4 live verification: coord-plugin 5 agent-facing tools on throwaway dsh web (port 3090) + hub (4111).
// Sequence: B subscribe -> A publish -> B inbox(pending) -> B ack -> B inbox(empty) -> B inbox(replay).
// Assertions: hub REST + on-disk zstd session logs. GUI evidence via Playwright at the end.
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const BASE = 'http://127.0.0.1:3090';
const TOKEN = '-sUpGZRw_wHLkmk9KOnU3PBIm2EJ_oJQvqV6FLtG6HE';
const HUB = 'http://127.0.0.1:4111';
const HUB_TOKEN = 't4-throwaway-token';
const SESSIONS_ROOT = '/home/cztl/.dsh/sessions';
const CWD = '/mnt/f/ai';
const TOPIC = `t4-live-${Date.now()}`;
const PROJECT = 't4';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const RESULT = (k, v) => console.log(`RESULT ${k}: ${JSON.stringify(v)}`);

// --- auth: token -> cookie -------------------------------------------------
const authRes = await fetch(`${BASE}/?token=${TOKEN}`, {
  redirect: 'manual',
  headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
});
const cookies = (authRes.headers.getSetCookie ? authRes.headers.getSetCookie() : []).map((c) => c.split(';')[0]);
const COOKIE = cookies.join('; ');
if (!COOKIE) throw new Error('no auth cookie obtained: ' + authRes.status);
log('auth cookie acquired');

async function rpc(method, args) {
  const body = { type: 'client-request', rpcId: randomUUID(), method, payload: { args } };
  const r = await fetch(`${BASE}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: COOKIE, origin: BASE, referer: `${BASE}/` },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  const res = j && j.result !== undefined ? j.result : j;
  if (!res || res.ok !== true) throw new Error(`${method} -> ${JSON.stringify(j).slice(0, 400)}`);
  return res.value;
}

async function hubGet(p) {
  const r = await fetch(`${HUB}${p}`, { headers: { authorization: `Bearer ${HUB_TOKEN}` } });
  if (!r.ok) throw new Error(`hub GET ${p} -> ${r.status}`);
  return r.json();
}

// --- prompt + wait ----------------------------------------------------------
async function prompt(sid, text) {
  await rpc('session/prompt', {
    request: { requestId: randomUUID(), sessionId: sid, mode: 'queue', content: [{ type: 'text', text }], clientTimeZone: 'America/New_York' },
  });
}

async function waitIdle(sid, label, promptTime, maxMs = 12 * 60_000) {
  const deadline = Date.now() + maxMs;
  for (;;) {
    const last = await rpc('session/wait', { request: { sessionId: sid, timeoutMs: 30_000, maxMessages: 60 } });
    const recs = (last.output && last.output.records) || [];
    const elapsed = Date.now() - promptTime;
    if (last.reason !== 'timeout') {
      // idle with zero records right after a prompt can mean "turn not started yet";
      // only accept it as terminal once a grace period has passed.
      if (recs.length > 0 || elapsed > 20_000) return last;
      log(`${label}: idle with no records yet (${elapsed}ms) — keep waiting`);
    }
    if (Date.now() > deadline) throw new Error(`${label}: overall wait deadline exceeded`);
    log(`${label}: still running...`);
  }
}

async function turn(sid, text, label) {
  log(`${label}: prompting`);
  const t0 = Date.now();
  await prompt(sid, text);
  const w = await waitIdle(sid, label, t0);
  const lg = rawLog(sid) || '';
  if (/Provider is not configured|PI_AI_ERROR/.test(lg)) throw new Error(`${label}: model provider error in session log`);
  const outText = JSON.stringify(w.output || {}).slice(0, 1500);
  log(`${label}: stopped reason=${w.reason}`);
  RESULT(`${label}.reason`, w.reason);
  RESULT(`${label}.output`, outText);
  if (w.reason === 'input-required') RESULT(`${label}.INPUT_REQUIRED`, true);
  return w;
}

// --- on-disk session log reading --------------------------------------------
function findSessionDir(id) {
  for (const d of readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const p = path.join(SESSIONS_ROOT, d.name, id);
    if (existsSync(p)) return p;
  }
  return null;
}
function readSessionEvents(id) {
  const dir = findSessionDir(id);
  if (!dir) return null;
  for (const name of ['session.v4.jsonl.zstd', 'session.jsonl.zstd']) {
    const f = path.join(dir, name);
    if (!existsSync(f)) continue;
    try {
      const txt = execFileSync('zstd', ['-dcq', f], { maxBuffer: 256e6 }).toString('utf8');
      return txt.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return null; }
  }
  return null;
}
const rawLog = (id) => (readSessionEvents(id) || []).map((e) => JSON.stringify(e)).join('\n');

// --- main flow ---------------------------------------------------------------
log(`topic=${TOPIC}`);
const createdA = await rpc('session/create', { request: { cwd: CWD } });
const A = createdA.sessionId;
const createdB = await rpc('session/create', { request: { cwd: CWD } });
const B = createdB.sessionId;
RESULT('sessions', { A, B });
log(`A=${A} B=${B}`);

// 1) B subscribes
await turn(B, `Use the coord_subscribe tool with topic "${TOPIC}" and project_id "${PROJECT}". Then call coord_inbox with no arguments. Report the raw JSON results of both calls verbatim, then reply DONE.`, 'B1-subscribe');

// 2) A publishes
await turn(A, `Use the coord_publish tool with topic "${TOPIC}", summary "T4 live verification publish", and project_id "${PROJECT}". Report the raw JSON result verbatim (broadcast id and delivery count), then reply DONE.`, 'A1-publish');

// 3) hub assertion: broadcast exists on topic
const bs = await hubGet(`/broadcasts?topic=${encodeURIComponent(TOPIC)}`);
RESULT('hub.broadcasts_on_topic', Array.isArray(bs) ? bs.length : bs);
const bc = Array.isArray(bs) && bs[0];
if (bc) RESULT('hub.broadcast', bc);

// 4) B reads pending inbox
const w4 = await turn(B, `Call coord_inbox with no arguments (pending inbox mode). Report the raw JSON result verbatim, including every delivery_id, then reply DONE.`, 'B2-inbox');
const logB2 = rawLog(B);
const didMatch = logB2.match(/"delivery_id"\s*:\s*"([^"]+)"/g) || [];
const deliveryIds = [...new Set(didMatch.map((m) => m.match(/"([^"]+)"$/)[1]))];
RESULT('B.delivery_ids_seen_in_log', deliveryIds);
// also pull from hub: B's live inbox
let inboxB = [];
try { inboxB = await hubGet(`/sessions/${encodeURIComponent(B)}/inbox`); } catch (e) { RESULT('hub.inbox.err', String(e)); }
RESULT('hub.B_inbox_count', Array.isArray(inboxB) ? inboxB.length : inboxB);
const deliveryId = (Array.isArray(inboxB) && inboxB[0] && (inboxB[0].id || inboxB[0].delivery_id)) || deliveryIds[0];
RESULT('chosen_delivery_id', deliveryId);
if (!deliveryId) throw new Error('no delivery_id found for B');

// 5) B acks, then inbox empty
await turn(B, `Call coord_ack with delivery_id "${deliveryId}". Then call coord_inbox with no arguments again and report the raw JSON result of both calls verbatim, then reply DONE.`, 'B3-ack');
const hubInboxAfter = await hubGet(`/sessions/${encodeURIComponent(B)}/inbox`);
RESULT('hub.B_inbox_after_ack', Array.isArray(hubInboxAfter) ? hubInboxAfter.length : hubInboxAfter);

// 6) B replays topic — archived broadcast must still show
await turn(B, `Call coord_inbox with topic "${TOPIC}" (replay mode, no last argument). Report the raw JSON result verbatim, then reply DONE.`, 'B4-replay');
const logB4 = rawLog(B);

// --- log assertions ------------------------------------------------------------
const asserts = {
  'A.log.has_coord_publish': rawLog(A).includes('coord_publish'),
  'B.log.has_coord_subscribe': logB4.includes('coord_subscribe'),
  'B.log.has_coord_inbox': logB4.includes('coord_inbox'),
  'B.log.has_coord_ack': logB4.includes('coord_ack'),
  'B.log.has_ack_status_acked': /"status"\s*:\s*"acked"/.test(logB4) || logB4.includes('acked'),
  'B.log.has_topic': logB4.includes(TOPIC),
  'B.log.has_delivery_id': logB4.includes(deliveryId),
};
for (const [k, v] of Object.entries(asserts)) RESULT(`assert.${k}`, v);

// hub wire state: broadcast archived/acked status
if (bc) {
  try {
    const detail = await hubGet(`/broadcasts/${encodeURIComponent(bc.id || bc.broadcast_id || '')}`);
    RESULT('hub.broadcast_detail', detail);
  } catch (e) { RESULT('hub.broadcast_detail.err', String(e)); }
}
RESULT('topic', TOPIC);
RESULT('DONE', true);