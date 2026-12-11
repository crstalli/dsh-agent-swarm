// Probe: capture GUI network traffic to find the session-list source and the
// titles of the T4 sessions (session-a827cdd7 / session-2c353f52).
import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:3090';
const TOKEN = '-sUpGZRw_wHLkmk9KOnU3PBIm2EJ_oJQvqV6FLtG6HE';
const OUT = '/mnt/f/ai/plugins/dsh-agent-swarm/tests/t4-live';

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
await ctx.request.get(`${BASE}/?token=${TOKEN}`);
const page = await ctx.newPage();

const hits = [];
page.on('response', async (res) => {
  const url = res.url();
  if (!/session|list|workspace/i.test(url)) return;
  try {
    const body = await res.text();
    if (body.includes('a827cdd7') || body.includes('2c353f52') || /\/(sessions|session\/list)/.test(url)) {
      hits.push({ url, status: res.status(), len: body.length, snippet: body.slice(0, 200) });
      fs.writeFileSync(`${OUT}/probe-${hits.length}.json`, body);
    }
  } catch { /* binary */ }
});

await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(9000);
// expand everything possible
for (let i = 0; i < 12; i++) {
  const btn = page.locator('text=/Show \\d+ more sessions/i').last();
  if (!(await btn.count())) break;
  const label = await btn.innerText().catch(() => '?');
  await btn.click().catch(() => {});
  await page.waitForTimeout(1200);
  console.log('clicked:', label);
}
await page.waitForTimeout(2000);

const body = await page.innerText('body');
fs.writeFileSync(`${OUT}/probe-body.txt`, body);
console.log('--- network hits:', hits.length);
for (const h of hits) console.log(h.status, h.len, h.url.slice(0, 120), '|', h.snippet.replace(/\n/g, ' ').slice(0, 120));
const idx = body.search(/a827cdd7|2c353f52/);
console.log('--- body mentions ids at:', idx);
const m = body.match(/.{0,120}(coord|subscribe|publish|inbox).{0,120}/i);
console.log('--- coord-ish body context:', m && m[0].replace(/\n/g, ' | '));
await page.screenshot({ path: `${OUT}/probe-home.png`, fullPage: false });
await browser.close();
console.log('PROBE_DONE');