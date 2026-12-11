// T4 resume part 2: B4 (pending inbox empty) + B5 (topic replay).
// Assertions read from the session log (robust), not the wait-window text.
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const BASE = 'http://127.0.0.1:3090';
const TOKEN = '-sUpGZRw_wHLkmk9KOnU3PBIm2EJ_oJQvqV6FLtG6HE';
const TOPIC = 't4-live-1796933844673';
const B = 'session-a827cdd7-27ac-4108-a9b6-5ee8fc03aa4e';
const SESSIONS_ROOT = '/home/cztl/.dsh/sessions';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const RESULT = (k, v) => console.log(`RESULT ${k}: ${JSON.stringify(v)}`);
const fail = (m) => { console.error('FAIL ' + m); process.exit(1); };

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
function logPath() {
  const root = path.join(SESSIONS_ROOT, '--mnt-f-ai--');
  const dir = readdirSync(root).find((d) => d.includes(B.slice(8, 20)));
  return path.join(root, dir, 'session.v4.jsonl.zstd');
}
function events() {
  return execFileSync('zstd', ['-dcq', logPath()], { maxBuffer: 64 * 1024 * 1024 }).toString()
    .trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
async function promptAndAwaitDone(sid, text, label, beforeCount) {
  log(`${label}: prompting`);
  await rpc('session/prompt', {
    request: { requestId: randomUUID(), sessionId: sid, mode: 'queue', content: [{ type: 'text', text }], clientTimeZone: 'America/New_York' },
  });
  const t0 = Date.now();
  const deadline = Date.now() + 12 * 60_000;
  for (;;) {
    await new Promise((r) => setTimeout(r, 10_000));
    const evs = events();
    const fresh = evs.slice(beforeCount);
    // terminal when an assistant text message containing DONE appears after the prompt
    const doneMsg = fresh.find((e) => e.type === 'assistant/message' &&
      (e.data?.message?.content || []).some((c) => c.type === 'text' && c.text.includes('DONE')));
    if (doneMsg) { log(`${label}: DONE seen in ${((Date.now() - t0) / 1000).toFixed(1)}s`); return fresh; }
    if (Date.now() > deadline) fail(`${label}: deadline waiting for DONE`);
    log(`${label}: waiting... (${fresh.length} new events)`);
  }
}
function toolResults(fresh, name) {
  return fresh.filter((e) => e.type === 'tool/result' &&
    JSON.stringify(e).includes(name)).map((e) => {
      const c = e.data?.message?.content || [];
      return c.map((x) => x.text).join('');
    });
}

const before = events().length;
const b4fresh = await promptAndAwaitDone(B, `Use the coord_inbox tool with no arguments. Report the raw JSON tool result verbatim, then write DONE.`, 'B4-inbox', before);
const b4res = toolResults(b4fresh, 'coord_inbox');
RESULT('B4.tool_results', b4res);
if (!b4res.some((t) => /"count"\s*:\s*0/.test(t))) fail('B4: expected count 0');

const before2 = events().length;
const b5fresh = await promptAndAwaitDone(B, `Use the coord_inbox tool with topic "${TOPIC}" (replay mode). Report the raw JSON tool result verbatim, then write DONE.`, 'B5-replay', before2);
const b5res = toolResults(b5fresh, 'coord_inbox');
RESULT('B5.tool_results', b5res);
if (!b5res.some((t) => t.includes(TOPIC) && t.includes('T4 live verification publish'))) fail('B5: replay missing broadcast');

RESULT('DONE', true);
