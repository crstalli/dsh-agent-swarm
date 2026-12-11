// T4 live verification — resume from B3 with corrected wake-ack assertions.
// Finding: harness-bridge.js acks each delivery at wake-injection time
// (ackDelivery(d.id,'harness-bridge')), so under wake auto/immediate the
// pending inbox is empty by design once B has been woken. Assertions adapt:
//   W1: B's session log contains the Wake event carrying the delivery id
//   W2: hub archive shows the delivery acked (status acknowledged)
//   B3: coord_ack on the delivery -> already_acked (idempotent tool path)
//   B4: coord_inbox pending -> count 0 (consistent with W1/W2)
//   B5: coord_inbox with topic -> replay returns the broadcast history
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const BASE = 'http://127.0.0.1:3090';
const TOKEN = '-sUpGZRw_wHLkmk9KOnU3PBIm2EJ_oJQvqV6FLtG6HE';
const HUB = 'http://127.0.0.1:4111';
const HUB_TOKEN = 't4-throwaway-token';
const SESSIONS_ROOT = '/home/cztl/.dsh/sessions';
const TOPIC = 't4-live-1796933844673';
const A = 'session-2c353f52-f609-44bf-ab77-5529198dc534';
const B = 'session-a827cdd7-27ac-4108-a9b6-5ee8fc03aa4e';
const DELIVERY = 'mxi03hf8-k3en8r';
const BROADCAST = 'mxi03hf8-23u6ia';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const RESULT = (k, v) => console.log(`RESULT ${k}: ${JSON.stringify(v)}`);
const fail = (m) => { console.error('FAIL ' + m); process.exit(1); };

// --- auth -------------------------------------------------------------------
const authRes = await fetch(`${BASE}/?token=${TOKEN}`, { redirect: 'manual' });
const COOKIE = (authRes.headers.getSetCookie ? authRes.headers.getSetCookie() : []).map((c) => c.split(';')[0]).join('; ');
if (!COOKIE) fail('no auth cookie: ' + authRes.status);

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
function rawLog(sid) {
  const root = path.join(SESSIONS_ROOT, '--mnt-f-ai--');
  if (!existsSync(root)) return null;
  const dir = readdirSync(root).find((d) => d.includes(sid.slice(8, 20)));
  if (!dir) return null;
  const f = path.join(root, dir, 'session.v4.jsonl.zstd');
  if (!existsSync(f)) return null;
  return execFileSync('zstd', ['-dcq', f], { maxBuffer: 64 * 1024 * 1024 }).toString();
}
async function turn(sid, text, label) {
  log(`${label}: prompting`);
  const t0 = Date.now();
  await rpc('session/prompt', {
    request: { requestId: randomUUID(), sessionId: sid, mode: 'queue', content: [{ type: 'text', text }], clientTimeZone: 'America/New_York' },
  });
  const deadline = Date.now() + 12 * 60_000;
  let last;
  for (;;) {
    last = await rpc('session/wait', { request: { sessionId: sid, timeoutMs: 30_000, maxMessages: 60 } });
    const recs = (last.output && last.output.records) || [];
    if (last.reason !== 'timeout' && (recs.length > 0 || Date.now() - t0 > 20_000)) break;
    if (Date.now() > deadline) fail(`${label}: wait deadline`);
    log(`${label}: still running...`);
  }
  const parts = [];
  for (const m of last.output?.records || []) if (m.type === 'assistant/message') for (const c of m.message?.content || []) if (c.type === 'text') parts.push(c.text);
  const lastText = parts.join('\n');
  log(`${label}: turn done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return lastText;
}

// --- W1: wake event in B's log carries the delivery id -----------------------
const logB = rawLog(B) || '';
if (!logB) fail('no log for B');
const wakeLine = logB.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } })
  .filter(Boolean)
  .find((e) => e.type === 'user/message' && JSON.stringify(e).includes('Wake event'));
RESULT('W1.wake_event_present', Boolean(wakeLine));
RESULT('W1.wake_has_delivery_id', Boolean(wakeLine && JSON.stringify(wakeLine).includes(DELIVERY)));
if (!wakeLine || !JSON.stringify(wakeLine).includes(DELIVERY)) fail('W1: wake event missing or lacks delivery id');
RESULT('W1.wake_text', (Array.isArray(wakeLine.content) ? wakeLine.content.map((c) => c.text).join(' ') : String(wakeLine.content)).slice(0, 200));

// --- W2: hub archive shows delivery acked ------------------------------------
const acked = await hubGet(`/sessions/${encodeURIComponent(B)}/inbox?acked=1`);
const row = Array.isArray(acked) ? acked.find((d) => d.id === DELIVERY || d.delivery_id === DELIVERY) : (acked.data || []).find((d) => d.id === DELIVERY || d.delivery_id === DELIVERY);
RESULT('W2.archived_row', row ? { id: row.id || row.delivery_id, status: row.status, acked_by: row.acked_by, broadcast_id: row.broadcast_id } : null);
if (!row) fail('W2: delivery not in hub archive');
if (!/acknowledged|acked/.test(String(row.status))) fail(`W2: unexpected status ${row.status}`);

// --- B3: coord_ack idempotent -------------------------------------------------
const b3 = await turn(B, `Use the coord_ack tool with delivery_id "${DELIVERY}". Report the raw JSON tool result verbatim, then write DONE.`, 'B3-ack');
RESULT('B3.last_text', b3.slice(0, 400));
if (!/"status"\s*:\s*"already_acked"/.test(b3) && !b3.includes('already_acked')) fail('B3: expected already_acked');

// --- B4: pending inbox empty --------------------------------------------------
const b4 = await turn(B, `Use the coord_inbox tool with no arguments. Report the raw JSON tool result verbatim, then write DONE.`, 'B4-inbox');
RESULT('B4.last_text', b4.slice(0, 400));
if (!/"count"\s*:\s*0/.test(b4)) fail('B4: expected count 0');

// --- B5: replay by topic -------------------------------------------------------
const b5 = await turn(B, `Use the coord_inbox tool with topic "${TOPIC}" (replay mode). Report the raw JSON tool result verbatim, then write DONE.`, 'B5-replay');
RESULT('B5.last_text', b5.slice(0, 600));
if (!b5.includes(TOPIC) || !b5.includes('T4 live verification publish')) fail('B5: replay missing broadcast');

// --- final asserts --------------------------------------------------------------
const logB5 = rawLog(B) || '';
RESULT('assert.B.log.has_coord_ack', logB5.includes('coord_ack'));
RESULT('assert.B.log.has_replay', logB5.includes(TOPIC));
const bc = await hubGet('/broadcasts').then((j) => (j.data || j).find?.((x) => x.topic === TOPIC || x.name === TOPIC)).catch(() => null);
RESULT('hub.broadcast_on_topic', bc ? { id: bc.id || bc.broadcast_id, deliveries: bc.delivery_count ?? bc.deliveries } : null);
RESULT('DONE', true);
