// T4 acceptance test: coord-tools against a scratch coord-core hub on :4120.
// Run: node coord-tools/test-acceptance.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 4120;
const BASE = `http://127.0.0.1:${PORT}`;
process.env.DSH_COORD_HUB_PORT = String(PORT);
process.env.DSH_COORD_HUB_URL = `http://127.0.0.1:${PORT}`;
process.env.DSH_COORD_HUB_TOKEN = 'test-token-4120';
process.env.DASH_HUB_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-t4-'));

const logger = { info() {}, warn() {}, error() {}, debug() {} };

// --- boot the hub ---------------------------------------------------------
const coordCore = await import('../coord-core/index.js');
const coreEffects = [];
coordCore.apply({
  get: (k) => (k === 'logger' ? logger : undefined),
  effect: (fn) => { coreEffects.push(fn()); },
  provide: () => {}
}, {});

const authHeaders = { 'Content-Type': 'application/json', 'Authorization': 'Bearer test-token-4120' };
async function waitHealth() {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`${BASE}/health`, { headers: authHeaders });
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('hub did not come up on :4120');
}
await waitHealth();

// --- boot coord-tools with a fake tools registry --------------------------
const coordTools = await import('./index.js');
const registered = new Map();
const toolEffects = [];
coordTools.apply({
  tools: {
    register: (def) => {
      registered.set(def.name, def);
      return () => registered.delete(def.name);
    }
  },
  get: (k) => (k === 'logger' ? logger : undefined),
  effect: (fn) => { toolEffects.push(fn()); }
}, {});

assert.deepEqual(
  [...registered.keys()].sort(),
  ['coord_ack', 'coord_inbox', 'coord_publish', 'coord_subscribe', 'coord_unsubscribe'],
  'exactly five flat coord tools registered'
);

const call = async (tool, args, sessionId) => registered.get(tool).execute(args, { agent: { id: sessionId }, signal: undefined });
const callRaw = (tool, args, sessionId) => registered.get(tool).execute(args, { agent: { id: sessionId }, signal: undefined });

let passed = 0;
const check = async (label, fn) => {
  try { await fn(); passed++; console.log(`  ok  ${label}`); }
  catch (err) { console.error(`  FAIL ${label}: ${err.message}`); process.exitCode = 1; }
};

console.log('T4 acceptance — coord-tools vs scratch hub :4120');

// 1. publish auto-registers the caller session and fans out to subscribers
await check('subscribe → past_messages 0, not already_subscribed', async () => {
  const out = await call('coord_subscribe', { topic: 'build' }, 's2');
  assert.equal(out.already_subscribed, false);
  assert.equal(out.past_messages, 0);
  assert.equal(out.topic, 'build');
});

await check('publish → broadcast_id + deliveries=1 (one subscriber)', async () => {
  const out = await call('coord_publish', { topic: 'build', summary: 'v1 built', payload_ref: '/tmp/artifact-1' }, 's1');
  assert.ok(out.broadcast_id, 'broadcast_id present');
  assert.equal(out.deliveries, 1);
  assert.equal(out.publisher, 's1');
  assert.equal(out.project_id, 'default');
});

await check('inbox → one pending item with delivery_id + summary', async () => {
  const out = await call('coord_inbox', {}, 's2');
  assert.equal(out.mode, 'inbox');
  assert.equal(out.count, 1);
  assert.equal(out.items[0].summary, 'v1 built');
  assert.equal(out.items[0].payload_ref, '/tmp/artifact-1');
  assert.equal(out.items[0].status, 'pending');
  assert.ok(out.items[0].delivery_id);
});

// 2. ack removes from live inbox, idempotent, archive visible via include_acked
await check('ack → acked; inbox empty; include_acked shows archived', async () => {
  const inbox = await call('coord_inbox', {}, 's2');
  const did = inbox.items[0].delivery_id;
  const ack = await call('coord_ack', { delivery_id: did }, 's2');
  assert.equal(ack.status, 'acked');
  const again = await call('coord_ack', { delivery_id: did }, 's2');
  assert.equal(again.status, 'already_acked');
  const empty = await call('coord_inbox', {}, 's2');
  assert.equal(empty.count, 0);
  const withArchived = await call('coord_inbox', { include_acked: true }, 's2');
  assert.equal(withArchived.count, 1);
  assert.equal(withArchived.items[0].status, 'acked');
});

await check('ack foreign/unknown delivery throws', async () => {
  await assert.rejects(() => callRaw('coord_ack', { delivery_id: 'nope-123' }, 's2'), /not in session/);
});

// 3. late-subscriber replay catches up, chronological, capped by last
await check('more publishes; late subscriber replay catches up', async () => {
  await call('coord_publish', { topic: 'build', summary: 'v2 built' }, 's1');
  await call('coord_publish', { topic: 'build', summary: 'v3 built' }, 's1');
  const sub = await call('coord_subscribe', { topic: 'build' }, 's3');
  assert.equal(sub.already_subscribed, false);
  assert.equal(sub.past_messages, 3, 'past_messages counts existing broadcasts on the topic');
  const replay = await call('coord_inbox', { topic: 'build' }, 's3');
  assert.equal(replay.mode, 'replay');
  assert.equal(replay.count, 3);
  assert.deepEqual(replay.items.map(i => i.summary), ['v1 built', 'v2 built', 'v3 built'], 'chronological');
  assert.deepEqual(replay.items.map(i => i.status), ['none', 'none', 'none'], 's3 has no delivery rows yet');
  // s2 (subscribed since before) holds v2+v3 live; acked v1 is archived
  const s2inbox = await call('coord_inbox', {}, 's2');
  assert.equal(s2inbox.count, 2);
  assert.deepEqual(s2inbox.items.map(i => i.summary), ['v2 built', 'v3 built']);
  // foreign-ack: v2's delivery belongs to s2, not s1
  await assert.rejects(() => callRaw('coord_ack', { delivery_id: s2inbox.items[0].delivery_id }, 's1'), /not in session/);
});

await check('replay last cap + since filter', async () => {
  const capped = await call('coord_inbox', { topic: 'build', last: 2 }, 's3');
  assert.equal(capped.count, 2);
  assert.deepEqual(capped.items.map(i => i.summary), ['v2 built', 'v3 built'], 'newest slice, chronological');
  const all = await call('coord_inbox', { topic: 'build', last: 9999 }, 's3');
  assert.equal(all.count, 3, 'last clamped to cap, not an error');
  const since = await call('coord_inbox', { topic: 'build', since: new Date(Date.now() + 60_000).toISOString() }, 's3');
  assert.equal(since.count, 0, 'since in the future excludes everything');
});

// 4. idempotent subscribe does not double fan-out
await check('re-subscribe idempotent; fan-out stays 1 per subscriber', async () => {
  const first = await call('coord_subscribe', { topic: 'build' }, 's2');
  const second = await call('coord_subscribe', { topic: 'build' }, 's2');
  assert.equal(second.already_subscribed, true);
  assert.equal(second.subscription_id, first.subscription_id);
  const before = (await call('coord_inbox', {}, 's2')).count;
  const pub = await call('coord_publish', { topic: 'build', summary: 'v4 built' }, 's1');
  assert.equal(pub.deliveries, 2, 's2 + s3 each get exactly one');
  const after = await call('coord_inbox', {}, 's2');
  assert.equal(after.count, before + 1);
});

// 5. project isolation
await check('project isolation: other-project broadcasts hidden from replay + inbox', async () => {
  await call('coord_publish', { topic: 'build', summary: 'secret p2', project_id: 'p2' }, 's1');
  const replay = await call('coord_inbox', { topic: 'build' }, 's3');
  assert.ok(!replay.items.some(i => i.summary === 'secret p2'), 'p2 broadcast excluded from default-project replay');
  const inbox = await call('coord_inbox', {}, 's2');
  assert.ok(!inbox.items.some(i => i.summary === 'secret p2'), 'p2 delivery excluded from s2 inbox join');
});

// 6. session-<id> direct targeting needs no subscription
await check('publish to session-<id> reaches that session without subscription', async () => {
  // Real DSH session ids are 'session-<hex>' shaped, so the hub's direct
  // session-<id> fan-out target equals the recipient's subscriber_id.
  const pub = await call('coord_publish', { topic: 'session-s9', summary: 'direct ping' }, 's1');
  assert.equal(pub.deliveries, 1);
  const inbox = await call('coord_inbox', {}, 'session-s9');
  assert.equal(inbox.count, 1);
  assert.equal(inbox.items[0].summary, 'direct ping');
});

// 7. unsubscribe
await check('unsubscribe removes rows; second unsubscribe throws; fan-out stops', async () => {
  const out = await call('coord_unsubscribe', { topic: 'build' }, 's3');
  assert.equal(out.removed, 1);
  await assert.rejects(() => callRaw('coord_unsubscribe', { topic: 'build' }, 's3'), /no subscription/);
  const pub = await call('coord_publish', { topic: 'build', summary: 'v5 built' }, 's1');
  assert.equal(pub.deliveries, 1, 'only s2 remains subscribed');
});

// 8. validation errors
await check('missing/invalid args throw actionable errors', async () => {
  await assert.rejects(() => callRaw('coord_publish', { summary: 'x' }, 's1'), /topic is required/);
  await assert.rejects(() => callRaw('coord_publish', { topic: 't' }, 's1'), /summary is required/);
  await assert.rejects(() => callRaw('coord_subscribe', { topic: 'x', wake_mode: 'bogus' }, 's4'), /wake_mode must be one of/);
  await assert.rejects(() => callRaw('coord_inbox', {}, ''), /outside an agent session|no exec\.agent\.id|GET \/sessions/);
});

// 9. hub default shape unchanged: unfiltered GET /broadcasts returns everything
await check('GET /broadcasts unfiltered still returns the full list', async () => {
  const all = await (await fetch(`${BASE}/broadcasts`, { headers: authHeaders })).json();
  assert.ok(Array.isArray(all));
  const summaries = all.map(b => b.summary);
  for (const s of ['v1 built', 'v2 built', 'v3 built', 'v4 built', 'v5 built', 'secret p2', 'direct ping']) {
    assert.ok(summaries.includes(s), `unfiltered list contains ${s}`);
  }
});

// 10. dispose path
await check('effect teardown disposes tool registrations', async () => {
  assert.equal(registered.size, 5);
  for (const cleanup of toolEffects) cleanup && cleanup();
  assert.equal(registered.size, 0);
});

console.log(process.exitCode ? 'SOME CHECKS FAILED' : `ALL ${passed} CHECKS PASSED`);
for (const cleanup of coreEffects) cleanup && cleanup();
process.exit(process.exitCode || 0);