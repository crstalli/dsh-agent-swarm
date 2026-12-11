// T4 probe: capture GUI transport + find new-session control on throwaway instance.
import { chromium } from 'playwright';

const TOKEN = 'RXO4f3tUYVYRXi8LCWjU9-KnzkCilr-emJq3XEFbN18';
const BASE = 'http://127.0.0.1:3090';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const seen = new Set();
page.on('request', (req) => {
  const u = req.url();
  if (!u.startsWith(BASE) && !u.includes('/api/')) return;
  const key = req.method() + ' ' + u.replace(TOKEN, 'TOK');
  if (seen.has(key)) return;
  seen.add(key);
  let post = '';
  try { post = (req.postData() || '').slice(0, 200); } catch {}
  console.log('REQ', key, post ? '| ' + post.replace(/\n/g, ' ') : '');
});
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE-ERR', m.text().slice(0, 150)); });

await page.goto(`${BASE}/?token=${TOKEN}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
await sleep(6000);
console.log('URL after load:', page.url());
console.log('TITLE:', await page.title());

// Dump interactive controls in header/sidebar
const controls = await page.evaluate(() => {
  const out = [];
  for (const el of document.querySelectorAll('button, a[role="button"], [role="button"]')) {
    const label = el.getAttribute('aria-label') || el.getAttribute('title') || (el.textContent || '').trim().slice(0, 40);
    if (!label) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0) continue;
    out.push({ label, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) });
  }
  return out;
});
console.log('CONTROLS:', JSON.stringify(controls, null, 1).slice(0, 3000));

// textareas / composer
const tas = await page.evaluate(() => Array.from(document.querySelectorAll('textarea, [contenteditable="true"]')).map((t) => ({
  tag: t.tagName, ph: t.placeholder || t.getAttribute('data-placeholder') || '', vis: !!t.offsetParent
})));
console.log('TEXTAREAS:', JSON.stringify(tas));

await page.screenshot({ path: '/tmp/t4-probe-01.png' });
await browser.close();
console.log('PROBE DONE');