// T2 wake-path e2e (v4): GUI session (3090) + hub (4110) + watcher.
// v4 changes: session id resolved from on-disk session store (mtime scan of
// --mnt-f--, with parent-dir fallback + projcache cwd check); READY gate
// requires an element whose full text is exactly "READY" (no false positives
// from the user's own message or the header title).
import { chromium } from 'playwright';
import { readFileSync, readdirSync, statSync } from 'node:fs';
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

  step('creating subscription + publishing delivery');
  const sub = await hub('POST', '/subscriptions', { subscriber_id: SID, broadcast_name: 't2-e2e-topic' });
  log('subscription', sub);
  const pub = await hub('POST', '/topics/t2-e2e-topic/messages', {
    summary: 'T2 wake e2e: hello from the hub', publisher: 't2-test',
  });
  log('publish', pub);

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

  step('waiting for wake turn to render (up to 30s)');
  for (let i = 0; i < 10; i++) {
    await sleep(3000);
    bodyText = await page.evaluate(() => document.body.innerText);
    if (bodyText.includes('Wake event')) break;
  }
  const wakeCount = (bodyText.match(/Wake event/g) || []).length;
  log('wakeCountAfter', wakeCount);
  log('transcriptTail', bodyText.slice(-1400));
  await page.screenshot({ path: `${SHOTS}/04-after-wake.png` });
  log('singleWake', wakeCount === 1);
  log('PASS', !!(ready && final && final.status === 'acked' && wakeCount === 1));
} catch (e) {
  log('ERROR', String((e && e.stack) || e).slice(0, 2000));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
}
