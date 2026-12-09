// T2b wake turn-kick e2e (v5): GUI session (3090) + hub (4110) + watcher.
// v5 changes (T2b turn-kick):
//  - subscriptions are created with wake_mode:"turn"; the wake must drive a
//    real agent turn, not just a user/message log append.
//  - probe text is "Reply with exactly: WOKEN"; the pass condition asserts the
//    assistant's REACTION (exact "WOKEN" element / >=2 WOKEN occurrences in
//    body text), not the "Wake event" request text.
//  - no-duplication: exactly one "Wake event" user message (GUI count and
//    on-disk session log count must both be 1).
//  - paused branch: a cold session with a recorded model/selection is woken
//    via agents.resume; the reaction is asserted from the session log on disk.
//  - queue depth is logged via GET /topics/<name> (T2b acceptance).
//  - cleanup deletes both test subscriptions via DELETE /subscriptions/<id>.
// v4 legacy: session id resolved from on-disk session store (mtime scan of
// --mnt-f--, with parent-dir fallback + projcache cwd check); READY gate
// requires an element whose full text is exactly "READY".
import { chromium } from 'playwright';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const PORT = parseInt(process.env.DSH_TEST_PORT || '3090', 10);
const LOG = process.env.DSH_TEST_LOG || `/tmp/dsh-test-web-${PORT}.log`;
// Token is random per GUI boot: take DSH_WEB_TOKEN, else parse it from the
// GUI boot log (line "dsh web: http://127.0.0.1:<port>/?token=...").
const TOKEN = process.env.DSH_WEB_TOKEN || (() => {
  const m = readFileSync(LOG, 'utf8').match(/token=([A-Za-z0-9_-]{20,})/);
  if (!m) throw new Error(`DSH_WEB_TOKEN unset and no token= found in ${LOG}`);
  return m[1];
})();
const HUB = 'http://127.0.0.1:4110';
const HUB_TOKEN = readFileSync('/home/cztl/.dsh-hub/coord-test/hub-token', 'utf8').trim();
const SHOTS = '/mnt/f/ai/t2-e2e';
const SESSIONS_ROOT = '/home/cztl/.dsh/sessions';
const PROJ_CACHE = '/home/cztl/.dsh/storages/session_projcache/sessions';
const runStartMs = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toISOString().slice(11, 19);
const step = (m) => console.log(`[${ts()}] ${m}`);
const log = (k, v) => console.log(`[${ts()}] RESULT ${k}: ${JSON.stringify(v)}`);

async function hub(method, path, body) {
  const r = await fetch(HUB + path, {
    method,
    headers: { Authorization: `Bearer ${HUB_TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

// --- session id resolution from the shared on-disk store -------------------
function scanSessionDirs(dir) {
  let out = [];
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of entries) {
    if (!d.isDirectory() || !d.name.startsWith('session-')) continue;
    let st;
    try { st = statSync(path.join(dir, d.name)); } catch { continue; }
    out.push({ id: d.name, mtimeMs: st.mtimeMs });
  }
  return out;
}
function cwdOf(id) {
  try {
    const rec = JSON.parse(readFileSync(path.join(PROJ_CACHE, `${id}.json`), 'utf8'));
    return rec?.record?.identity?.cwd || null;
  } catch { return null; }
}
function resolveSessionId() {
  const cutoff = runStartMs - 60000;
  const primary = scanSessionDirs(path.join(SESSIONS_ROOT, '--mnt-f--'))
    .filter((s) => s.mtimeMs >= cutoff)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (primary.length) {
    const exact = primary.find((s) => cwdOf(s.id) === '/mnt/f');
    return exact ? exact.id : primary[0].id;
  }
  const all = readdirSync(SESSIONS_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .flatMap((d) => scanSessionDirs(path.join(SESSIONS_ROOT, d.name)).filter((s) => s.mtimeMs >= cutoff))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const cwdMatch = all.find((s) => cwdOf(s.id) === '/mnt/f');
  return cwdMatch ? cwdMatch.id : (all[0] ? all[0].id : null);
}

// --- session log inspection (v4 logs are concatenated zstd frames) ---------
function findSessionDir(id) {
  try {
    for (const d of readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const p = path.join(SESSIONS_ROOT, d.name, id);
      if (existsSync(p)) return p;
    }
  } catch { /* ignore */ }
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
      return txt.split('\n').filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
    } catch { return null; }
  }
  return null;
}
const textOf = (ev) => {
  const c = ev?.type === 'assistant/message' ? ev?.data?.message?.content : ev?.data?.content;
  if (!Array.isArray(c)) return '';
  return c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n');
};
// True when the session's write handle (flock on session.lock) is NOT held by
// another process. Stray/other GUI instances holding a lock make agents.resume
// fail with "already owned by an active write handle" (watcher BUSY → dead-letter).
function lockFree(id) {
  const dir = findSessionDir(id);
  if (!dir) return false;
  const lock = path.join(dir, 'session.lock');
  if (!existsSync(lock)) return true;
  try {
    execFileSync('flock', ['-n', lock, 'true'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

// Find a cold (paused) session that has a recorded model/selection event so
// that wake_mode:auto/turn can drive a real turn via agents.resume.
function findColdSessionWithModel(excludeId) {
  const cands = [];
  let cwds = [];
  try { cwds = readdirSync(SESSIONS_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return null; }
  for (const d of cwds) {
    for (const s of scanSessionDirs(path.join(SESSIONS_ROOT, d.name))) {
      if (s.id !== excludeId && lockFree(s.id)) cands.push(s);
    }
  }
  cands.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const c of cands.slice(0, 40)) {
    const events = readSessionEvents(c.id);
    if (!events || !events.length) continue;
    const sel = [...events].reverse().find((e) => e.type === 'model/selection');
    if (!sel) continue;
    const titleEv = [...events].reverse().find((e) => e.type === 'session/title');
    return {
      id: c.id,
      model: sel.data?.model || null,
      provider: sel.data?.provider || null,
      title: titleEv?.data?.title || null,
      events: events.length,
    };
  }
  return null;
}
// Reaction evidence from a session log: the last "Wake event" user message
// must be followed by an assistant/message containing the marker, and there
// must be exactly one "Wake event" user message (no duplicated injection).
function wakeReactionFromEvents(events, marker) {
  const wakes = events.filter((e) => e.type === 'user/message' && textOf(e).includes('Wake event'));
  if (!wakes.length) return { sawWake: false, wakeDup: 0, reacted: false };
  const wakeSeq = wakes[wakes.length - 1].seq;
  const reply = events.find((e) => e.type === 'assistant/message' && e.seq > wakeSeq && textOf(e).includes(marker));
  return { sawWake: true, wakeSeq, wakeDup: wakes.length, reacted: !!reply };
}

let browser = null;
try {
  step('launching browser');
  browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext();
  ctx.setDefaultTimeout(15000);
  ctx.setDefaultNavigationTimeout(60000);
  step('token exchange');
  const ex = await ctx.request.get(`http://127.0.0.1:${PORT}/?token=${TOKEN}`, { timeout: 20000 });
  log('tokenExchange', ex.status());
  const page = await ctx.newPage({ viewport: { width: 1440, height: 950 } });
  page.on('dialog', async (d) => { step(`dialog(${d.type()}) ${d.message().slice(0, 120)}`); await d.dismiss().catch(() => {}); });
  const consoleLines = [];
  page.on('console', (m) => { if (consoleLines.length < 30) consoleLines.push(`[${m.type()}] ${m.text().slice(0, 200)}`); });
  page.on('pageerror', (e) => { if (consoleLines.length < 30) consoleLines.push(`[pageerror] ${String(e).slice(0, 300)}`); });

  step('goto');
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
  await sleep(8000);
  await page.screenshot({ path: `${SHOTS}/01-loaded.png` });

  step('probing composer candidates');
  const cands = await page.evaluate(() =>
    [...document.querySelectorAll('textarea, input[type="text"], [contenteditable="true"], [role="textbox"]')]
      .map((c) => {
        const r = c.getBoundingClientRect();
        return { tag: c.tagName, type: c.type || null, ce: c.isContentEditable,
          cls: String(c.className || '').slice(0, 70), ph: c.placeholder || null,
          x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), vis: c.offsetParent !== null };
      }));
  log('composerCandidates', cands);
  const pick = cands.find((c) => c.vis && c.w > 200) || cands.find((c) => c.vis) || cands[0];
  log('composerPick', pick);
  if (!pick) throw new Error('no composer candidate found');

  await page.mouse.click(pick.x + pick.w / 2, pick.y + 30);
  await sleep(400);
  step('typing message via keyboard');
  await page.keyboard.type('Reply with exactly: READY', { delay: 15 });
  await sleep(300);
  await page.keyboard.press('Enter');
  await sleep(3000);
  let bodyText = await page.evaluate(() => document.body.innerText);
  log('messageInTranscript', bodyText.includes('Reply with exactly: READY'));
  await page.screenshot({ path: `${SHOTS}/02-message-sent.png` });

  if (!bodyText.includes('Reply with exactly: READY')) {
    step('message not in transcript; trying send button');
    const btns = await page.evaluate(() =>
      [...document.querySelectorAll('button')]
        .map((b) => ({ txt: (b.textContent || '').trim().slice(0, 40), aria: b.getAttribute('aria-label') || null, title: b.title || null, vis: b.offsetParent !== null }))
        .filter((b) => b.vis));
    log('visibleButtons', btns);
    const sendInfo = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => /send/i.test((x.textContent || '') + ' ' + (x.getAttribute('aria-label') || '') + ' ' + (x.title || '')) && x.offsetParent !== null);
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (sendInfo) { await page.mouse.click(sendInfo.x, sendInfo.y); await sleep(3000); }
    bodyText = await page.evaluate(() => document.body.innerText);
    log('messageInTranscriptAfterBtn', bodyText.includes('Reply with exactly: READY'));
  }

  step('waiting for READY reply — exact element text (up to 120s)');
  let ready = false;
  for (let i = 0; i < 40; i++) {
    await sleep(3000);
    ready = await page.evaluate(() =>
      [...document.querySelectorAll('div,span,p,li,article')].some((el) => {
        const t = (el.textContent || '').trim();
        return t === 'READY' && el.offsetParent !== null;
      }));
    if (ready) break;
  }
  bodyText = await page.evaluate(() => document.body.innerText);
  log('firstTurnReply', ready);
  log('pageUrlAfterReply', page.url());
  if (!ready) log('transcriptTailOnFail', bodyText.slice(-1400));
  await page.screenshot({ path: `${SHOTS}/03-first-turn.png` });
  log('pageConsole', consoleLines.slice(-12));
  if (!ready) throw new Error('no exact-READY reply within 120s');

  await sleep(4000);
  log('sessionUrl', page.url());
  step('resolving session id from on-disk session store');
  const SID = resolveSessionId();
  log('sessionId', SID);
  if (!SID) throw new Error('could not resolve session id from disk');
  log('sessionIdCwd', cwdOf(SID));
  log('wakeCountBefore', (bodyText.match(/Wake event/g) || []).length);

  step('creating subscription (wake_mode=turn) + publishing WOKEN delivery');
  const sub = await hub('POST', '/subscriptions', {
    subscriber_id: SID, broadcast_name: 't2-e2e-topic', wake_mode: 'turn',
  });
  log('subscription', sub);
  const pub = await hub('POST', '/topics/t2-e2e-topic/messages', {
    summary: 'Reply with exactly: WOKEN', publisher: 't2b-e2e',
  });
  log('publish', pub);
  const topicDepth = await hub('GET', '/topics/t2-e2e-topic');
  log('topicDepth', { status: topicDepth.status, body: topicDepth.body });

  step('polling for ack (up to 40s)');
  let final = null;
  for (let i = 0; i < 20; i++) {
    await sleep(2000);
    const [live, acked] = await Promise.all([hub('GET', '/deliveries'), hub('GET', '/deliveries?acked=1')]);
    const liveRows = live.body || [];
    const ackedRows = acked.body || [];
    const liveMine = liveRows.filter((d) => d.subscriber_id === SID);
    const ackedMine = ackedRows.filter((d) => d.subscriber_id === SID);
    if (liveMine.length === 0 && ackedMine.length > 0) { final = { status: 'acked', count: ackedMine.length, ackedAt: ackedMine[0].acked_at || null }; break; }
    if (liveMine.length > 0 && liveMine[0].status !== 'pending') { final = liveMine[0]; break; }
    if (i === 10) log('deliveriesSnapshot', { live: liveRows.slice(-3), acked: ackedRows.slice(-3) });
  }
  log('deliveryFinal', final);

  step('waiting for WOKEN reaction turn to render (up to 90s)');
  let wokenExact = false;
  for (let i = 0; i < 30; i++) {
    await sleep(3000);
    wokenExact = await page.evaluate(() =>
      [...document.querySelectorAll('div,span,p,li,article')].some((el) => {
        const t = (el.textContent || '').trim();
        return t === 'WOKEN' && el.offsetParent !== null;
      }));
    if (wokenExact) break;
  }
  bodyText = await page.evaluate(() => document.body.innerText);
  const wokenCount = (bodyText.match(/WOKEN/g) || []).length;
  // The wake request text itself contains WOKEN once; >=2 means the assistant
  // actually produced a reply turn containing it.
  const woken = wokenExact || wokenCount >= 2;
  const wakeCount = (bodyText.match(/Wake event/g) || []).length;
  log('wokenExact', wokenExact);
  log('wokenCount', wokenCount);
  log('wakeCountAfter', wakeCount);
  log('transcriptTail', bodyText.slice(-1400));
  await page.screenshot({ path: `${SHOTS}/04-after-wake.png` });
  log('singleWake', wakeCount === 1);

  step('checking live-session log for duplicated wake injection');
  const liveEvents = readSessionEvents(SID) || [];
  const liveWake = wakeReactionFromEvents(liveEvents, 'WOKEN');
  log('liveWakeReaction', liveWake);
  const liveOk = !!(ready && final && final.status === 'acked' && wakeCount === 1 && woken && liveWake.sawWake && liveWake.wakeDup === 1);
  log('LIVE-PASS', liveOk);

  // --- paused (cold session) branch ----------------------------------------
  step('cold branch: finding a paused session with a recorded model selection');
  const cold = findColdSessionWithModel(SID);
  log('coldSession', cold && { id: cold.id, model: cold.model, provider: cold.provider, events: cold.events, title: cold.title });
  if (!cold) throw new Error('no cold session with model/selection found');

  const coldSub = await hub('POST', '/subscriptions', {
    subscriber_id: cold.id, broadcast_name: 't2-e2e-cold-topic', wake_mode: 'turn',
  });
  log('coldSubscription', coldSub);
  const coldPub = await hub('POST', '/topics/t2-e2e-cold-topic/messages', {
    summary: 'Reply with exactly: WOKEN', publisher: 't2b-e2e',
  });
  log('coldPublish', coldPub);
  const coldDepth = await hub('GET', '/topics/t2-e2e-cold-topic');
  log('coldTopicDepth', { status: coldDepth.status, body: coldDepth.body });

  step('cold branch: polling for ack (up to 40s)');
  let coldFinal = null;
  for (let i = 0; i < 20; i++) {
    await sleep(2000);
    const [live, acked] = await Promise.all([hub('GET', '/deliveries'), hub('GET', '/deliveries?acked=1')]);
    const liveMine = (live.body || []).filter((d) => d.subscriber_id === cold.id);
    const ackedMine = (acked.body || []).filter((d) => d.subscriber_id === cold.id);
    if (liveMine.length === 0 && ackedMine.length > 0) { coldFinal = { status: 'acked', count: ackedMine.length, ackedAt: ackedMine[0].acked_at || null }; break; }
    if (liveMine.length > 0 && liveMine[0].status !== 'pending') { coldFinal = liveMine[0]; break; }
  }
  log('coldDeliveryFinal', coldFinal);

  step('cold branch: waiting for WOKEN reaction in session log (up to 90s)');
  let coldWake = { sawWake: false, wakeDup: 0, reacted: false };
  for (let i = 0; i < 30; i++) {
    await sleep(3000);
    const events = readSessionEvents(cold.id) || [];
    coldWake = wakeReactionFromEvents(events, 'WOKEN');
    if (coldWake.reacted) break;
  }
  log('coldWakeReaction', coldWake);

  step('cold branch: best-effort GUI navigation to the woken session for screenshot');
  if (cold.title) {
    try {
      const clicked = await page.evaluate((title) => {
        const els = [...document.querySelectorAll('button, a, li, [role="button"], [class*="session"], [class*="item"]')];
        const el = els.find((x) => (x.textContent || '').includes(title) && x.offsetParent !== null);
        if (!el) return false;
        el.click();
        return true;
      }, cold.title);
      log('coldSessionClicked', clicked);
      await sleep(5000);
    } catch (e) { log('coldSessionClickError', String(e).slice(0, 200)); }
  }
  await page.screenshot({ path: `${SHOTS}/05-cold-wake.png` });
  const coldOk = !!(coldFinal && coldFinal.status === 'acked' && coldWake.reacted && coldWake.wakeDup === 1);
  log('COLD-PASS', coldOk);

  step('cleanup: deleting test subscriptions');
  for (const s of [sub, coldSub]) {
    const id = s?.body?.id;
    if (id) {
      const del = await hub('DELETE', `/subscriptions/${encodeURIComponent(id)}`);
      log('deleteSubscription', { id, status: del.status, body: del.body });
    }
  }

  log('PASS', !!(liveOk && coldOk));
} catch (e) {
  log('ERROR', String((e && e.stack) || e).slice(0, 2000));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
}