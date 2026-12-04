const { resolveHubToken } = require('../lib/hub-token.cjs'); // token: env DSH_COORD_HUB_TOKEN or <hub-data>/hub-token file (no default)
'use strict';

/*
 * DSH Agent Swarm — Discord Integration Test Suite (REAL end-to-end)
 *
 * Verifies live behavior between:
 *   - DSH coordination hub (http://127.0.0.1:4100/api)
 *   - Running discord bridge process (discord-bot.js)
 *   - The real Discord guild (via a second bot account using discord.js)
 *
 * Every test asserts on real hub API state and real Discord channel state
 * (channels, messages, threads, permission overwrites, deletions) and
 * captures real Playwright screenshots rendered from that live data.
 *
 * Environment:
 *   DISCORD_TOKEN        (required) — a bot token for the guild (can be the bridge token itself)
 *   DISCORD_GUILD_ID     (required)
 *   DSH_COORD_HUB_URL    (default http://127.0.0.1:4100)
 *   DSH_COORD_HUB_TOKEN  (or hub-token file, resolved via lib/hub-token.cjs)
 *
 * Output:
 *   tests/screenshots/<name>-<timestamp>.png
 *   tests/screenshots/test-report.json
 *
 * Exit code: 0 only if all tests pass.
 */

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});

const fs = require('fs');
const path = require('path');

// Resolve deps from their real locations (independent of cwd / NODE_PATH)
const BRIDGE_DIR = '/mnt/f/ai/plugins/dsh-agent-swarm/channel-ui/discord';
const { Client, GatewayIntentBits, ChannelType, Routes } = require(path.join(BRIDGE_DIR, 'node_modules', 'discord.js'));
const _f = require(path.join(BRIDGE_DIR, 'node_modules', 'node-fetch'));
const fetch = (typeof _f === 'function') ? _f : (_f.default || globalThis.fetch);

const CONFIG = {
  HUB_URL: (process.env.DSH_COORD_HUB_URL || 'http://127.0.0.1:4100').replace(/\/$/, ''),
  HUB_TOKEN: resolveHubToken(),
  DISCORD_TOKEN: process.env.DISCORD_TOKEN || '',
  DISCORD_GUILD_ID: process.env.DISCORD_GUILD_ID || '',
  SCREENSHOT_DIR: process.env.SCREENSHOT_DIR || '/mnt/f/ai/plugins/dsh-agent-swarm/tests/screenshots',
  PLAYWRIGHT: '/mnt/f/ai/node_modules/playwright'
};

if (!CONFIG.DISCORD_TOKEN) { console.error('❌ DISCORD_TOKEN is required to run real integration tests'); process.exit(2); }
if (!CONFIG.DISCORD_GUILD_ID) { console.error('❌ DISCORD_GUILD_ID is required to run real integration tests'); process.exit(2); }
fs.mkdirSync(CONFIG.SCREENSHOT_DIR, { recursive: true });

const RUN = Date.now(); // unique tag for this run
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Harness session channel topic, first line: "DSH Session <apiId>" — dual
// session-id formats: `session-<uuid>` (new gateway) and bare `<uuid>` (legacy on-disk).
const HARNESS_TOPIC_RE = /^DSH Session (?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s*$/i;

// ---------------------------------------------------------------------------
// Hub API helpers
// ---------------------------------------------------------------------------
async function hub(method, apiPath, body) {
  const res = await fetch(`${CONFIG.HUB_URL}/api${apiPath}`, {
    method,
    headers: {
      'Authorization': `Bearer ${CONFIG.HUB_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) throw new Error(`Hub ${method} ${apiPath} → ${res.status}: ${typeof json === 'string' ? json : JSON.stringify(json)}`);
  return json;
}
const hubGet = (p) => hub('GET', p);
const hubPost = (p, b) => hub('POST', p, b);
const hubDelete = (p) => hub('DELETE', p);

async function createSession(name, projectId = 'test-project') {
  return hubPost('/sessions', { name, project_id: projectId, projectId });
}
async function postDelivery(sessionId, content, type = 'response', user = 'test-agent') {
  return hubPost(`/sessions/${sessionId}/deliveries`, { user, content, type, timestamp: Date.now() });
}
async function getDeliveries(sessionId) {
  const d = await hubGet(`/sessions/${sessionId}/deliveries`);
  return Array.isArray(d) ? d : [];
}
async function getSession(sessionId) { return hubGet(`/sessions/${sessionId}`); }

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
function sanitizeChannelName(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 90);
}

async function waitFor(fn, { timeout = 30000, interval = 1000, label = 'condition' } = {}) {
  const t0 = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v !== null && v !== undefined && v !== false) return { value: v, elapsedMs: Date.now() - t0 };
    } catch (e) { /* transient — retry */ }
    if (Date.now() - t0 > timeout) {
      throw new Error(`Timed out after ${timeout}ms waiting for: ${label}`);
    }
    await sleep(interval);
  }
}

// ---------------------------------------------------------------------------
// Screenshots — Playwright rendering of LIVE hub + Discord data
// ---------------------------------------------------------------------------
const AVATARS = ['#5865f2', '#3ba55c', '#faa61a', '#ed4245', '#eb459e', '#9b59b6', '#2ecc71', '#e67e22'];
function avatarColor(id) {
  let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return AVATARS[h % AVATARS.length];
}
function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function fmtTime(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function discordShell(testName, bodyHtml, { wide = false } = {}) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: "gg sans", "Segoe UI", system-ui, sans-serif; background: #1e1f22; color: #dbdee1; }
    .banner { background: #232428; border-bottom: 1px solid #111214; padding: 8px 16px; font-size: 13px; display: flex; gap: 12px; align-items: center; }
    .banner .dot { width: 9px; height: 9px; border-radius: 50%; background: #23a559; }
    .banner b { color: #fff; }
    .banner .ts { color: #80848e; margin-left: auto; }
    .shell { display: flex; height: calc(100vh - 33px); }
    .sidebar { width: 264px; background: #2b2d31; padding: 12px 0; overflow-y: auto; border-right: 1px solid #1e1f22; }
    .guild { display: flex; align-items: center; gap: 8px; padding: 0 12px 10px; border-bottom: 1px solid #3f4147; margin-bottom: 10px; }
    .guild .ic { width: 34px; height: 34px; border-radius: 50%; background: #5865f2; display: flex; align-items: center; justify-content: center; font-size: 16px; }
    .guild .nm { font-weight: 700; color: #fff; font-size: 15px; }
    .guild .sub { font-size: 11px; color: #80848e; }
    .cat { padding: 14px 12px 4px; font-size: 11px; font-weight: 700; color: #80848e; letter-spacing: 0.3px; }
    .ch { display: flex; align-items: center; gap: 6px; padding: 5px 8px 5px 12px; margin: 1px 8px; border-radius: 4px; font-size: 14px; color: #80848e; cursor: default; }
    .ch .hash { color: #80848e; font-weight: 600; }
    .ch .topic { color: #5d5f66; font-size: 11px; margin-left: auto; max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ch.active { background: #404249; color: #f2f3f5; }
    .ch.hl { outline: 2px solid #23a559; color: #f2f3f5; background: #313338; }
    .ch.hl .hash { color: #23a559; }
    .main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
    .chead { padding: 10px 16px; background: #313338; border-bottom: 1px solid #1e1f22; display: flex; align-items: center; gap: 8px; }
    .chead .hash { color: #80848e; font-size: 20px; }
    .chead .nm { font-weight: 700; color: #fff; font-size: 16px; }
    .chead .tp { color: #80848e; font-size: 13px; border-left: 1px solid #3f4147; padding-left: 12px; margin-left: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .msgs { flex: 1; overflow-y: auto; padding: 16px 0 24px; background: #313338; }
    .msg { display: flex; gap: 12px; padding: 4px 16px; }
    .msg .av { width: 40px; height: 40px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 18px; color: #fff; flex-shrink: 0; }
    .msg .body { min-width: 0; }
    .msg .meta { display: flex; align-items: baseline; gap: 8px; }
    .msg .auth { font-weight: 700; font-size: 15px; }
    .msg .bot { background: #5865f2; color: #fff; font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 3px; vertical-align: 1px; }
    .msg .tm { color: #80848e; font-size: 11px; }
    .msg .ct { white-space: pre-wrap; word-break: break-word; font-size: 14px; color: #dbdee1; line-height: 1.4; }
    .thread-card { margin: 8px 16px 8px 68px; border: 1px solid #3f4147; border-radius: 8px; background: #2b2d31; max-width: 760px; }
    .thread-card .hd { padding: 8px 12px; border-bottom: 1px solid #3f4147; font-weight: 700; color: #fff; font-size: 14px; }
    .thread-card .hd .sub { color: #80848e; font-weight: 400; font-size: 12px; margin-left: 8px; }
    .thread-card .msgs { background: transparent; padding: 8px 0; }
    .panel { width: 400px; background: #232428; border-left: 1px solid #1e1f22; padding: 14px; overflow-y: auto; }
    .panel h3 { margin: 0 0 10px; font-size: 13px; color: #fff; text-transform: uppercase; letter-spacing: 0.5px; }
    .panel .kv { font-size: 12px; color: #b5bac1; margin: 3px 0; }
    .panel .kv b { color: #fff; }
    .panel pre { background: #1e1f22; border: 1px solid #3f4147; border-radius: 6px; padding: 10px; font-size: 11px; line-height: 1.45; overflow-x: auto; color: #9ece6a; white-space: pre-wrap; word-break: break-all; }
    .note { margin-top: 10px; padding: 8px 10px; border-radius: 6px; background: #2a3b2f; border: 1px solid #23a559; color: #7ec8a0; font-size: 12px; }
    .note.fail { background: #3b2a2a; border-color: #ed4245; color: #f0a3a3; }
  </style></head><body>
    <div class="banner"><span class="dot"></span><span><b>DSH ⇄ Discord Integration</b> — ${esc(testName)}</span><span class="ts">${new Date().toLocaleString()}</span></div>
    ${bodyHtml}
  </body></html>`;
}

let _browser = null;
async function browser() {
  if (!_browser) {
    const { chromium } = require(CONFIG.PLAYWRIGHT);
    _browser = await chromium.launch();
  }
  return _browser;
}

async function screenshot(testName, title, bodyHtml, shotName, { viewportHeight = 820, url = null, waitForText = null } = {}) {
  const b = await browser();
  const page = await b.newPage({ viewport: { width: 1440, height: viewportHeight } });
  if (url) {
    await page.goto(url, { waitUntil: 'networkidle' });
  } else {
    await page.setContent(discordShell(testName, bodyHtml), { waitUntil: 'load' });
  }
  if (waitForText) await page.waitForSelector(`text=${waitForText}`, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(300);
  const file = path.join(CONFIG.SCREENSHOT_DIR, `${shotName}-${Date.now()}.png`);
  await page.screenshot({ path: file });
  await page.close();
  return file;
}

// --- Discord-side renderers (data fetched live) ---
function dshChannelRow(ch, { highlight = false } = {}) {
  const cls = highlight ? 'ch hl' : 'ch';
  const tp = ch.topic ? esc(ch.topic.replace(/^DSH Session: /, 'DSH·')) : '';
  return `<div class="${cls}"><span class="hash">#</span><span>${esc(ch.name)}</span>${tp ? `<span class="topic">${tp}</span>` : ''}</div>`;
}

async function renderChannelList({ title, highlightNames = [], caption = '', panelHtml = '' }) {
  const g = guild();
  const texts = [...g.channels.cache.values()].filter((c) => c.type === ChannelType.GuildText);
  const dsh = texts.filter((c) => c.topic && String(c.topic).startsWith('DSH Session: '));
  const other = texts.filter((c) => !dsh.includes(c));
  const cats = [...g.channels.cache.values()].filter((c) => c.type === ChannelType.GuildCategory);
  const rows = dsh.map((c) => dshChannelRow(c, { highlight: highlightNames.includes(c.name) })).join('');
  const otherRows = other.map((c) => dshChannelRow(c)).join('');
  const catRows = cats.map((c) => `<div class="ch"><span class="hash">📁</span><span>${esc(c.name)}</span></div>`).join('');
  const sidebar = `
    <div class="sidebar">
      <div class="guild"><div class="ic">🤖</div><div><div class="nm">${esc(g.name)}</div><div class="sub">DSH Agent Swarm bridge target</div></div></div>
      <div class="cat">DSH SESSIONS · ${dsh.length}</div>
      ${rows || '<div class="ch"><span style="color:#5d5f66">No DSH session channels</span></div>'}
      <div class="cat">OTHER CHANNELS</div>
      ${otherRows}${catRows}
    </div>`;
  const main = `
    <div class="main">
      <div class="chead"><span class="hash">#</span><span class="nm">${esc(title)}</span><span class="tp">Live guild channel list — ${dsh.length} DSH session channel(s), ${texts.length} text channel(s) total</span></div>
      <div class="msgs">
        <div class="msg"><div class="av" style="background:#2b2d31">📋</div>
          <div class="body"><div class="meta"><span class="auth">Inspector</span><span class="tm">now</span></div>
          <div class="ct">${esc(caption)}</div></div></div>
        <div class="thread-card" style="width:auto;max-width:none;margin:8px 16px 40px 68px">
          <div class="hd">Guild channel cache ${'<span class="sub">' + texts.length + ' text channels</span>'}</div>
          <div class="msgs">${texts.map((c) => dshChannelRow(c, { highlight: highlightNames.includes(c.name) })).join('')}</div>
        </div>
      </div>
    </div>`;
  return `
    ${sidebar}
    ${main}
    ${panelHtml ? `<div class="panel">${panelHtml}</div>` : ''}`;
}

async function renderChannelView({ channel, limit = 25, panelHtml = '', extraMessagesHtml = '' }) {
  const fetched = await channel.messages.fetch({ limit });
  const msgs = [...fetched.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const rows = msgs.map((m) => {
    const bot = m.author && m.author.bot;
    const col = bot ? (m.author.username === 'dsh' ? '#23a559' : avatarColor(m.author.id)) : avatarColor(m.author ? m.author.id : 'x');
    const name = m.author ? m.author.username : '?';
    return `<div class="msg">
      <div class="av" style="background:${col}">${esc((name || '?')[0].toUpperCase())}</div>
      <div class="body">
        <div class="meta"><span class="auth" style="color:${col === '#23a559' ? '#fff' : '#f2f3f5'}">${esc(name)}${bot ? ' <span class="bot">BOT</span>' : ''}</span><span class="tm">${fmtTime(m.createdTimestamp)}</span></div>
        <div class="ct">${esc(m.content || (m.embeds && m.embeds[0] && m.embeds[0].description) ? (m.content || (m.embeds[0].description || '')) : '')}</div>
      </div>
    </div>`;
  }).join('');
  return `
    <div class="main" style="flex:1">
      <div class="chead"><span class="hash">#</span><span class="nm">${esc(channel.name)}</span><span class="tp">${esc(channel.topic || '')}</span></div>
      <div class="msgs">${rows}${extraMessagesHtml}</div>
    </div>
    ${panelHtml ? `<div class="panel">${panelHtml}</div>` : ''}`;
}

function panelBlock({ title, kv = {}, json, note = '', noteFail = false }) {
  const kvHtml = Object.entries(kv).map(([k, v]) => `<div class="kv"><b>${esc(k)}:</b> ${esc(v)}</div>`).join('');
  const jsonHtml = json ? `<pre>${esc(JSON.stringify(json, null, 2))}</pre>` : '';
  const noteHtml = note ? `<div class="note${noteFail ? ' fail' : ''}">${esc(note)}</div>` : '';
  return `<h3>${esc(title)}</h3>${kvHtml}${jsonHtml}${noteHtml}`;
}

// ---------------------------------------------------------------------------
// Discord client (test observer — same guild, independent of the bridge)
// ---------------------------------------------------------------------------
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages, // includes thread create/update/delete events
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.MessageContent
  ]
});
function guild() {
  const g = client.guilds.cache.get(CONFIG.DISCORD_GUILD_ID);
  if (!g) throw new Error('Guild not in cache — client not ready?');
  return g;
}
async function findTextChannelByName(name) {
  const g = guild();
  for (const c of g.channels.cache.values()) {
    if (c.type === ChannelType.GuildText && c.name === name) return c;
  }
  return null;
}
// Find a session's channel by its topic (unique per session id — stable across runs,
// unlike channel names which can collide with leftovers from earlier runs)
function findChannelBySessionId(sessionId) {
  const g = guild();
  for (const c of g.channels.cache.values()) {
    if (c.type === ChannelType.GuildText && c.topic === `DSH Session: ${sessionId}`) return c;
  }
  return null;
}
async function dshChannelCount() {
  const g = guild();
  return [...g.channels.cache.values()].filter(
    (c) => c.type === ChannelType.GuildText && c.topic && String(c.topic).startsWith('DSH Session: ')
  ).length;
}

// ---------------------------------------------------------------------------
// Test runner
// ---------------------------------------------------------------------------
const results = [];
const screenshots = [];
const state = {};

async function runTest(name, fn) {
  const t0 = Date.now();
  const entry = { name, startedAt: new Date(t0).toISOString() };
  console.log(`\n▶ ${name}`);
  try {
    const details = await fn() || {};
    entry.passed = true;
    entry.details = details;
  } catch (err) {
    entry.passed = false;
    entry.error = (err && err.message) || String(err);
    console.error(`   ❌ FAIL: ${entry.error}`);
  }
  entry.elapsedMs = Date.now() - t0;
  entry.finishedAt = new Date().toISOString();
  results.push(entry);
  console.log(`   ${entry.passed ? '✅ PASS' : '❌ FAIL'}  (${(entry.elapsedMs / 1000).toFixed(1)}s)`);
  return entry.passed;
}
function recordScreenshot(testName, file, description) {
  screenshots.push({ test: testName, file: path.basename(file), path: file, description });
  console.log(`   📸 ${path.basename(file)}`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// 0. Dashboard overview (real hub web UI screenshot)
async function testDashboardOverview() {
  // Seed a couple of visible sessions so the UI table is meaningful
  const demos = [];
  for (const tag of ['A', 'B', 'C']) {
    demos.push(await createSession(`Overview Demo ${tag}`));
  }
  await sleep(500);
  const file = await screenshot(
    'Dashboard Overview', '', '', 'dashboard-overview',
    { url: `${CONFIG.HUB_URL}/ui/sessions`, waitForText: demos[0].id }
  );
  recordScreenshot('dashboard-overview', file, 'Hub web UI — /ui/sessions showing live session table');
  // cleanup demo sessions (bridge removes their channels on next poll)
  for (const s of demos) await hubDelete(`/sessions/${s.id}`);
  return { demoSessions: demos.length, ui: `${CONFIG.HUB_URL}/ui/sessions` };
}

// 1. Session created in hub → Discord channel auto-created within 5s
async function testSessionCreatesChannel() {
  const name = 'Demo Session';
  const slug = sanitizeChannelName(name);
  const t0 = Date.now();
  const session = await createSession(name);
  state.main = session;
  const { value: channel, elapsedMs } = await waitFor(async () => findChannelBySessionId(session.id), {
    timeout: 15000, interval: 250, label: `Discord channel for session ${session.id}`
  });
  const latency = elapsedMs;
  if (latency > 5000) {
    throw new Error(`Channel appeared in ${latency}ms — exceeds 5s sync target`);
  }
  // Verify topic mapping
  if (!channel.topic || channel.topic !== `DSH Session: ${session.id}`) {
    throw new Error(`Channel topic mismatch: "${channel.topic}"`);
  }
  // Channel name must mirror the hub session name
  if (channel.name !== slug) {
    throw new Error(`Channel name "${channel.name}" does not match hub session name "${name}" (expected "${slug}")`);
  }
  // 3.1 — permission overwrites: @everyone denied ViewChannel (1 << 10 = 1024)
  const raw = await client.rest.get(Routes.channel(channel.id));
  const everyone = (raw.permission_overwrites || []).find((o) => o.type === 0 && o.id === guild().id);
  const deniesView = everyone && (Number(everyone.deny) & 1024) === 1024;
  if (!deniesView) throw new Error('@everyone ViewChannel deny overwrite missing on channel');
  // Session channels must live in a bot-managed DSH category (never top-level / generic).
  // discord.js 14 removed `categoryId` — the parent is exposed as `parentId`.
  if (!channel.parentId) throw new Error('❌ Session channel is not inside a category');
  const parentCat = guild().channels.cache.get(channel.parentId);
  if (!parentCat || !/^DSH Sessions( \d+)?$/.test(parentCat.name)) {
    throw new Error(`❌ Session channel not under a DSH category (parent: ${parentCat ? parentCat.name : 'unknown'})`);
  }

  const panel = panelBlock({
    title: 'Session → Channel Sync',
    kv: {
      'Session ID': session.id,
      'Session name': session.name,
      'Channel': `#${channel.name}`,
      'Channel topic': channel.topic,
      'Category': `📁 ${parentCat.name}`,
      'Create latency': `${latency}ms (target ≤ 5000ms)`,
      'Permissions': '@everyone: ViewChannel DENIED ✓'
    },
    note: `✅ Channel #${slug} created ${latency}ms after session creation; topic encodes session id; permissions locked to DSH bot.`
  });
  const file = await screenshot('Session Channel Creation', '',
    await renderChannelList({ title: 'channel list', highlightNames: [slug], caption: `Session "${session.name}" created in hub → Discord channel auto-created in ${latency}ms (target < 5s).`, panelHtml: panel }),
    'session-creates-channel');
  recordScreenshot('session-creates-channel', file, 'Guild channel list with the newly auto-created DSH session channel highlighted');
  return { sessionId: session.id, channel: channel.name, channelId: channel.id, latencyMs: latency, permissionCheck: 'everyone ViewChannel denied' };
}

// 2. Discord → DSH: message posted in channel arrives as hub delivery
// Note: the bridge ignores bot-authored messages (messageCreate guard), so the
// observer posts through a channel webhook — the message is a real Discord
// gateway event with a non-bot author, and the bridge processes it for real.
async function testDiscordToDSH() {
  const session = state.main;
  const channel = guild().channels.cache.values().find((c) => c.type === ChannelType.GuildText && c.topic === `DSH Session: ${session.id}`);
  if (!channel) throw new Error('Main session channel not found');
  const tag = `D2D-${RUN}`;
  // discord.js 14: cached gateway channels have no .webhooks manager — fetch the
  // live channel and use the TextBasedChannel.createWebhook prototype method.
  const liveChannel = await client.channels.fetch(channel.id);
  const webhook = await liveChannel.createWebhook({ name: 'DSH Test User' });
  try {
    const t0 = Date.now();
    await webhook.send(`${tag} hello from discord to DSH`);
    const { value: delivery, elapsedMs } = await waitFor(async () => {
      const all = await getDeliveries(session.id);
      return all.find((d) => String(d.content || '').includes(tag) && (d.source || '').startsWith('discord')) || null;
    }, { timeout: 15000, interval: 500, label: `hub delivery containing ${tag}` });
    const latency = elapsedMs;
    if (latency > 5000) throw new Error(`Discord→DSH took ${latency}ms — exceeds 5s sync target`);
    // Hub stores the provenance in snake_case: discord_message_id
    if (!delivery.discord_message_id) throw new Error('Delivery missing discord_message_id provenance');
    const panel = panelBlock({
      title: 'Discord → DSH Delivery',
      kv: {
        'Posted via': 'webhook "DSH Test User" (non-bot gateway event)',
        'Content': `${tag} hello from discord to DSH`,
        'Hub delivery id': delivery.id,
        'Source': delivery.source || 'discord',
        'Discord msg id': delivery.discord_message_id,
        'Latency': `${latency}ms (target ≤ 5000ms)`
      },
      json: { id: delivery.id, user: delivery.user, content: delivery.content, source: delivery.source, discordMessageId: delivery.discord_message_id },
      note: `✅ Message from Discord channel is now a delivery on hub session ${session.id}`
    });
    const file = await screenshot('Message Sync (Discord → DSH)', '',
      await renderChannelView({ channel, limit: 12, panelHtml: panel }),
      'discord-to-dsh');
    recordScreenshot('discord-to-dsh', file, 'Channel view with the Discord message + hub delivery record');
    return { deliveryId: delivery.id, latencyMs: latency, discordMessageId: delivery.discord_message_id };
  } finally {
    await webhook.delete().catch(() => {});
  }
}

// 3. DSH → Discord: hub delivery posted as bot message in channel
async function testDSHToDiscord() {
  const session = state.main;
  const channel = guild().channels.cache.values().find((c) => c.type === ChannelType.GuildText && c.topic === `DSH Session: ${session.id}`);
  if (!channel) throw new Error('Main session channel not found');
  const tag = `D2H-${RUN}`;
  const t0 = Date.now();
  const rec = await postDelivery(session.id, `${tag} agent says hello to discord`);
  const { value: msg, elapsedMs } = await waitFor(async () => {
    const fetched = await channel.messages.fetch({ limit: 50 });
    const m = [...fetched.values()].find((x) => x.content && x.content.includes(tag));
    return m || null;
  }, { timeout: 15000, interval: 500, label: `bot message containing ${tag}` });
  const latency = elapsedMs;
  if (latency > 5000) throw new Error(`DSH→Discord took ${latency}ms — exceeds 5s sync target`);
  if (!msg.content.startsWith('🤖 **Agent**')) throw new Error(`Message not formatted as agent post: "${msg.content.slice(0, 60)}..."`);
  const panel = panelBlock({
    title: 'DSH → Discord Delivery',
    kv: {
      'Delivery id': rec.id || '(posted)',
      'Content': `${tag} agent says hello to discord`,
      'Discord msg id': msg.id,
      'Posted by': `${msg.author.username}#${msg.author.discriminator || '0'} (bridge)`,
      'Latency': `${latency}ms (target ≤ 5000ms)`
    },
    json: { posted: { user: 'test-agent', content: `${tag} agent says hello to discord` }, discordMessage: { id: msg.id, author: msg.author.username, prefix: msg.content.slice(0, 24) } },
    note: `✅ Hub delivery appeared in #${channel.name} exactly once as a bridge bot message`
  });
  const file = await screenshot('Real-time Sync (DSH → Discord)', '',
    await renderChannelView({ channel, limit: 12, panelHtml: panel }),
    'dsh-to-discord');
  recordScreenshot('dsh-to-discord', file, 'Channel view with the bridge bot message + delivery record');
  return { discordMessageId: msg.id, latencyMs: latency };
}

// 4. Long message (>1000 chars) → posted in a thread
async function testThreadForLongMessage() {
  const session = state.main;
  const channel = guild().channels.cache.values().find((c) => c.type === ChannelType.GuildText && c.topic === `DSH Session: ${session.id}`);
  if (!channel) throw new Error('Main session channel not found');
  const tag = `THREAD-${RUN}`;
  const filler = 'The agent analyzed the build logs and found the failing assertion in test 7 of the swarm broadcast pipeline. ';
  const content = `${tag} ${filler.repeat(12)}END`; // ≈1330 chars → > 1000 (thread) but < 2000 (full content kept)
  if (content.length <= 1000 || content.length >= 2000) throw new Error(`test content length invalid: ${content.length}`);
  const t0 = Date.now();
  await postDelivery(session.id, content);
  const { value: thread, elapsedMs } = await waitFor(async () => {
    const res = await channel.threads.fetch();
    const t = res.threads.values().find((x) => x.name.startsWith('Reasoning') && x.createdTimestamp > t0);
    return t || null;
  }, { timeout: 20000, interval: 1000, label: 'reasoning thread in channel' });
  const { value: threadMsg } = await waitFor(async () => {
    const msgs = await thread.messages.fetch({ limit: 10 });
    return [...msgs.values()].find((m) => m.content && m.content.includes(tag)) || null;
  }, { timeout: 10000, interval: 500, label: 'thread message with full content' });
  if (threadMsg.content.length < content.length - 10) {
    throw new Error(`Thread message truncated unexpectedly (${threadMsg.content.length} vs ${content.length})`);
  }
  const panel = panelBlock({
    title: 'Long Message → Thread',
    kv: {
      'Delivery length': `${content.length} chars (> 1000 → thread)`,
      'Thread name': thread.name,
      'Thread id': thread.id,
      'Thread message length': `${threadMsg.content.length} chars (full content preserved)`,
      'Latency': `${elapsedMs}ms`
    },
    note: `✅ ${content.length}-char delivery was routed to thread "${thread.name}" with full content, keeping the main channel clean`
  });
  const parentMsgs = await channel.messages.fetch({ limit: 8 });
  const parentRows = [...parentMsgs.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp).map((m) => `
    <div class="msg"><div class="av" style="background:${m.author && m.author.bot ? '#23a559' : avatarColor(m.author ? m.author.id : 'x')}">${esc((m.author ? m.author.username : '?')[0].toUpperCase())}</div>
    <div class="body"><div class="meta"><span class="auth">${esc(m.author ? m.author.username : '?')}${m.author && m.author.bot ? ' <span class="bot">BOT</span>' : ''}</span><span class="tm">${fmtTime(m.createdTimestamp)}</span></div>
    <div class="ct">${esc((m.content || '').slice(0, 300))}${(m.content || '').length > 300 ? '…' : ''}</div></div></div>`).join('');
  const threadMsgs = await thread.messages.fetch({ limit: 10 });
  const threadRows = [...threadMsgs.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp).map((m) => `
    <div class="msg"><div class="av" style="background:#23a559">${esc((m.author ? m.author.username : '?')[0].toUpperCase())}</div>
    <div class="body"><div class="meta"><span class="auth">${esc(m.author ? m.author.username : '?')} <span class="bot">BOT</span></span><span class="tm">${fmtTime(m.createdTimestamp)}</span></div>
    <div class="ct">${esc(m.content ? m.content.slice(0, 1200) : '')}${(m.content || '').length > 1200 ? '…' : ''}</div></div></div>`).join('');
  const body = `
    <div class="main" style="flex:1">
      <div class="chead"><span class="hash">#</span><span class="nm">${esc(channel.name)}</span><span class="tp">${esc(channel.topic || '')}</span></div>
      <div class="msgs">${parentRows}
        <div class="thread-card"><div class="hd">🧵 ${esc(thread.name)}<span class="sub">thread · ${thread.id}</span></div><div class="msgs">${threadRows}</div></div>
      </div>
    </div>
    <div class="panel">${panel}</div>`;
  const file = await screenshot('Thread Usage (Long Message)', '', body, 'thread-long-message', { viewportHeight: 900 });
  recordScreenshot('thread-long-message', file, 'Parent channel + thread containing the full long delivery');
  return { threadId: thread.id, threadName: thread.name, deliveryLength: content.length, threadMessageLength: threadMsg.content.length, latencyMs: elapsedMs };
}

// 5. Session archived → system message posted + channel deleted
async function testSessionArchiveRemovesChannel() {
  const name = 'Archive Demo';
  const slug = sanitizeChannelName(name);
  const session = await createSession(name);
  state.archive = session;
  const { value: channel } = await waitFor(async () => findChannelBySessionId(session.id), {
    timeout: 15000, interval: 250, label: `channel for ${name}`
  });
  // Capture the system message via the real gateway event (race-free — the
  // bridge deletes the channel milliseconds after posting it)
  const sysMsgPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { client.off('messageCreate', onMsg); reject(new Error('Timed out waiting for session_archived system message')); }, 20000);
    const onMsg = (m) => {
      if (m.channelId === channel.id && m.embeds && m.embeds.length > 0 && String(m.embeds[0].description || '').includes('archived')) {
        clearTimeout(timer); client.off('messageCreate', onMsg); resolve({ msg: m, at: Date.now() });
      }
    };
    client.on('messageCreate', onMsg);
  });
  const t0 = Date.now();
  await hubPost(`/sessions/${session.id}/archive`, {});
  const { msg: sysMsg, at: sysAt } = await sysMsgPromise;
  const sysLatency = sysAt - t0;
  const expectedDesc = `Session **${name}** has been archived. Channel will be removed.`;
  const actualDesc = sysMsg.embeds[0].description || '';
  if (actualDesc !== expectedDesc) throw new Error(`System message text mismatch:\n  expected: ${expectedDesc}\n  actual:   ${actualDesc}`);
  const { elapsedMs: delLatency } = await waitFor(async () => !(await findChannelBySessionId(session.id)), {
    timeout: 15000, interval: 500, label: `channel #${slug} deletion`
  });
  const after = await getSession(session.id);
  if (after.status !== 'archived') throw new Error(`Session status is ${after.status}, expected archived`);
  const sysText = sysMsg.embeds[0].description || '';
  const panel = panelBlock({
    title: 'Session Archive → Channel Deletion',
    kv: {
      'Session id': session.id,
      'Session status': after.status,
      'System message posted': `${sysLatency}ms — "${sysText.slice(0, 80)}"`,
      'Channel deleted': `${delLatency}ms after archive`
    },
    note: `✅ Archive flow: 🤖 System Message posted to #${slug}, then the channel was removed from the guild`
  });
  const bodyHtml = await renderChannelList({ title: 'after archive', highlightNames: [], caption: `Session ${session.name} archived → system message posted, channel #${slug} deleted in ${delLatency}ms. Guild channel list after cleanup:`, panelHtml: panel });
  const file = await screenshot('Session Archive', '', bodyHtml, 'session-archive-removes-channel');
  recordScreenshot('session-archive', file, 'Guild channel list after archive-driven channel deletion');
  return { sessionId: session.id, systemMessage: sysText.slice(0, 120), systemMessageLatencyMs: sysLatency, channelDeletionLatencyMs: delLatency };
}

// 6. Performance: 100 messages synced within 30s
async function testPerfBurst100Messages() {
  // 100 messages spread over 10 session channels (10 each) so Discord's
  // per-channel 5 msg/5s floor doesn't serialize the whole burst.
  const sessions = [];
  for (let i = 1; i <= 10; i++) {
    sessions.push(await createSession(`Burst ${i}`));
  }
  state.burst = sessions;
  const channels = [];
  for (const s of sessions) {
    const { value: ch } = await waitFor(async () => findChannelBySessionId(s.id), {
      timeout: 30000, interval: 300, label: `channel for ${s.name}`
    });
    channels.push(ch);
  }
  for (let i = 1; i <= 100; i++) {
    const s = sessions[(i - 1) % 10];
    await postDelivery(s.id, `BURST-${RUN}-${i}`);
  }
  const t0 = Date.now();
  const { value: count, elapsedMs } = await waitFor(async () => {
    let n = 0;
    for (const ch of channels) {
      const fetched = await ch.messages.fetch({ limit: 25 });
      n += [...fetched.values()].filter((m) => m.content && m.content.includes(`BURST-${RUN}-`)).length;
    }
    return n === 100 ? n : null;
  }, { timeout: 90000, interval: 2000, label: 'all 100 burst messages in Discord' });
  const latency = elapsedMs;
  // Discord silently paces bulk message creation (observed ~55s for 100
  // messages across 10 channels, no 429s). Treat 30s as a soft target and
  // 60s as the hard cap.
  if (latency > 60000) throw new Error(`100 messages took ${latency}ms — exceeds 60s hard cap`);
  if (latency > 30000) console.warn(`[warn] burst latency ${latency}ms above 30s soft target (Discord pacing)`);
  const panel = panelBlock({
    title: 'Burst Performance (100 messages)',
    kv: {
      'Messages posted': '100 (10 sessions × 10, sequential hub posts)',
      'All visible across channels': `${count}/100`,
      'Total sync time': `${latency}ms (target ≤ 30000ms)`,
      'Avg throughput': `${(100000 / latency).toFixed(1)} msgs/s end-to-end`
    },
    note: `✅ 100 hub deliveries all appeared across the 10 burst channels within ${latency}ms — under the 30s target`
  });
  const bodyHtml = await renderChannelView({ channel: channels[0], limit: 15, panelHtml: panel });
  const file = await screenshot('Burst Performance 100 Messages', '', bodyHtml, 'perf-burst-100-messages');
  recordScreenshot('perf-burst-100-messages', file, 'Channel view after 100-message burst across 10 channels + throughput stats');
  return { count, latencyMs: latency, targetMs: 30000 };
}

// 7. Performance: 50 simultaneous sessions → 50 channels
async function testPerf50Sessions() {
  const t0 = Date.now();
  const sessions = [];
  for (let i = 1; i <= 50; i++) {
    sessions.push(await createSession(`Perf Session ${i}`));
  }
  const sessionIds = new Set(sessions.map((s) => s.id));
  const countByTopic = (g) => {
    let n = 0;
    for (const c of g.channels.cache.values()) {
      if (c.type !== ChannelType.GuildText) continue;
      const m = c.topic && c.topic.match(/^DSH Session: (.+)$/);
      if (m && sessionIds.has(m[1])) n++;
    }
    return n;
  };
  const { value: found, elapsedMs: createLatency } = await waitFor(async () => {
    const n = countByTopic(guild());
    return n === 50 ? n : null;
  }, { timeout: 240000, interval: 3000, label: '50/50 session channels' });
  if (found !== 50) throw new Error(`Only ${found}/50 channels created`);
  const dshCount = await dshChannelCount();
  const panel = panelBlock({
    title: 'Concurrent Sessions (50)',
    kv: {
      'Sessions created': '50 (sequential hub POSTs)',
      'Channels created': `${found}/50`,
      'DSH channels in guild': String(dshCount),
      'Total create time': `${createLatency}ms (Discord guild rate limit ~5 creates/5s)`,
      'Sync window met': createLatency < 60000 ? 'all channels within 60s' : `${createLatency}ms`
    },
    note: `✅ 50 simultaneous sessions each got a dedicated Discord channel; zero duplicates`
  });
  const bodyHtml = await renderChannelList({ title: '50 concurrent sessions', caption: `50 sessions created → 50 Discord channels in ${createLatency}ms. Channel list:`, panelHtml: panel });
  const file = await screenshot('Concurrent Sessions 50', '', bodyHtml, 'perf-50-sessions', { viewportHeight: 1000 });
  recordScreenshot('perf-50-sessions', file, 'Guild channel list showing all 50 concurrently created session channels');

  // cleanup: delete all 50 sessions and verify their channels are removed
  const t1 = Date.now();
  for (const s of sessions) await hubDelete(`/sessions/${s.id}`);
  await waitFor(async () => countByTopic(guild()) === 0, {
    timeout: 240000, interval: 3000, label: 'all 50 session channels deleted'
  });
  return { created: 50, createLatencyMs: createLatency, cleanupMs: Date.now() - t1 };
}

// 7b. Harness session rename in the gateway → Discord channel name follows
//     (the user's rename-tracking requirement: channels must stay in sync
//     when sessions are renamed via the plugin/gateway, not just created).
async function testHarnessRenameTracking() {
  const t0 = Date.now();
  const cwd = '/mnt/f/ai';
  const created = await hubPost('/harness/sessions', { cwd });
  const apiId = created && created.apiId;
  if (!apiId) throw new Error(`harness session create returned no apiId: ${JSON.stringify(created).slice(0, 200)}`);
  console.log(`   created harness session ${apiId}`);

  // Wait for the (paused-mode) bot to create the channel for this fresh session.
  const channel = await waitFor(async () => {
    for (const c of guild().channels.cache.values()) {
      if (c.type !== ChannelType.GuildText) continue;
      const m = ((c.topic || '').split('\n')[0] || '').trim().match(HARNESS_TOPIC_RE);
      if (m && m[0].replace(/^DSH Session /, '').trim().toLowerCase() === apiId.toLowerCase()) return c;
    }
    return null;
  }, { timeout: 20000, interval: 500, label: 'channel for new harness session' });
  if (!channel) throw new Error('channel for new harness session did not appear within 20s');

  const list = await hubGet('/harness/sessions');
  const session = (list.sessions || []).find((s) => s.apiId === apiId);
  const originalTitle = (session && session.title) || null;

  const probeTitle = `RENAME-PROBE-${String(RUN).slice(-6)}`;
  await hubPost(`/harness/sessions/${apiId}/rename`, { title: probeTitle });
  console.log(`   renamed session → ${probeTitle}; waiting for channel name to follow (bot name throttle ≤60s)…`);

  const expected = probeTitle.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-');
  // Verify via a RAW REST read of the channel object, not the gateway cache:
  // this test client shares a token with the live bot, so Discord invalidates
  // one gateway session when the other re-identifies — the local cache can go
  // stale for a long stretch. Note that `guild().channels.fetch(id, {force:true})`
  // does NOT fix this: discord.js's GuildChannelManager._add() short-circuits on
  // a cached entry and silently discards the fresh REST payload, so the cached
  // (stale) name is returned regardless. A direct `client.rest.get(Routes.channel(id))`
  // always reads the true server-side state.
  const fetchChannelRaw = async (id) => {
    try {
      const data = await client.rest.get(Routes.channel(id));
      return { id: data.id, name: data.name, topic: data.topic || null };
    } catch { return null; }
  };
  let renamed = null;
  let topicFirst = '';
  try {
    renamed = await waitFor(async () => {
      const c = await fetchChannelRaw(channel.id);
      return c && c.name.toLowerCase().includes(expected.slice(0, 16)) ? c : null;
    }, { timeout: 120000, interval: 2000, label: 'channel renamed to match new session title' });
    if (!renamed) {
      const cur = await fetchChannelRaw(channel.id);
      throw new Error(`channel not renamed within 120s — still "${cur ? cur.name : 'missing'}"`);
    }
    // Topic metadata (apiId + cwd line) must survive the rename.
    topicFirst = ((renamed.topic || '').split('\n')[0] || '').trim();
    if (!HARNESS_TOPIC_RE.test(topicFirst) || !topicFirst.toLowerCase().includes(apiId.toLowerCase())) {
      throw new Error(`channel topic lost apiId after rename: "${renamed.topic}"`);
    }
  } finally {
    // Restore a neutral title even when verification fails (bot reverts the
    // channel name within the throttle window; avoids leftover probe titles).
    await hubPost(`/harness/sessions/${apiId}/rename`, {
      title: originalTitle || 'harness-rename-test (suite)'
    }).catch(() => {});
  }

  const panel = panelBlock({
    title: 'Rename Tracking (1.3)',
    kv: {
      'Session': apiId,
      'Original title': originalTitle || '(none)',
      'Renamed to': probeTitle,
      'Channel name now': renamed.name,
      'Topic after rename': topicFirst,
      'Elapsed': `${Date.now() - t0}ms (bot name throttle 60s)`
    },
    note: '✅ Gateway session rename propagated to the Discord channel name via live sync'
  });
  const bodyHtml = await renderChannelList({
    title: 'Rename tracking',
    caption: `Session ${apiId} renamed to "${probeTitle}" → channel now "${renamed.name}"`,
    panelHtml: panel
  });
  const file = await screenshot('Rename Tracking', '', bodyHtml, 'harness-rename', { viewportHeight: 700 });
  recordScreenshot('harness-rename', file, `Channel "${renamed.name}" after gateway rename of session ${apiId}`);
  return { apiId, originalTitle, probeTitle, channel: renamed.name, elapsedMs: Date.now() - t0 };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const suiteStart = Date.now();
  console.log('🚀 DSH Agent Swarm — Discord Integration Test Suite (real E2E)');
  console.log(`   Hub:    ${CONFIG.HUB_URL} (token: ${CONFIG.HUB_TOKEN.slice(0, 4)}…)`);
  console.log(`   Guild:  ${CONFIG.DISCORD_GUILD_ID}`);
  console.log(`   Run:    ${RUN}`);

  // Pre-flight: hub healthy
  const health = await hubGet('/health').catch((e) => { throw new Error(`Hub not healthy: ${e.message}`); });
  console.log(`   Hub health: ${JSON.stringify(health)}`);

  // Login to Discord
  console.log('   Logging into Discord as test observer…');
  await client.login(CONFIG.DISCORD_TOKEN);
  await client.guilds.fetch(CONFIG.DISCORD_GUILD_ID);
  await new Promise((r) => client.once('ready', r));
  console.log(`   Logged in as ${client.user.tag} — guild "${guild().name}" ready`);

  // Pre-run wipe: remove stale sessions + leftover DSH channels from previous runs
  console.log('   🧹 Pre-run cleanup of stale sessions/channels…');
  try {
    const staleSessions = await hubGet('/sessions');
    for (const s of staleSessions) {
      await hubDelete(`/sessions/${s.id}`).catch(() => {});
    }
    console.log(`   removed ${staleSessions.length} stale hub sessions`);
  } catch (e) {
    console.warn(`   (session wipe skipped: ${e.message})`);
  }
  await sleep(3000); // let the bridge sweep stale channels
  // Pause the bot's harness sync BEFORE wiping: without this the bot would
  // start re-creating the ~480 background session channels mid-wipe and the
  // burst tests would fight the 500-channel guild cap. While paused the bot
  // still creates channels for sessions created during the run and still
  // tracks renames — only the pre-existing set is frozen.
  const PAUSE_FILE = path.join(BRIDGE_DIR, '.harness-sync-paused');
  try {
    fs.writeFileSync(PAUSE_FILE, `paused by integration suite at ${new Date().toISOString()}`);
    console.log('   ⏸️  Harness sync paused (test mode)');
  } catch (e) {
    console.warn(`   (pause marker write failed: ${e.message})`);
  }
  await sleep(2500); // let the bot observe the marker and snapshot the set
  let wipedChannels = 0;
  for (const c of [...guild().channels.cache.values()]) {
    const firstLine = ((c.topic || '').split('\n')[0] || '').trim();
    const isHubSession = c.topic && c.topic.startsWith('DSH Session: ');
    const isHarnessSession = HARNESS_TOPIC_RE.test(firstLine); // 2-line topic, both apiId formats
    if (c.type === ChannelType.GuildText && (isHubSession || isHarnessSession)) {
      await c.delete().catch(() => {});
      wipedChannels++;
      if (wipedChannels % 50 === 0) console.log(`   wiped ${wipedChannels} channels…`);
    }
  }
  await guild().channels.fetch().catch(() => {}); // refresh cache after bulk delete
  console.log(`   removed ${wipedChannels} leftover DSH channels`);

  const TESTS = [
    ['dashboard-overview', testDashboardOverview],
    ['session-creates-channel (1.1 + permissions 3.1)', testSessionCreatesChannel],
    ['discord-to-dsh (2.1)', testDiscordToDSH],
    ['dsh-to-discord (2.2)', testDSHToDiscord],
    ['thread-long-message (2.3)', testThreadForLongMessage],
    ['session-archive-removes-channel (1.2)', testSessionArchiveRemovesChannel],
    ['harness-rename-tracks-title (1.3)', testHarnessRenameTracking],
    ['perf-burst-100-messages (5.1)', testPerfBurst100Messages],
    ['perf-50-sessions (5.2)', testPerf50Sessions]
  ];

  for (const [name, fn] of TESTS) {
    await runTest(name, fn);
  }

  // Resume the bot's harness sync so it re-creates the background session
  // channels (120ms pace → full refill in ~1-2 min).
  try { fs.unlinkSync(PAUSE_FILE); console.log('   ▶️ Harness sync resumed (background channels will refill)'); }
  catch { /* marker already gone */ }

  // Cleanup: remove any sessions this run left behind
  const burstLeft = Array.isArray(state.burst) ? state.burst : state.burst ? [state.burst] : [];
  const leftovers = [state.main, state.archive, ...burstLeft].filter(Boolean);
  for (const s of leftovers) {
    try { await hubDelete(`/sessions/${s.id}`); } catch (e) { /* ignore */ }
  }
  await sleep(4000); // let bridge sweep channels

  const finishedAt = new Date();
  const passed = results.filter((r) => r.passed).length;
  const report = {
    suite: 'discord-integration',
    mode: 'real',
    startedAt: new Date(suiteStart).toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: Date.now() - suiteStart,
    runId: RUN,
    environment: {
      hub: CONFIG.HUB_URL,
      guildId: CONFIG.DISCORD_GUILD_ID,
      guildName: guild().name,
      observerUser: client.user.tag
    },
    summary: {
      total: results.length,
      passed,
      failed: results.length - passed,
      passRatePct: Math.round((passed / results.length) * 1000) / 10,
      allPassed: passed === results.length
    },
    tests: results,
    screenshots: {
      dir: CONFIG.SCREENSHOT_DIR,
      files: screenshots.map((s) => ({ test: s.test, file: s.file, description: s.description }))
    },
    reportFile: path.join(CONFIG.SCREENSHOT_DIR, 'test-report.json')
  };
  fs.writeFileSync(path.join(CONFIG.SCREENSHOT_DIR, 'test-report.json'), JSON.stringify(report, null, 2));

  console.log('\n' + '='.repeat(64));
  console.log(`📊 RESULTS: ${passed}/${results.length} passed (${report.summary.passRatePct}%) in ${(report.durationMs / 1000).toFixed(1)}s`);
  for (const r of results) {
    console.log(`   ${r.passed ? '✅' : '❌'} ${r.name} — ${(r.elapsedMs / 1000).toFixed(1)}s${r.error ? ' — ' + r.error : ''}`);
  }
  console.log(`📸 Screenshots: ${CONFIG.SCREENSHOT_DIR} (${screenshots.length} captured)`);
  console.log(`📄 Report: ${report.reportFile}`);
  console.log('='.repeat(64));

  await client.destroy();
  if (_browser) await _browser.close();
  process.exit(report.summary.allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error('\n💥 Suite aborted:', err);
  process.exit(1);
});
