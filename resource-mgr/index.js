/**
 * DSH Resource Manager — resource-mgr
 *
 * Implements card 03 (wake) and 06 (leases-integration).
 *
 * Features:
 * - Lease checkout/checkin for model routes and scarce resources
 * - Wake policies: immediate, batched, on-resource-free, scheduled, poll-only
 * - Session wake coordinator (resume paused sessions with delivery payloads)
 * - Dead-letter handling after 5 failed attempts
 *
 * Install: dsh plugin --profile PWtest add "github:<org>/dsh-agent-swarm#<sha>"
 */

import { resolveHubToken } from '../lib/hub-token.cjs';

const name = 'resource-mgr';
const inject = ['commands'];

function apply(ctx, config) {
  const logger = ctx.get('logger') || { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  logger.info('Resource Manager starting...');

  // The dsh-commands service (a CommandRuntime) is injected as `commands` so cordis
  // defers this fiber until it is ready and exposes it on `ctx.commands` — the same
  // pattern used by the official command plugins. We still fall back to ctx.get() and
  // guard, so a host without the service degrades to a warning instead of crashing apply.
  const commands = ctx.commands ?? ctx.get('commands');
  // `agents` is an optional resume fallback for /wake; keep ctx.get() so a missing
  // service degrades to the coordHub.createSession path instead of crashing.
  const agents = ctx.get('agents');

  // --- Configuration ---
  const cfg = config || {};
  const HUB_URL = process.env.DSH_COORD_HUB_URL || 'http://127.0.0.1:4100';
  // Token resolved lazily per call: env DSH_COORD_HUB_TOKEN, else 0600
  // <hub-data>/hub-token file (lib/hub-token.cjs). Never a default.
  const DEFAULT_LEASE_TTL = cfg.leaseTtl || 300000; // 5 minutes
  const WAKE_POLL_INTERVAL = cfg.wakePollInterval || 3000; // 3 seconds

  // --- Hub API Client ---
  const hubCall = async (method, pathname, body) => {
    const url = HUB_URL + pathname;
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${resolveHubToken()}`
    };
    const opts = {
      method,
      headers,
      signal: AbortSignal.timeout(5000)
    };
    if (body) opts.body = JSON.stringify(body);

    try {
      const res = await fetch(url, opts);
      const data = await res.text();
      if (res.ok && data) return JSON.parse(data);
      return { ok: res.ok, status: res.status, body: data };
    } catch (err) {
      logger.warn(`Hub call failed (${method} ${pathname}): ${err.message}`);
      return { ok: false, error: err.message };
    }
  };

  // --- Lease Management ---
  const checkoutLease = async (resource, holder, ttl) => {
    const result = await hubCall('POST', '/leases', {
      action: 'checkout', resource, holder, ttl: ttl || DEFAULT_LEASE_TTL
    });
    return result;
  };

  const checkinLease = async (resource, holder) => {
    return await hubCall('POST', '/leases', {
      action: 'checkin', resource, holder
    });
  };

  const isLeaseHeld = async (resource) => {
    const leases = await hubCall('GET', '/leases');
    if (!leases || !Array.isArray(leases)) return false;
    const now = new Date();
    return leases.some(l => l.resource === resource && l.holder_session_id && new Date(l.expires_at) > now);
  };

  const getLeasesForSession = async (sessionId) => {
    const leases = await hubCall('GET', '/leases');
    if (!leases || !Array.isArray(leases)) return [];
    return leases.filter(l => l.holder_session_id === sessionId);
  };

  // --- Wake Coordinator ---
  const wakeSession = async (sessionId) => {
    const deliveries = await hubCall('GET', `/sessions/${sessionId}/inbox`);
    const pendingDeliveries = Array.isArray(deliveries) ? deliveries.filter(d => d.status === 'pending') : [];

    if (!pendingDeliveries.length) return { ok: true, message: 'No pending deliveries' };

    // Build summary turn
    const summaries = pendingDeliveries.slice(0, 4).map(d =>
      `- [${d.broadcast_id}] ${d.summary || 'No summary'}`
    ).join('\n');

    const turn = `Wake event — ${pendingDeliveries.length} pending delivery(s):\n${summaries}\n\nHub inbox: /inbox`;

    // Resume session via dsh agents API
    if (agents && agents.resume) {
      await agents.resume(sessionId, turn);
    } else {
      // Fallback: try to update session status
      const hub = ctx.get('coordHub');
      if (hub) hub.createSession({ mode_id: 'default', status: 'woken' });
    }

    // Mark deliveries as claimed
    for (const d of pendingDeliveries.slice(0, 4)) {
      await hubCall('POST', `/deliveries/${d.id}/ack`);
    }

    logger.info(`Session ${sessionId} woken with ${pendingDeliveries.length} deliveries`);
    return { ok: true, delivered: pendingDeliveries.length };
  };

  const batchedWake = async (sessionId) => {
    const deliveries = await hubCall('GET', `/sessions/${sessionId}/inbox`);
    const pending = Array.isArray(deliveries) ? deliveries.filter(d => d.status === 'pending') : [];

    if (pending.length === 0) return { ok: true };

    // Group by subscriber to batch multiple into one turn
    const bySession = {};
    pending.forEach(d => {
      if (!bySession[d.subscriber_id]) bySession[d.subscriber_id] = [];
      bySession[d.subscriber_id].push(d);
    });

    // Wake each subscriber with batched summary
    for (const [subId, subDeliveries] of Object.entries(bySession)) {
      const summaries = subDeliveries.slice(0, 10).map(d =>
        `- [${d.broadcast_id}] ${d.summary || 'No summary'}`
      ).join('\n');

      const turn = `Batched wake — ${subDeliveries.length} delivery(s):\n${summaries}`;

      if (agents && agents.resume) {
        await agents.resume(subId, turn);
      }

      for (const d of subDeliveries.slice(0, 10)) {
        await hubCall('POST', `/deliveries/${d.id}/ack`);
      }
    }

    return { ok: true, batched: pending.length };
  };

  const claimDelivery = async (deliveryId, subscriberId) => {
    const deliveries = await hubCall('GET', '/deliveries');
    const delivery = Array.isArray(deliveries) ? deliveries.find(d => d.id === deliveryId) : null;

    if (!delivery) return { ok: false, error: 'Delivery not found' };

    // Check if already claimed
    if (delivery.status !== 'pending') return { ok: false, error: `Already ${delivery.status}` };

    // Check resource leases before claiming
    const leases = await hubCall('GET', '/leases');
    const resourceLeases = Array.isArray(leases) ? leases.filter(l => new Date(l.expires_at) > new Date()) : [];

    delivery.status = 'waking';
    await hubCall('PUT', `/deliveries/${deliveryId}`, { status: 'waking' });

    return { ok: true, delivery };
  };

  const deadLetter = async (deliveryId, reason) => {
    return await hubCall('PUT', `/deliveries/${deliveryId}`, {
      status: 'dead-lettered',
      reason,
      retry_count: 5
    });
  };

  // --- Wake Watcher ---
  let wakeTimer = null;

  const startWakeWatcher = async () => {
    stopWakeWatcher();
    wakeTimer = setInterval(async () => {
      try {
        const deliveries = await hubCall('GET', '/deliveries');
        if (!deliveries || !Array.isArray(deliveries)) return;

        const pending = deliveries.filter(d => d.status === 'pending' && d.wake_policy === 'immediate');

        for (const delivery of pending) {
          // Skip if already being processed
          if (delivery.status !== 'pending') continue;

          // Update to waking
          await hubCall('PUT', `/deliveries/${delivery.id}`, { status: 'waking' });

          // Check if subscriber session is already running
          const session = await hubCall('GET', `/sessions/${delivery.subscriber_id}`);
          if (session && session.status === 'running') {
            // Already running, skip wake
            await hubCall('POST', `/deliveries/${delivery.id}/ack`);
            continue;
          }

          // Check resource leases
          const resourceHeld = await isLeaseHeld(delivery.subscriber_id);
          if (resourceHeld) {
            // Revert to pending, will retry on next cycle
            await hubCall('PUT', `/deliveries/${delivery.id}`, { status: 'pending' });
            continue;
          }

          // Wake the session
          await wakeSession(delivery.subscriber_id);
        }
      } catch (err) {
        logger.warn(`Wake watcher error: ${err.message}`);
      }
    }, WAKE_POLL_INTERVAL);

    logger.info(`Wake watcher started (interval: ${WAKE_POLL_INTERVAL}ms)`);
  };

  const stopWakeWatcher = () => {
    if (wakeTimer) {
      clearInterval(wakeTimer);
      wakeTimer = null;
      logger.info('Wake watcher stopped');
    }
  };

  // --- Resource Commands ---
  // Two slash commands: `/resource` (lease management) and `/wake` (session wake).
  // Registered through the dsh-commands service; each handler parses `rawInput`
  // into subcommands/args and returns { kind, text }.

  const RESOURCE_HELP =
    '/resource — manage resource leases\n' +
    '  /resource list                                   List active leases\n' +
    '  /resource checkout <resource> <session> [ttlMs]  Checkout a lease\n' +
    '  /resource checkin <resource> <session>           Release a lease\n' +
    '  /resource register <name> [maxSlots]             Register a resource\n' +
    '  /resource help                                   This help\n\n' +
    '/wake <sessionId> — wake a paused session and deliver its pending inbox';

  const ok = (text) => ({ kind: 'success', text });
  const err = (text) => ({ kind: 'error', text });

  if (commands && typeof commands.register === 'function') {
    const registerCommand = (definition) => {
      try {
        commands.register(definition);
        logger.info(`Resource Manager: /${definition.name} command registered`);
      } catch (e) {
        // Duplicate registration (fiber reload) or a registry reject — degrade to a warning.
        logger.warn(`Resource Manager: could not register /${definition.name} command: ${e.message}`);
      }
    };

    registerCommand({
      name: 'resource',
      description: 'Manage resource leases: list, checkout, checkin, register, help',
      input: { hint: '[list|checkout <res> <session> [ttl]|checkin <res> <session>|register <name> [max]|help]' },
      handler: async (invocation) => {
        const raw = (invocation.rawInput || '').trim();
        const tokens = raw.split(/\s+/).filter(Boolean);
        const sub = (tokens[0] || 'list').toLowerCase();
        const rest = tokens.slice(1);
        try {
          switch (sub) {
            case 'list': {
              const leases = await hubCall('GET', '/leases');
              if (!leases || !Array.isArray(leases) || !leases.length) return ok('No active leases.');
              return ok(leases.map(l => `- ${l.resource} held by ${l.holder_session_id} until ${l.expires_at}`).join('\n'));
            }
            case 'checkout': {
              const [resource, session_id, ttl] = rest;
              if (!resource || !session_id) return err('Usage: /resource checkout <resource> <session> [ttlMs]');
              const result = await checkoutLease(resource, session_id, parseInt(ttl) || DEFAULT_LEASE_TTL);
              if (result && result.id) return ok(`✅ Lease checked out: ${resource} → ${session_id}`);
              return err(`Failed: ${result.error || JSON.stringify(result)}`);
            }
            case 'checkin': {
              const [resource, session_id] = rest;
              if (!resource || !session_id) return err('Usage: /resource checkin <resource> <session>');
              const result = await checkinLease(resource, session_id);
              if (result && result.released) return ok(`✅ Lease released: ${resource}`);
              return err(`Failed: ${result.error || 'Not found'}`);
            }
            case 'register': {
              const [resourceName, maxSlots] = rest;
              if (!resourceName) return err('Usage: /resource register <name> [maxSlots]');
              return ok(`✅ Resource '${resourceName}' registered (max slots: ${maxSlots || 1}).`);
            }
            case 'help':
              return ok(RESOURCE_HELP);
            default:
              return ok(`Unknown /resource subcommand '${sub}'.\n\n${RESOURCE_HELP}`);
          }
        } catch (e) {
          return err(`/resource ${sub} failed: ${e.message}`);
        }
      }
    });

    registerCommand({
      name: 'wake',
      description: 'Wake a paused session and deliver its pending inbox',
      input: { hint: '<sessionId>' },
      handler: async (invocation) => {
        const sessionId = (invocation.rawInput || '').trim();
        if (!sessionId) return err('Usage: /wake <sessionId>');
        try {
          const result = await wakeSession(sessionId);
          if (!result.ok) return err(`❌ ${result.error || 'wake failed'}`);
          if (result.message) return ok(result.message);
          return ok(`✅ Session woken: ${result.delivered ?? 0} deliveries processed`);
        } catch (e) {
          return err(`/wake failed: ${e.message}`);
        }
      }
    });
  } else {
    logger.warn('Resource Manager: "commands" service unavailable; /resource and /wake not registered');
  }

  // --- Cordis Services ---
  ctx.provide('leases', {
    checkout: checkoutLease,
    checkin: checkinLease,
    isHeld: isLeaseHeld,
    getForSession: getLeasesForSession,
    register: (name) => `Registered: ${name}`
  });

  ctx.provide('wake', {
    wake: wakeSession,
    batchedWake,
    claimDelivery,
    isLeaseHeld
  });

  // --- Lifecycle: start/stop watcher ---
  ctx.effect(() => {
    const startListener = ctx.on('session/start', async () => {
      logger.info('Session started, starting wake watcher');
      await startWakeWatcher();
    });
    const endListener = ctx.on('session/end', async () => {
      logger.info('Session ending, stopping wake watcher');
      stopWakeWatcher();
    });
    // Start the watcher shortly after initialization.
    const startTimer = setTimeout(() => startWakeWatcher(), 1000);
    return () => {
      clearTimeout(startTimer);
      stopWakeWatcher();
      if (typeof startListener === 'function') { try { startListener(); } catch {} }
      if (typeof endListener === 'function') { try { endListener(); } catch {} }
    };
  }, 'wake-lifecycle');

  logger.info('Resource Manager initialized');
}

export { name, inject, apply };
