// T4 resume part 3: B5 topic replay. Terminal = coord_inbox tool/result with
// the topic in its arguments (provider 503s no longer matter). Up to 3 prompts.
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';

const BASE = 'http://127.0.0.1:3090';
const TOKEN = '-sUpGZRw_wHLkmk9KOnU3PBIm2EJ_oJQvqV6FLtG6HE';
const TOPIC = 't4-live-1796933844673';
const B = 'session-a827cdd7-27ac-4108-a9b6-5ee8fc03aa4e';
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
  const root = '/home/cztl/.dsh/sessions/--mnt-f-ai--';
  const dir = readdirSync(root).find((d) => d.includes(B.slice(8, 20)));
  return path.join(root, dir, 'session.v4.jsonl.zstd');
}
function events() {
  return execFileSync('zstd', ['-dcq', logPath()], { maxBuffer: 64 * 1024 * 1024 }).toString()
    .trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

const before = events().length;
let captured = null;
for (let attempt = 1; attempt <= 3 && !captured; attempt++) {
  log(`B5-replay attempt ${attempt}: prompting`);
  await rpc('session/prompt', {
    request: { requestId: randomUUID(), sessionId: B, mode: 'queue', content: [{ type: 'text', text: `Use the coord_inbox tool with topic "${TOPIC}" and project_id "t4" (replay mode). Report the raw JSON tool result verbatim, then write DONE.` }], clientTimeZone: 'America/New_York' },
  });
  const t0 = Date.now();
  const base = events().length;
  for (;;) {
    await new Promise((r) => setTimeout(r, 8000));
    const fresh = events().slice(base);
    const call = fresh.find((e) => e.type === 'tool/call' && e.data?.name === 'coord_inbox' && JSON.stringify(e.data.arguments || '').includes(TOPIC));
    if (call) {
      const res = events().find((e) => e.type === 'tool/result' && JSON.stringify(e).includes(call.data.callId));
      if (res) { captured = res.data.message.content.map((c) => c.text).join(''); break; }
    }
    const turnEnd = fresh.find((e) => e.type === 'turn/end' && Date.now() - t0 > 30_000);
    if (turnEnd && !call) { log(`B5 attempt ${attempt}: turn ended without tool call (${JSON.stringify(turnEnd.data?.reason).slice(0, 200)}) — retrying`); break; }
    if (Date.now() - t0 > 6 * 60_000) fail(`B5 attempt ${attempt}: deadline`);
    log(`B5 attempt ${attempt}: waiting...`);
  }
}
if (!captured) fail('B5: no coord_inbox tool result captured');
RESULT('B5.tool_result', captured);
if (!captured.includes(TOPIC) || !captured.includes('T4 live verification publish')) fail('B5: replay missing broadcast');
RESULT('DONE', true);
