/**
 * DSH Coordination Core — coord-core
 *
 * Implements cards 00 (hub server), 01 (session-store), 02 (broadcast).
 *
 * Architecture:
 * - Hub server: plain http module, JSON file store, REST API
 * - Session-store: subscribes to session events, projects to hub
 * - Broadcast: registers model tools for pub/sub
 *
 * This plugin focuses on cards 3/4 (run-modes, prompt-layers) integration
 * before incorporating session-store and broadcast fully.
 *
 * Install: dsh plugin --profile PWtest add "github:<org>/dsh-agent-swarm#<sha>"
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import * as harnessBridge from './harness-bridge.js';
import { requireHubToken } from '../lib/hub-token.cjs';

const name = 'coord-core';
const inject = [];

function apply(ctx, config) {
  const logger = ctx.get('logger') || { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  logger.info('Coordination Core starting...');

  // --- Configuration ---
  const HUB_PORT = parseInt(process.env.DSH_COORD_HUB_PORT) || 4100;
  // Frozen rule: env DSH_COORD_HUB_TOKEN, else 0600 <hub-data>/hub-token file.
  // Never a default, never hardcoded (lib/hub-token.cjs).
  const HUB_TOKEN = requireHubToken('coord-hub');

  // Store location: an explicit DASH_HUB_DB_DIR wins; otherwise a stable
  // per-user location (~/.dsh-hub/coord) instead of the launch CWD, so the
  // hub state no longer drifts with the directory it was started from.
  // If the default location is empty and a legacy CWD store exists, migrate
  // it once (logged).
  const resolveHubDbDir = () => {
    const explicit = process.env.DASH_HUB_DB_DIR;
    if (explicit) return path.resolve(explicit);
    const homeDir = path.join(os.homedir(), '.dsh-hub', 'coord');
    const legacy = path.join(process.cwd(), '.dsh-coord-hub');
    try {
      const legacyFiles = fs.existsSync(legacy) ? fs.readdirSync(legacy) : [];
      const homeFiles = fs.existsSync(homeDir) ? fs.readdirSync(homeDir) : [];
      if (legacyFiles.length > 0 && homeFiles.length === 0) {
        fs.mkdirSync(path.dirname(homeDir), { recursive: true });
        try {
          fs.renameSync(legacy, homeDir);
        } catch (err) {
          if (err.code === 'EXDEV') {
            // Cross-device (e.g. /mnt/f → /home): copy, then remove the source.
            fs.cpSync(legacy, homeDir, { recursive: true });
            fs.rmSync(legacy, { recursive: true, force: true });
          } else {
            throw err;
          }
        }
        logger.info(`📦 migrated legacy hub store ${legacy} → ${homeDir}`);
      }
    } catch (err) {
      logger.warn(`⚠️ hub store migration failed (${err.message}); continuing with ${homeDir}`);
    }
    return homeDir;
  };
  const HUB_DB_DIR = resolveHubDbDir();

  // Ensure DB directory exists
  if (!fs.existsSync(HUB_DB_DIR)) {
    fs.mkdirSync(HUB_DB_DIR, { recursive: true });
  }

  // --- JSON File Store ---
  const store = {
    readFile(name) {
      try {
        const filePath = path.join(HUB_DB_DIR, name + '.json');
        if (!fs.existsSync(filePath)) return [];
        const data = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(data);
      } catch { return []; }
    },
    writeFile(name, data) {
      fs.writeFileSync(path.join(HUB_DB_DIR, name + '.json'), JSON.stringify(data, null, 2), 'utf8');
    },
    generateId() {
      return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    }
  };

  // Load all stores
  store.sessions = store.readFile('sessions');
  store.broadcasts = store.readFile('broadcasts');
  store.subscriptions = store.readFile('subscriptions');
  store.deliveries = store.readFile('deliveries');
  store.deliveriesAcked = store.readFile('deliveriesAcked');
  store.modes = store.readFile('modes');
  store.leases = store.readFile('leases');
  store.state = store.readFile('state');
  store.watcherQueue = store.readFile('watcherQueue');
  store.projects = store.readFile('projects');

  // Helper to save all stores
  const saveAll = () => {
    ['sessions', 'broadcasts', 'subscriptions', 'deliveries', 'deliveriesAcked', 'modes', 'leases', 'state', 'watcherQueue', 'projects'].forEach(name => {
      store.writeFile(name, store[name]);
    });
  };

  // --- Queue semantics (two-queue model) ---------------------------------
  // store.deliveries      → LIVE queue: unacked (pending) rows only.
  // store.deliveriesAcked → ARCHIVE: acked/expired rows, newest first,
  //                         capped + TTL. Keeping them in separate queues
  //                         means the live queue depth IS the unacked count,
  //                         and the archive preserves what was acked.
  const ACKED_CAP = parseInt(process.env.DASH_HUB_ACKED_CAP || '500', 10);
  const ACKED_TTL_MS = (parseFloat(process.env.DASH_HUB_ACKED_TTL_H || '168') || 168) * 3600000;

  const pruneAcked = () => {
    const now = Date.now();
    const ts = (row) => new Date(row.acked_at || row.expired_at || row.created_at || 0).getTime();
    while (
      store.deliveriesAcked.length > ACKED_CAP ||
      (store.deliveriesAcked.length > 0 && now - ts(store.deliveriesAcked[store.deliveriesAcked.length - 1]) > ACKED_TTL_MS)
    ) {
      store.deliveriesAcked.pop();
    }
  };

  const archiveDelivery = (row, status) => {
    const archived = {
      ...row,
      status,
      [status === 'acknowledged' ? 'acked_at' : 'expired_at']: new Date().toISOString()
    };
    store.deliveriesAcked.unshift(archived);
    pruneAcked();
    return archived;
  };

  // Pop a pending delivery out of the live queue into the acked archive.
  store.ackDelivery = (did, by) => {
    const idx = store.deliveries.findIndex(d => d.id === did);
    if (idx === -1) return null;
    const [row] = store.deliveries.splice(idx, 1);
    const archived = archiveDelivery(row, 'acknowledged');
    archived.acked_by = by || null;
    saveAll();
    return archived;
  };

  // Move a pending delivery to the archive as expired (unserviceable).
  store.expireDelivery = (did, reason) => {
    const idx = store.deliveries.findIndex(d => d.id === did);
    if (idx === -1) return null;
    const [row] = store.deliveries.splice(idx, 1);
    const archived = archiveDelivery(row, 'expired');
    archived.expired_reason = reason || null;
    saveAll();
    return archived;
  };

  // Publish a message to a topic: create a broadcast row and fan out one
  // pending delivery per subscriber (broadcast_name match or '*'). A topic
  // named like a session apiId (session-<uuid>) also targets that session
  // directly — every session has its own topic; no subscription record is
  // required to message a session.
  const publishTopic = (name, body) => {
    const broadcast = {
      id: store.generateId(),
      project_id: body.project_id || 'default',
      name,
      summary: body.summary || '',
      payload_ref: body.payload_ref || null,
      publisher: body.publisher || null,
      created_at: new Date().toISOString()
    };
    store.broadcasts.push(broadcast);
    const targets = new Set();
    store.subscriptions.forEach(sub => {
      if (sub.broadcast_name === name || sub.broadcast_name === '*' || sub.topic === name || sub.topic === '*') {
        targets.add(sub.subscriber_id);
      }
    });
    if (typeof name === 'string' && name.startsWith('session-')) targets.add(name);
    const deliveries = [];
    targets.forEach(subscriberId => {
      const sub = store.subscriptions.find(
        s => s.subscriber_id === subscriberId && (s.broadcast_name === name || s.broadcast_name === '*')
      );
      const d = {
        id: store.generateId(),
        broadcast_id: broadcast.id,
        subscriber_id: subscriberId,
        status: 'pending',
        wake_policy: (sub && sub.wake_policy) || 'immediate',
        deliver_at: new Date().toISOString(),
        retry_count: 0,
        created_at: new Date().toISOString()
      };
      store.deliveries.push(d);
      deliveries.push(d);
    });
    saveAll();
    logger.info(`📨 topic "${name}" published → ${deliveries.length} delivery(ies)`);
    return { broadcast, deliveries };
  };

  // --- Harness bridge (live dsh gateway → /api/harness/*) ---
  // Supervises an isolated-profile `dsh` server and mirrors ALL DSH sessions
  // (not just hub-store ones) into the hub API for the Discord bot. The
  // bridge gets store + saveAll so its wake loop can drain the live queue.
  harnessBridge.init({ baseDir: HUB_DB_DIR, logger, store, saveAll });

  // UI rendering helper
  const renderUI = (pathname, data) => {
    const baseHtml = (title, content) => `
<!DOCTYPE html>
<html>
<head>
  <title>${title} - DSH Agent Swarm Hub</title>
  <script>/* token embedded server-side so UI API calls authenticate (frozen rule: never in URL, never a default) */ window.__HUB_TOKEN__ = ${JSON.stringify(HUB_TOKEN)};</script>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 20px; background: #f5f5f5; }
    .container { max-width: 1200px; margin: 0 auto; background: white; padding: 30px; border-radius: 8px; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
    h1 { color: #333; border-bottom: 3px solid #007acc; padding-bottom: 10px; }
    h2 { color: #555; margin-top: 30px; }
    .status { padding: 15px; border-radius: 5px; margin: 20px 0; }
    .success { background: #d4edda; border: 1px solid #c3e6cb; color: #155724; }
    .warning { background: #fff3cd; border: 1px solid #ffeeba; color: #856404; }
    .card { background: white; border: 1px solid #ddd; border-radius: 5px; padding: 15px; margin: 10px 0; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 20px; }
    table { width: 100%; border-collapse: collapse; margin: 20px 0; }
    th, td { padding: 12px; text-align: left; border-bottom: 1px solid #ddd; }
    th { background: #f8f9fa; font-weight: 600; }
    code { background: #f4f4f4; padding: 2px 6px; border-radius: 3px; font-family: monospace; }
    .endpoint { background: #f8f9fa; padding: 10px; border-left: 4px solid #007acc; margin: 10px 0; }
    .nav { display: flex; gap: 20px; margin-bottom: 30px; padding-bottom: 20px; border-bottom: 1px solid #ddd; }
    .nav a { text-decoration: none; color: #007acc; font-weight: 500; }
    .nav a:hover { text-decoration: underline; }
    .nav a.active { color: #333; border-bottom: 2px solid #007acc; }
    button { background: #007acc; color: white; border: none; padding: 8px 16px; border-radius: 4px; cursor: pointer; }
    button:hover { background: #005a9e; }
    input, select { padding: 8px; margin: 5px; border: 1px solid #ddd; border-radius: 4px; }
    .form-group { margin: 15px 0; }
    pre { background: #f4f4f4; padding: 10px; border-radius: 4px; overflow-x: auto; }
  </style>
</head>
<body>
  <div class="container">
    <h1>🔧 DSH Agent Swarm Hub Monitor</h1>
    <div class="nav">
      <a href="/ui" class="${title === 'Dashboard' ? 'active' : ''}">Dashboard</a>
      <a href="/ui/modes">Modes</a>
      <a href="/ui/sessions">Sessions</a>
      <a href="/ui/broadcasts">Broadcasts</a>
      <a href="/ui/leases">Leases</a>
      <a href="/ui/subscriptions">Subscriptions</a>
    </div>
    ${content}
  </div>
</body>
</html>
    `;

    if (pathname === '/ui/' || pathname === '/ui') {
      const content = `
        <div class="status success">
          <strong>✅ Hub Server Running</strong><br>
          Port: ${HUB_PORT} | Sessions: ${data.sessions.length} | Modes: ${data.modes.length}
        </div>
        
        <h2>📊 System Overview</h2>
        <div class="grid">
          <div class="card">
            <h3>Hub Status</h3>
            <p><code>http://127.0.0.1:${HUB_PORT}</code></p>
            <p>Status: <strong>OK</strong></p>
          </div>
          <div class="card">
            <h3>Active Data</h3>
            <p>Sessions: ${data.sessions.length}</p>
            <p>Modes: ${data.modes.length}</p>
            <p>Broadcasts: ${data.broadcasts.length}</p>
            <p>Leases: ${data.leases.length}</p>
          </div>
        </div>
        
        <h2>🔌 API Endpoints</h2>
        <div class="endpoint">
          <strong>Health Check:</strong> <code>GET /health</code>
        </div>
        <div class="endpoint">
          <strong>Modes:</strong> <code>GET/POST /modes</code>
        </div>
        <div class="endpoint">
          <strong>Sessions:</strong> <code>GET/POST /sessions</code>
        </div>
        <div class="endpoint">
          <strong>Broadcasts:</strong> <code>GET/POST /broadcasts</code>
        </div>
      `;
      return baseHtml('Dashboard', content);
    }

    if (pathname === '/ui/modes') {
      let rows = data.modes.map(m => `
        <tr>
          <td><code>${m.id || m.name}</code></td>
          <td>${m.name || 'N/A'}</td>
          <td>${m.base_mode || 'N/A'}</td>
          <td>${m.description || '-'}</td>
        </tr>
      `).join('');
      if (!rows) rows = '<tr><td colspan="4">No modes found</td></tr>';
      
      const content = `
        <h2>🎭 Run Modes</h2>
        <p>Total: ${data.modes.length} modes</p>
        
        <table>
          <thead><tr><th>ID</th><th>Name</th><th>Base Mode</th><th>Description</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        
        <div class="card">
          <h3>➕ Create New Mode</h3>
          <form id="modeForm" onsubmit="createMode(event)">
            <div class="form-group">
              <input type="text" id="modeName" placeholder="Mode name" required>
            </div>
            <div class="form-group">
              <select id="baseMode">
                <option value="dev">dev</option>
                <option value="test">test</option>
                <option value="prod">prod</option>
              </select>
            </div>
            <button type="submit">Create Mode</button>
          </form>
          <pre id="modeResult"></pre>
        </div>
        
        <script>
          async function createMode(e) {
            e.preventDefault();
            const data = {
              name: document.getElementById('modeName').value,
              base_mode: document.getElementById('baseMode').value
            };
            const res = await fetch('/modes', {
              method: 'POST',
              headers: { 'Authorization': 'Bearer ' + window.__HUB_TOKEN__, 'Content-Type': 'application/json' },
              body: JSON.stringify(data)
            });
            document.getElementById('modeResult').textContent = JSON.stringify(await res.json(), null, 2);
          }
        </script>
      `;
      return baseHtml('Modes', content);
    }

    if (pathname === '/ui/sessions') {
      let rows = data.sessions.map(s => `
        <tr>
          <td><code>${s.id}</code></td>
          <td>${s.status || 'active'}</td>
          <td>${s.last_active ? new Date(s.last_active).toLocaleString() : 'N/A'}</td>
        </tr>
      `).join('');
      if (!rows) rows = '<tr><td colspan="3">No sessions found</td></tr>';
      
      const content = `
        <h2>👥 Sessions</h2>
        <p>Total: ${data.sessions.length} sessions</p>
        <table>
          <thead><tr><th>ID</th><th>Status</th><th>Last Active</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      `;
      return baseHtml('Sessions', content);
    }

    return baseHtml('Not Found', '<div class="status warning">Page not found</div>');
  };

  // --- Hub Server ---
  const parseBody = (req) => new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch(e) { resolve({}); } });
    req.on('error', reject);
  });

  const sendJson = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };

  // Check auth header: Bearer token REQUIRED on all non-public routes
  // (/health and GET /ui* are exempt above). No default, no bypass.
  const checkAuth = (req) => {
    const authHeader = req.headers['authorization'];
    return typeof authHeader === 'string' && authHeader === 'Bearer ' + HUB_TOKEN;
  };

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, `http://127.0.0.1:${HUB_PORT}`);
    // Accept both /api/* and bare paths (the Discord bridge and integration tests use /api/*)
    const pathname = parsed.pathname.replace(/^\/api/, '');
    const method = req.method;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (method === 'OPTIONS') { sendJson(res, 200, {}); return; }

    // Health endpoint - no auth required
    if (pathname === '/health' && method === 'GET') {
      sendJson(res, 200, { status: 'ok', port: HUB_PORT, sessions: store.sessions.length, modes: store.modes?.length || 0, harness: harnessBridge.status() });
      return;
    }

    // UI endpoint - no auth required for viewing
    if (pathname === '/ui' || pathname === '/ui/' || pathname.startsWith('/ui/')) {
      const uiContent = renderUI(pathname, store);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(uiContent);
      return;
    }

    // Auth check
    if (!checkAuth(req)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    // === HARNESS (live dsh gateway) ===
    // Delegates all /harness/* routes to the bridge supervisor.
    if (await harnessBridge.handle(req, res, { pathname, method, sendJson, parseBody })) return;

    // === SESSIONS ===
    if (pathname === '/sessions' && method === 'GET') {
      sendJson(res, 200, store.sessions);
      return;
    }

    if (pathname === '/sessions' && method === 'POST') {
      const body = await parseBody(req);
      // Honor an explicit id so a REAL DSH agent session can be registered by
      // its actual id. The resource-mgr wake watcher drives pending deliveries
      // by subscriber_id, which must equal the live DSH session id for wake to
      // succeed, and POST /sessions/:id/delivers derives subscriber_id from the
      // URL path. Auto-generating an id would make them irreconcilable.
      let newId = (body.id && typeof body.id === 'string' && body.id.trim())
        ? body.id.trim()
        : store.generateId();
      if (store.sessions.find(s => s.id === newId)) {
        sendJson(res, 409, { error: `Session id already exists: ${newId}` });
        return;
      }
      const session = {
        id: newId,
        name: body.name || body.session_name || `session-${newId.slice(0, 8)}`,
        parent_id: body.parent_id || null,
        project_id: body.project_id || body.projectId || 'default',
        mode_id: body.mode_id || null,
        prompt_version: 0,
        status: 'created',
        model_route: body.model_route || null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      store.sessions.push(session);
      saveAll();
      logger.info(`Session created: ${session.id}`);
      sendJson(res, 201, session);
      return;
    }

    const sessionMatch = pathname.match(/^\/sessions\/([^\/]+)$/);
    if (sessionMatch && method === 'GET') {
      const sid = sessionMatch[1];
      const session = store.sessions.find(s => s.id === sid);
      if (session) {
        sendJson(res, 200, session);
      } else {
        sendJson(res, 404, { error: 'Session not found' });
      }
      return;
    }

    if (sessionMatch && method === 'PUT') {
      const sid = sessionMatch[1];
      const idx = store.sessions.findIndex(s => s.id === sid);
      if (idx === -1) { sendJson(res, 404, { error: 'Session not found' }); return; }
      const body = await parseBody(req);
      Object.assign(store.sessions[idx], body, { updated_at: new Date().toISOString() });
      saveAll();
      sendJson(res, 200, store.sessions[idx]);
      return;
    }

    if (sessionMatch && method === 'DELETE') {
      const sid = sessionMatch[1];
      store.sessions = store.sessions.filter(s => s.id !== sid);
      saveAll();
      sendJson(res, 200, { deleted: true });
      return;
    }

    // Archive a session (Discord bridge removes its channel on status change)
    const archiveMatch = pathname.match(/^\/sessions\/([^\/]+)\/archive$/);
    if (archiveMatch && method === 'POST') {
      const sid = archiveMatch[1];
      const idx = store.sessions.findIndex(s => s.id === sid);
      if (idx === -1) { sendJson(res, 404, { error: 'Session not found' }); return; }
      store.sessions[idx].status = 'archived';
      store.sessions[idx].updated_at = new Date().toISOString();
      saveAll();
      logger.info(`Session archived: ${sid}`);
      sendJson(res, 200, store.sessions[idx]);
      return;
    }

    // === PER-SESSION DELIVERIES (inbox/outbox used by the Discord bridge) ===
    const sessionDeliveryMatch = pathname.match(/^\/sessions\/([^\/]+)\/deliveries$/);
    if (sessionDeliveryMatch && method === 'POST') {
      const sid = sessionDeliveryMatch[1];
      if (!store.sessions.find(s => s.id === sid)) {
        sendJson(res, 404, { error: 'Session not found' });
        return;
      }
      const body = await parseBody(req);
      // Idempotency: the Discord bridge retries posts when the hub is briefly
      // unreachable, so don't create a duplicate delivery for the same
      // Discord message.
      if (body.discordMessageId) {
        const existing = store.deliveries.find(
          d => d.session_id === sid && d.discord_message_id === body.discordMessageId
        );
        if (existing) {
          sendJson(res, 200, existing);
          return;
        }
      }
      const delivery = {
        id: store.generateId(),
        session_id: sid,
        subscriber_id: sid,
        broadcast_id: null,
        type: body.type || 'message',
        user: body.user || 'unknown',
        content: body.content || '',
        attachments: body.attachments || [],
        metadata: body.metadata || null,
        source: body.source || null,
        discord_message_id: body.discordMessageId || null,
        status: 'pending',
        // Default per-session posts to immediate so the resource-mgr wake
        // watcher (which filters on wake_policy === 'immediate') drives them
        // without a live Discord bridge. Mirrors the broadcast paths.
        wake_policy: body.wake_policy || 'immediate',
        deliver_at: new Date().toISOString(),
        retry_count: 0,
        created_at: new Date().toISOString()
      };
      store.deliveries.push(delivery);
      saveAll();
      logger.info(`Delivery created for session ${sid}: ${delivery.id}`);
      sendJson(res, 201, delivery);
      return;
    }

    if (sessionDeliveryMatch && method === 'GET') {
      const sid = sessionDeliveryMatch[1];
      const since = parsed.searchParams.get('since');
      let deliveries = store.deliveries.filter(d => d.session_id === sid);
      if (since) {
        const sinceMs = parseInt(since, 10);
        if (!Number.isNaN(sinceMs)) {
          deliveries = deliveries.filter(d => new Date(d.created_at).getTime() >= sinceMs);
        }
      }
      sendJson(res, 200, deliveries);
      return;
    }

    // === STATE (key/value per session) ===
    const stateMatch = pathname.match(/^\/sessions\/([^\/]+)\/state$/);
    if (stateMatch && method === 'GET') {
      const sid = stateMatch[1];
      const stateItems = store.state.filter(s => s.session_id === sid);
      sendJson(res, 200, stateItems);
      return;
    }

    if (stateMatch && method === 'PUT') {
      const sid = stateMatch[1];
      const body = await parseBody(req);
      const { key, value } = body;
      if (!key) { sendJson(res, 400, { error: 'key required' }); return; }

      // Check if session exists
      if (!store.sessions.find(s => s.id === sid)) {
        sendJson(res, 404, { error: 'Session not found' });
        return;
      }

      const existing = store.state.find(s => s.session_id === sid && s.key === key);
      if (existing) {
        existing.value = value;
        existing.version = (existing.version || 0) + 1;
        existing.updated_at = new Date().toISOString();
      } else {
        store.state.push({ session_id: sid, key, value, version: 1, updated_at: new Date().toISOString() });
      }
      saveAll();
      sendJson(res, 200, { session_id: sid, key, value, version: (store.state.find(s => s.session_id === sid && s.key === key)?.version || 1) });
      return;
    }

    // === MODES ===
    if (pathname === '/modes' && method === 'GET') {
      sendJson(res, 200, store.modes);
      return;
    }

    if (pathname === '/modes' && method === 'POST') {
      const body = await parseBody(req);
      const mode = {
        id: store.generateId(),
        name: body.name || `mode-${store.generateId().slice(0, 6)}`,
        base_mode: body.base_mode || null,
        description: body.description || '',
        model_route: body.model_route || null,
        tools_json: JSON.stringify(body.tools_json || []),
        autonomy: body.autonomy !== undefined ? body.autonomy : 1,
        context_budget: body.context_budget || null,
        prompt_layers_json: JSON.stringify(body.prompt_layers_json || []),
        version: 1,
        created_at: new Date().toISOString()
      };
      store.modes.push(mode);
      saveAll();
      logger.info(`Mode created: ${mode.id} (${mode.name})`);
      sendJson(res, 201, mode);
      return;
    }

    const modeMatch = pathname.match(/^\/modes\/([^\/]+)$/);
    if (modeMatch && method === 'GET') {
      const mid = modeMatch[1];
      const mode = store.modes.find(m => m.id === mid);
      if (mode) { sendJson(res, 200, mode); }
      else { sendJson(res, 404, { error: 'Mode not found' }); }
      return;
    }

    if (modeMatch && method === 'PUT') {
      const mid = modeMatch[1];
      const idx = store.modes.findIndex(m => m.id === mid);
      if (idx === -1) { sendJson(res, 404, { error: 'Mode not found' }); return; }
      const body = await parseBody(req);
      const prev = { ...store.modes[idx] };
      Object.assign(store.modes[idx], body, {
        updated_at: new Date().toISOString(),
        version: (store.modes[idx].version || 0) + 1
      });
      saveAll();
      sendJson(res, 200, { ...store.modes[idx], prev });
      return;
    }

    if (modeMatch && method === 'DELETE') {
      const mid = modeMatch[1];
      store.modes = store.modes.filter(m => m.id !== mid);
      saveAll();
      sendJson(res, 200, { deleted: true });
      return;
    }

    // === BROADCASTS / TOPICS ===
    // Publishing to a broadcast or a topic creates a broadcast row and fans
    // out one pending delivery per subscriber into the LIVE queue.
    if (pathname === '/broadcasts' && method === 'POST') {
      const body = await parseBody(req);
      const name = body.name || `broadcast-${store.generateId().slice(0, 6)}`;
      const { broadcast, deliveries } = publishTopic(name, body);
      broadcast.deliveries = deliveries.length;
      sendJson(res, 201, broadcast);
      return;
    }

    // List all topics (T2b usability): unique names derived from broadcasts
    // and subscription rows, with pending/acked depth and subscriber counts.
    if (pathname === '/topics' && method === 'GET') {
      const names = new Set();
      for (const b of store.broadcasts) if (b.name) names.add(b.name);
      for (const s of store.subscriptions) {
        if (s.broadcast_name) names.add(s.broadcast_name);
        if (s.topic) names.add(s.topic);
      }
      const list = [...names].sort().map((name) => {
        const rows = store.deliveries.filter(d => {
          const b = d.broadcast_id ? store.broadcasts.find(x => x.id === d.broadcast_id) : null;
          return (b && b.name === name) || d.topic === name;
        });
        const ackedRows = store.deliveriesAcked.filter(d => {
          const b = d.broadcast_id ? store.broadcasts.find(x => x.id === d.broadcast_id) : null;
          return (b && b.name === name) || d.topic === name;
        });
        return {
          topic: name,
          pending: rows.filter(d => d.status === 'pending' || d.status === 'waking').length,
          acked: ackedRows.length,
          subscribers: store.subscriptions
            .filter(s => s.broadcast_name === name || s.topic === name)
            .map(s => s.subscriber_id)
        };
      });
      sendJson(res, 200, list);
      return;
    }

    // Topic messages: same as /broadcasts with the topic name in the path.
    // Any client can publish to any topic (multi-publisher per topic).
    const topicMsgMatch = pathname.match(/^\/topics\/([^\/]+)\/messages$/);
    if (topicMsgMatch && method === 'POST') {
      const body = await parseBody(req);
      const { broadcast, deliveries } = publishTopic(decodeURIComponent(topicMsgMatch[1]), body);
      broadcast.deliveries = deliveries.length;
      sendJson(res, 201, broadcast);
      return;
    }

    // Topic stats: unacked (live) depth, archived count, subscribers.
    const topicStatsMatch = pathname.match(/^\/topics\/([^\/]+)$/);
    if (topicStatsMatch && method === 'GET') {
      const name = decodeURIComponent(topicStatsMatch[1]);
      const nameOf = d => {
        const b = d.broadcast_id ? store.broadcasts.find(x => x.id === d.broadcast_id) : null;
        return b ? b.name : null;
      };
      sendJson(res, 200, {
        topic: name,
        pending: store.deliveries.filter(d => nameOf(d) === name).length,
        acked: store.deliveriesAcked.filter(d => nameOf(d) === name).length,
        subscribers: store.subscriptions
          .filter(s => s.broadcast_name === name || s.topic === name)
          .map(s => s.subscriber_id)
      });
      return;
    }

    if (pathname === '/broadcasts' && method === 'GET') {
      // Opt-in replay filters (T4): ?topic=<name>&since=<ISO|epoch-ms>&last=N
      // [&project_id=<id>]. With NO filter params the full list is returned
      // unchanged — resource-mgr's deliveryText resolves broadcasts by id
      // from the full array, so the default shape must not move. When any
      // filter is present, `last` defaults to 50 (cap 500) and rows come back
      // in chronological order (newest last), ready for replay.
      const params = new URL(req.url, 'http://127.0.0.1').searchParams;
      const topic = params.get('topic');
      const since = params.get('since');
      const lastRaw = params.get('last');
      const projectId = params.get('project_id');
      if (topic === null && since === null && lastRaw === null && projectId === null) {
        sendJson(res, 200, store.broadcasts);
        return;
      }
      let rows = store.broadcasts.slice();
      if (topic && topic !== '*') rows = rows.filter(b => b.name === topic);
      if (projectId) rows = rows.filter(b => (b.project_id || 'default') === projectId);
      if (since) {
        const sinceMs = /^\d+$/.test(since) ? Number(since) : Date.parse(since);
        if (Number.isFinite(sinceMs)) rows = rows.filter(b => Date.parse(b.created_at) >= sinceMs);
      }
      let last = lastRaw === null ? 50 : parseInt(lastRaw, 10);
      if (!Number.isFinite(last) || last < 1) last = 50;
      if (last > 500) last = 500;
      sendJson(res, 200, rows.slice(-last));
      return;
    }

    // Get the session's receive queue (LIVE = unacked only, oldest first).
    // Only topic/broadcast messages count as inbound; ?acked=1 returns the
    // subscriber's archived (acked/expired) rows instead, newest first.
    const inboxMatch = pathname.match(/^\/sessions\/([^\/]+)\/inbox$/);
    if (inboxMatch && method === 'GET') {
      const sid = inboxMatch[1];
      const params = new URL(req.url, 'http://127.0.0.1').searchParams;
      if (params.get('acked') === '1') {
        sendJson(res, 200, store.deliveriesAcked.filter(d => d.subscriber_id === sid).slice(0, 200));
        return;
      }
      const inbox = store.deliveries
        .filter(d => d.subscriber_id === sid && d.broadcast_id)
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
        .slice(0, 200);
      sendJson(res, 200, inbox);
      return;
    }

    // === LEASES ===
    if (pathname === '/leases' && method === 'GET') {
      sendJson(res, 200, store.leases);
      return;
    }

    if (pathname === '/leases' && method === 'POST') {
      const body = await parseBody(req);
      const { action, resource, holder, ttl } = body;

      if (action === 'checkout') {
        const now = new Date();
        const expires = new Date(now.getTime() + (ttl || 300000));
        const lease = {
          id: store.generateId(),
          resource,
          holder_session_id: holder,
          acquired_at: now.toISOString(),
          expires_at: expires.toISOString()
        };
        store.leases.push(lease);
        saveAll();
        sendJson(res, 201, lease);
        return;
      }

      if (action === 'checkin') {
        const idx = store.leases.findIndex(l => l.resource === resource && l.holder_session_id === holder && new Date(l.expires_at) > new Date());
        if (idx === -1) { sendJson(res, 404, { error: 'Lease not found' }); return; }
        store.leases.splice(idx, 1);
        saveAll();
        sendJson(res, 200, { released: resource });
        return;
      }

      sendJson(res, 400, { error: 'Unknown lease action' });
      return;
    }

    // === SUBSCRIPTIONS ===
    // Subscribe a session to a topic (multi-subscriber fan-out). `topic` is
    // an alias for `broadcast_name`. Optional `wake_mode` (T2b): 'auto' |
    // 'append' | 'turn' — how resource-mgr wakes this subscriber when a
    // delivery for it arrives. Validated; unknown values are rejected.
    const WAKE_MODES = new Set(['auto', 'append', 'turn']);
    if (pathname === '/subscriptions' && method === 'POST') {
      const body = await parseBody(req);
      const name = body.broadcast_name || body.topic;
      if (!body.subscriber_id || !name) {
        sendJson(res, 400, { error: 'subscriber_id and broadcast_name (or topic) are required' });
        return;
      }
      const wakeMode = body.wake_mode || 'auto';
      if (!WAKE_MODES.has(wakeMode)) {
        sendJson(res, 400, { error: `wake_mode must be one of: ${[...WAKE_MODES].join(', ')} (got ${JSON.stringify(wakeMode)})` });
        return;
      }
      const sub = {
        id: store.generateId(),
        subscriber_id: body.subscriber_id,
        broadcast_name: name,
        wake_policy: body.wake_policy || 'immediate',
        wake_mode: wakeMode,
        created_at: new Date().toISOString()
      };
      store.subscriptions.push(sub);
      saveAll();
      sendJson(res, 201, sub);
      return;
    }

    if (pathname === '/subscriptions' && method === 'GET') {
      sendJson(res, 200, store.subscriptions);
      return;
    }

    // Delete one subscription (cleanup / unsubscribe).
    const subDeleteMatch = pathname.match(/^\/subscriptions\/([^\/]+)$/);
    if (subDeleteMatch && method === 'DELETE') {
      const id = decodeURIComponent(subDeleteMatch[1]);
      const idx = store.subscriptions.findIndex(s => s.id === id);
      if (idx === -1) { sendJson(res, 404, { error: 'Subscription not found' }); return; }
      const [removed] = store.subscriptions.splice(idx, 1);
      saveAll();
      sendJson(res, 200, { deleted: removed.id });
      return;
    }

    // === PROJECTS ===
    // Lightweight registry for grouping sessions / modes / broadcasts.
    if (pathname === '/projects' && method === 'GET') {
      sendJson(res, 200, store.projects);
      return;
    }

    if (pathname === '/projects' && method === 'POST') {
      const body = await parseBody(req);
      if (!body.name) {
        sendJson(res, 400, { error: 'name is required' });
        return;
      }
      const project = {
        id: store.generateId(),
        name: body.name,
        description: body.description || '',
        created_at: new Date().toISOString()
      };
      store.projects.push(project);
      saveAll();
      sendJson(res, 201, project);
      return;
    }

    // === DELIVERIES ===
    // The live queue holds pending (unacked) rows only; ?acked=1 returns
    // the acked archive instead.
    if (pathname === '/deliveries' && method === 'GET') {
      const params = new URL(req.url, 'http://127.0.0.1').searchParams;
      if (params.get('acked') === '1') {
        // ?status=dead-lettered (or 'expired'/'acked') filters the archive.
        const status = params.get('status');
        sendJson(res, 200, status
          ? store.deliveriesAcked.filter(r => r.status === status)
          : store.deliveriesAcked);
        return;
      }
      sendJson(res, 200, store.deliveries);
      return;
    }

    // Acknowledge a delivery: POP it out of the live queue into the acked
    // archive (with acked_at). The live queue depth is the true unacked
    // count; the archive preserves what was acked.
    const ackMatch = pathname.match(/^\/deliveries\/([^\/]+)\/ack$/);
    if (ackMatch && method === 'POST') {
      const did = ackMatch[1];
      const archived = store.ackDelivery(did);
      if (!archived) {
        sendJson(res, 404, { error: 'Delivery not found in the live queue (already acked or expired — see ?acked=1)' });
        return;
      }
      sendJson(res, 200, archived);
      return;
    }

    // Status/claim updates on a live-queue delivery (resource-mgr wake flow).
    // Terminal transitions delegate to the archive path so the live queue
    // depth stays the true unacked count.
    const deliveryPutMatch = pathname.match(/^\/deliveries\/([^\/]+)$/);
    if (deliveryPutMatch && method === 'PUT') {
      const did = deliveryPutMatch[1];
      const body = await parseBody(req);

      if (body.status === 'acknowledged' || body.status === 'acked') {
        const archived = store.ackDelivery(did, body.claimed_by || null);
        if (!archived) {
          sendJson(res, 404, { error: 'Delivery not found in the live queue (already acked or expired — see ?acked=1)' });
          return;
        }
        sendJson(res, 200, archived);
        return;
      }

      if (body.status === 'dead-lettered' || body.status === 'expired') {
        const archived = store.expireDelivery(did, body.reason || null);
        if (!archived) {
          sendJson(res, 404, { error: 'Delivery not found in the live queue (already acked or expired — see ?acked=1)' });
          return;
        }
        if (body.status === 'dead-lettered') {
          archived.status = 'dead-lettered';
          archived.dead_letter_reason = body.reason || null;
          archived.dead_lettered_at = new Date().toISOString();
          if (body.retry_count !== undefined) archived.retry_count = body.retry_count;
          saveAll();
        }
        sendJson(res, 200, archived);
        return;
      }

      const idx = store.deliveries.findIndex(d => d.id === did);
      if (idx === -1) {
        sendJson(res, 404, { error: 'Delivery not found in the live queue (already acked or expired — see ?acked=1)' });
        return;
      }
      const row = store.deliveries[idx];
      if (body.status) row.status = body.status;
      if (body.claimed_by) row.claimed_by = body.claimed_by;
      if (body.note !== undefined) row.note = body.note;
      if (body.retry_count !== undefined) row.retry_count = body.retry_count;
      row.updated_at = new Date().toISOString();
      saveAll();
      sendJson(res, 200, row);
      return;
    }

    // 404 for everything else
    sendJson(res, 404, { error: 'Not found', path: pathname });
  });

  // Start server
  server.listen(HUB_PORT, '127.0.0.1', () => {
    logger.info(`Hub server listening on 127.0.0.1:${HUB_PORT}`);
  });

  server.on('error', (err) => {
    logger.error(`Hub server error: ${err.message}`);
  });

  // Close the hub server when this plugin is disposed (reverse of listen above).
  ctx.effect(() => () => {
    try { server.close(); } catch {}
  }, 'coord-hub-server');

  // --- Cordis Service: coordHub ---
  ctx.provide('coordHub', {
    // Session operations
    createSession: (params) => {
      const session = {
        id: store.generateId(),
        parent_id: params.parent_id || null,
        project_id: params.project_id || 'default',
        mode_id: params.mode_id || null,
        prompt_version: 0,
        status: 'created',
        model_route: params.model_route || null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      store.sessions.push(session);
      saveAll();
      return session;
    },

    getSession: (id) => store.sessions.find(s => s.id === id),
    getSessions: () => [...store.sessions],

    // Mode operations
    createMode: (params) => {
      const mode = {
        id: store.generateId(),
        name: params.name || `mode-${store.generateId().slice(0, 6)}`,
        base_mode: params.base_mode || null,
        description: params.description || '',
        model_route: params.model_route || null,
        tools_json: JSON.stringify(params.tools_json || []),
        autonomy: params.autonomy !== undefined ? params.autonomy : 1,
        context_budget: params.context_budget || null,
        prompt_layers_json: JSON.stringify(params.prompt_layers_json || []),
        version: 1,
        created_at: new Date().toISOString()
      };
      store.modes.push(mode);
      saveAll();
      return mode;
    },

    getMode: (id) => store.modes.find(m => m.id === id),
    getModes: () => [...store.modes],

    // State operations
    getState: (sid) => store.state.filter(s => s.session_id === sid),
    updateState: (sid, key, value) => {
      const existing = store.state.find(s => s.session_id === sid && s.key === key);
      if (existing) {
        existing.value = value;
        existing.version = (existing.version || 0) + 1;
        existing.updated_at = new Date().toISOString();
      } else {
        store.state.push({ session_id: sid, key, value, version: 1, updated_at: new Date().toISOString() });
      }
      saveAll();
      return { session_id: sid, key, value, version: (store.state.find(s => s.session_id === sid && s.key === key)?.version || 1) };
    },

    // Broadcast / topic operations
    createBroadcast: (params) => {
      const { broadcast, deliveries } = publishTopic(
        params.name || `broadcast-${store.generateId().slice(0, 6)}`,
        params || {}
      );
      broadcast.deliveries = deliveries.length;
      return broadcast;
    },

    publish: (topic, params) => {
      const { broadcast, deliveries } = publishTopic(topic, params || {});
      return { broadcast, deliveryIds: deliveries.map(d => d.id) };
    },

    getTopic: (name) => {
      const nameOf = d => {
        const b = d.broadcast_id ? store.broadcasts.find(x => x.id === d.broadcast_id) : null;
        return b ? b.name : null;
      };
      return {
        topic: name,
        pending: store.deliveries.filter(d => nameOf(d) === name).length,
        acked: store.deliveriesAcked.filter(d => nameOf(d) === name).length,
        subscribers: store.subscriptions
          .filter(s => s.broadcast_name === name || s.topic === name)
          .map(s => s.subscriber_id)
      };
    },

    getInbox: (subscriberId) =>
      store.deliveries
        .filter(d => d.subscriber_id === subscriberId && d.broadcast_id)
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at)),

    ack: (deliveryId) => store.ackDelivery(deliveryId),

    getBroadcasts: () => [...store.broadcasts],
    subscribe: (subscriberId, broadcastName, wakePolicy, wakeMode) => {
      const sub = {
        id: store.generateId(),
        subscriber_id: subscriberId,
        broadcast_name: broadcastName,
        wake_policy: wakePolicy || 'immediate',
        wake_mode: wakeMode || 'auto',
        created_at: new Date().toISOString()
      };
      store.subscriptions.push(sub);
      saveAll();
      return sub;
    },

    // Lease operations
    checkoutLease: (resource, holder, ttl) => {
      const lease = {
        id: store.generateId(),
        resource,
        holder_session_id: holder,
        acquired_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + (ttl || 300000)).toISOString()
      };
      store.leases.push(lease);
      saveAll();
      return lease;
    },

    checkinLease: (resource, holder) => {
      const idx = store.leases.findIndex(l => l.resource === resource && l.holder_session_id === holder && new Date(l.expires_at) > new Date());
      if (idx === -1) return null;
      store.leases.splice(idx, 1);
      saveAll();
      return { released: resource };
    },

    isLeaseHeld: (resource) => {
      return store.leases.some(l => l.resource === resource && new Date(l.expires_at) > new Date());
    },

    getLeases: () => [...store.leases],

    // Hub info
    getHubInfo: () => ({ port: HUB_PORT, sessions: store.sessions.length, modes: store.modes.length })
  });

  logger.info('Coordination Core initialized');
}

// Standalone mode: `node coord-core/index.js` starts the hub server directly
// (e.g. from start-hub.sh) without the DSH plugin loader.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const standaloneCtx = {
    get: (name) => (name === 'logger' ? console : null),
    provide: () => {},
    effect: () => {}
  };
  apply(standaloneCtx, {
    hubPort: process.env.DSH_COORD_HUB_PORT,
    hubToken: process.env.DSH_COORD_HUB_TOKEN
  });
}

export { name, inject, apply };
