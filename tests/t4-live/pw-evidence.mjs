// T4 GUI evidence: open the T4 sessions in the throwaway web instance (3090),
// assert the coord tool calls are visible in the transcripts, screenshot.
// Sessions are opened by seeding localStorage dsh.sessions.current before boot
// (the sidebar list is grouped/paginated and unreliable for deep selection).
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:3090';
const TOKEN = '-sUpGZRw_wHLkmk9KOnU3PBIm2EJ_oJQvqV6FLtG6HE';
const OUT = '/mnt/f/ai/plugins/dsh-agent-swarm/tests/t4-live';

const B_ID = 'session-a827cdd7-27ac-4108-a9b6-5ee8fc03aa4e';
const B_TITLE = 'Coordination Subscription and Inbox Check';
const A_ID = 'session-2c353f52-f609-44bf-ab77-5529198dc534';
const A_TITLE = 'T4 Live Verification Publish';

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
const exchange = await ctx.request.get(`${BASE}/?token=${TOKEN}`);
console.log('token exchange status:', exchange.status());

async function newPageFor(sessionId) {
  const page = await ctx.newPage();
  await page.addInitScript((sid) => {
    localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: sid }));
  }, sessionId);
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(9000);
  return page;
}

async function expandToolRows(page, re, max) {
  const rows = page.locator(`text=/${re.source}/i`);
  const n = await rows.count();
  console.log(`  coord mentions on page: ${n}`);
  for (let i = 0; i < Math.min(n, max); i++) {
    await rows.nth(i).scrollIntoViewIfNeeded().catch(() => {});
    await rows.nth(i).click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(800);
  }
  await page.waitForTimeout(1000);
}

async function openSession(id, title, expect, shot) {
  const page = await newPageFor(id);
  const text = await page.innerText('body');
  const hasTool = /coord_subscribe|coord_publish|coord_inbox|coord_ack/.test(text);
  console.log(`OPENED "${title}" title_visible=${text.includes(title)} tool_visible=${hasTool}`);
  await page.screenshot({ path: `${OUT}/${shot}`, fullPage: false });
  // Expand collapsed step groups ("Completed in Xm Ys") so tool-call rows render.
  // Click each chevron exactly once (clicking again would toggle it closed).
  const chev = page.locator('text=/Completed in \\d+m \\d+s/');
  for (let j = 0; j < Math.min(await chev.count(), 4); j++) {
    await chev.nth(j).scrollIntoViewIfNeeded().catch(() => {});
    await chev.nth(j).click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(800);
  }
  // Expand collapsed tool-call rows mentioning coord so arguments/results render
  await expandToolRows(page, /coord_(subscribe|publish|inbox|ack)/, 6);
  const text2 = await page.innerText('body');
  const toolRowVisible = /coord_(subscribe|publish|inbox|ack)/.test(text2);
  console.log(`  tool-call names visible in transcript: ${toolRowVisible}`);
  // Scroll the first coord tool row into view so the screenshot shows it
  const firstRow = page.locator('text=/coord_(subscribe|publish|inbox|ack)/i').first();
  await firstRow.scrollIntoViewIfNeeded().catch(() => {});
  await page.waitForTimeout(800);
  const detail = new RegExp(expect, 'i').test(text2);
  console.log(`  coord detail visible after expand (${expect}): ${detail}`);
  await page.screenshot({ path: `${OUT}/${shot.replace('.png', '-expanded.png')}`, fullPage: false });
  return { page, text2, detail, hasTool };
}

// Session B: subscriber side (subscribe + inbox + ack)
const b = await openSession(B_ID, B_TITLE, 'topic|subscription_id|delivery', 'shot-02-sessionB.png');
// Session A: publisher side (publish/broadcast)
const a = await openSession(A_ID, A_TITLE, 'broadcast|topic|delivery', 'shot-04-sessionA.png');

// Home shot: sidebar with both T4 sessions listed (click New Session to leave transcript)
const home = a.page;
const ns = home.getByText('New Session', { exact: true }).first();
if (await ns.count()) { await ns.click().catch(() => {}); await home.waitForTimeout(2500); }
await home.screenshot({ path: `${OUT}/shot-01-home.png`, fullPage: false });
const homeText = await home.innerText('body');
console.log('home lists B:', homeText.includes(B_TITLE), '| home lists A:', homeText.includes(A_TITLE));

await browser.close();
const ok = b.hasTool && a.hasTool && b.detail && a.detail;
console.log(ok ? 'EVIDENCE_DONE' : 'EVIDENCE_INCOMPLETE');