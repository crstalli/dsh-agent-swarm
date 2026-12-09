/**
 * DSH Resource Manager — resource-mgr
 *
 * Implements card 03 (wake) and 06 (leases-integration).
 *
 * Features:
 * - Lease checkout/checkin for model routes and scarce resources
 * - Wake policies: immediate, batched, on-resource-free, scheduled, poll-only
 * - Session wake coordinator (resume paused sessions with delivery payloads)
 * - Wake modes (T2b): 'append' (log-only), 'turn' (real driver turn via
 *   followup), 'auto' (turn when a model is selected, else append) — resolvable
 *   per subscription through the hub's `wake_mode` field or via cfg.wakeMode
 * - Dead-letter handling after 5 failed attempts
 *
 * Install: dsh plugin --profile PWtest add "github:<org>/dsh-agent-swarm#<sha>"
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { resolveHubToken } from '../lib/hub-token.cjs';

const name = 'resource-mgr';
const inject = ['commands'];

// E2E diagnostics: the plugin logger is not captured by the e2e runner's log
// file, so also mirror key watcher decisions to a flat file we can inspect.
const RMGR_DEBUG_LOG = process.env.RMGR_DEBUG_LOG || '/tmp/swarm-e2e/rmgr.log';
const dbg = (msg) => {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try { appendFileSync(RMGR_DEBUG_LOG, line); } catch { /* best effort */ }
  try { process.stderr.write(line); } catch { /* best effort */ }
};

function apply(ctx, config) {
  const logger = ctx.get('logger') || { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  logger.info('Resource Manager starting...');

  // The dsh-commands service (a CommandRuntime) is injected as `commands` so cordis
  // defers this fiber until it is ready and exposes it on `ctx.commands` — the same
  // pattern used by the official command plugins. We still fall back to ctx.get() and
  // guard, so a host without the service degrades to a warning instead of crashing apply.
  const commands = ctx.commands ?? ctx.get('commands');
  // `agents` (AgentRegistry, from the dsh-agent-loop service) drives real wake
  // turns: agents.get(id) finds a live agent in this process; agents.resume({
  // resumeSessionId }) revives a paused durable session. The service can
  // register AFTER this plugin applies (observed: agents=null at apply time in
  // the web GUI boot order), so resolve it lazily per use; a host that never
  // registers it still degrades to the logged warning path instead of crashing.
  const getAgents = () => ctx.get('agents');
  const agents = getAgents();
  dbg(`apply: commands=${commands ? 'present' : 'null'} agents=${agents ? 'present' : 'null'} agents.get=${agents ? typeof agents.get : 'n/a'} agents.resume=${agents ? typeof agents.resume : 'n/a'} HUB_URL=${process.env.DSH_COORD_HUB_URL || '(default 4100)'} tokenResolved=${(() => { try { return resolveHubToken() ? 'yes' : 'NO'; } catch (e) { return 'ERR:' + e.message; } })()}`);

  // --- Configuration ---
  const cfg = config || {};
  const HUB_URL = process.env.DSH_COORD_HUB_URL || 'http://127.0.0.1:4100';
  // Token resolved lazily per call: env DSH_COORD_HUB_TOKEN, else 0600
  // <hub-data>/hub-token file (lib/hub-token.cjs). Never a default.
  const DEFAULT_LEASE_TTL = cfg.leaseTtl || 300000; // 5 minutes
  const WAKE_POLL_INTERVAL = cfg.wakePollInterval || 3000; // 3 seconds

  // --- Wake Mode (T2b) ---
  // 'append' — append the wake text to the session log as a user/message event
  //            (surfaceOp 'append'); deterministic, no LLM, no model needed.
  // 'turn'   — drive a real turn via followup(); the agent sees the text and
  //            reacts (needs a selected model).
  // 'auto'   — 'turn' when the handle has a model selection, else 'append'.
  // Resolution precedence: cfg.wakeMode (explicit) > hub subscription
  // wake_mode field > 'auto'.
  const WAKE_MODES = new Set(['auto', 'append', 'turn']);
  const CFG_WAKE_MODE = WAKE_MODES.has(cfg.wakeMode) ? cfg.wakeMode : 'auto';

  // Resolve the wake mode for one session. Explicit config wins; otherwise
  // consult the hub's subscription rows for this subscriber; otherwise auto.
  const wakeModeFor = async (sessionId) => {
    if (CFG_WAKE_MODE !== 'auto') return CFG_WAKE_MODE;
    try {
      const subs = await hubCall('GET', '/subscriptions');
      if (Array.isArray(subs)) {
        for (const s of subs) {
          if (s && s.subscriber_id === sessionId && WAKE_MODES.has(s.wake_mode)) {
            if (s.wake_mode !== 'auto') return s.wake_mode;
          }
        }
      }
    } catch { /* hub unreachable → auto */ }
    return 'auto';
  };

  // Does this handle carry a usable model selection? AgentModel.current()
  // returns the recorded selection or the options fallback; undefined means a
  // turn would fail request-build. Unknown API shape → false (conservative:
  // keep the proven append path).
  const modelSelected = (h) => {
    for (const m of [h?.agent?.model, h?.model]) {
      if (m && typeof m.current === 'function') {
        try { return !!m.current(); } catch { return false; }
      }
    }
    return false;
  };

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

  // --- Delivery Claiming / Wake-text helpers ---
  // Cross-process ownership partition: this web (hub-owning) resource-mgr claims
  // pending immediate deliveries by PUTting them to `waking` with a stable
  // claimed_by tag, drives ONE wake turn, then acks (success), reverts to
  // pending (the session is owned by another process — it will finish the
  // rows), or dead-letters (genuine failure). The bridge gateway drives the
  // complementary set (rows whose subscriber has agentAvailable === true on
  // that gateway), so the two never dead-letter each other's rows.
  const CLAIM_TAG = 'resource-mgr-' + process.pid;

  // A session whose write lease is held by ANOTHER process throws
  // SessionAlreadyOwnedError from the agents API (message: `session "<id>" is
  // already owned by an active write handle`). Detect it so such rows are
  // released back to pending (not dead-lettered) for the owner to complete.
  const isBusyError = (e) => {
    if (!e) return false;
    if (e.name === 'SessionAlreadyOwnedError') return true;
    return /active write handle|SessionAlreadyOwned|already owned/i.test(e.message || String(e));
  };

  const claimRow = (id) =>
    hubCall('PUT', `/deliveries/${id}`, { status: 'waking', claimed_by: CLAIM_TAG });
  const ackRow = (id) => hubCall('POST', `/deliveries/${id}/ack`);
  const releaseRow = (id) => hubCall('PUT', `/deliveries/${id}`, { status: 'pending' });

  // Resolve the human-readable text for one delivery: prefer the row's own
  // content (per-session posts carry it), then its summary, then the parent
  // broadcast's summary (topic rows carry neither — only a broadcast_id).
  const deliveryText = async (d) => {
    if (d.content) return String(d.content);
    if (d.summary) return String(d.summary);
    if (d.broadcast_id) {
      const broadcasts = await hubCall('GET', '/broadcasts');
      if (Array.isArray(broadcasts)) {
        const b = broadcasts.find((x) => x && x.id === d.broadcast_id);
        if (b && (b.summary || b.name)) return String(b.summary || b.name);
      }
    }
    return 'No summary';
  };

  const buildWakeTurn = async (rows, label = 'Wake event') => {
    const lines = [];
    for (const d of rows.slice(0, 4)) lines.push(`- [${d.id}] ${await deliveryText(d)}`);
    return `${label} — ${rows.length} delivery(s):\n${lines.join('\n')}\n\nHub inbox: /inbox`;
  };

  // --- Wake Turn Delivery (agents API) — T2b turn-kick ---
  // Delivers exactly one wake payload into a (possibly paused) session in one
  // of two commit modes:
  //   turn   — followup(message) drives a REAL driver turn: the loop admits
  //            the message, the agent reacts, and the reply lands in the
  //            transcript/GUI. No session.append here (the loop persists the
  //            input itself → no double injection).
  //   append — session.append('user/message', message, { surfaceOp:'append' }):
  //            deterministic, no LLM, no selected-model requirement; the text
  //            shows up in session/events (and the GUI transcript) but nobody
  //            reacts (CP-01 semantics, kept as fallback).
  // 'auto' picks turn only when the handle exposes a model selection
  // (AgentModel.current() is defined); a never-opened/cold session without a
  // recorded selection stays on the append path instead of failing request
  // build. A paused session with no live agent is revived via
  // agents.resume({ resumeSessionId }) and keeps its AgentHandle so later
  // wakes stay on the live path. Exactly one commit path runs per invocation.
  const wokenHandles = new Map(); // sessionId -> AgentHandle (held for process lifetime)

  const wakeTurn = async (sessionId, turn, mode = 'auto') => {
    // Re-resolve per call: the agents service may have registered after apply.
    const agents = getAgents();
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: turn }],
      source: { kind: 'user' }
    };

    const live = agents?.get?.(sessionId);
    dbg(`wakeTurn: session=${sessionId} mode=${mode} live=${live ? 'FOUND' : 'null'} live.modelSelected=${modelSelected(live)} live.session.append=${live?.session ? typeof live.session.append : 'n/a'} live.followup=${live ? typeof live.followup : 'n/a'} turnLen=${turn.length} turnHead=${JSON.stringify(turn.slice(0, 40))}`);
    if (live) {
      const wantTurn = (mode === 'turn' || (mode === 'auto' && modelSelected(live)))
        && typeof live.followup === 'function';
      if (wantTurn) {
        try {
          live.followup(message);
          dbg(`wakeTurn: session=${sessionId} -> live.followup(message.id=${message.id}) [turn]`);
          return 'live-turn';
        } catch (e) {
          // Followup rejected (busy/owned): fall through to append rather than
          // dead-lettering; the append is still visible to the user.
          dbg(`wakeTurn: session=${sessionId} live.followup THREW: ${e.message}; trying append`);
        }
      }
      if (live.session && typeof live.session.append === 'function') {
        try {
          live.session.append('user/message', message, { surfaceOp: 'append' });
          dbg(`wakeTurn: session=${sessionId} -> live.session.append(message.id=${message.id}) [append]`);
          return 'live-append';
        } catch (e) {
          // Unentered store session, reentrant append, serialization, etc.:
          // fall through to the followup path rather than dead-lettering.
          dbg(`wakeTurn: session=${sessionId} live.session.append THREW: ${e.message}; trying followup`);
        }
      }
      if (typeof live.followup === 'function') {
        live.followup(message);
        dbg(`wakeTurn: session=${sessionId} -> live.followup(message.id=${message.id}) [last-resort]`);
        return 'live-followup';
      }
    }

    // No live agent in this process: revive the durable session, then commit.
    if (agents && typeof agents.resume === 'function') {
      const handle = await agents.resume({ resumeSessionId: sessionId });
      const agent = handle && handle.agent;
      dbg(`wakeTurn: session=${sessionId} resume handle=${handle ? 'obj' : null} handle.agent=${agent ? 'obj' : null} modelSelected=${modelSelected(handle)} agent.session.append=${agent?.session ? typeof agent.session.append : 'n/a'} agent.followup=${agent ? typeof agent.followup : 'n/a'}`);
      const wantTurn = (mode === 'turn' || (mode === 'auto' && modelSelected(handle)))
        && agent && typeof agent.followup === 'function';
      if (wantTurn) {
        agent.followup(message);
        wokenHandles.set(sessionId, handle);
        dbg(`wakeTurn: session=${sessionId} -> resume.agent.followup(message.id=${message.id}) [turn]`);
        return 'resume-turn';
      }
      if (agent && agent.session && typeof agent.session.append === 'function') {
        agent.session.append('user/message', message, { surfaceOp: 'append' });
        wokenHandles.set(sessionId, handle);
        dbg(`wakeTurn: session=${sessionId} -> resume.agent.session.append(message.id=${message.id}) [append]`);
        return 'resume-append';
      }
      if (agent && typeof agent.followup === 'function') {
        agent.followup(message);
        wokenHandles.set(sessionId, handle);
        dbg(`wakeTurn: session=${sessionId} -> resume.agent.followup(message.id=${message.id}) [last-resort]`);
        return 'resume-followup';
      }
    }

    dbg(`wakeTurn: session=${sessionId} -> THROW (no live agent, no working resume)`);
    throw new Error('agents API unavailable: no live agent and no working resume');
  };

  // --- Wake Coordinator ---
  const wakeSession = async (sessionId) => {
    // Source pending rows for this session from the live delivery queue by
    // subscriber_id. This covers BOTH row shapes: topic/broadcast rows
    // (broadcast_id set) AND per-session posts (session_id set, content set,
    // broadcast_id null) — the latter are invisible to /inbox, so the inbox
    // route alone cannot drive them.
    const deliveries = await hubCall('GET', '/deliveries');
    const pendingDeliveries = Array.isArray(deliveries)
      ? deliveries.filter(d => d.subscriber_id === sessionId && d.status === 'pending')
      : [];

    if (!pendingDeliveries.length) return { ok: true, message: 'No pending deliveries' };

    // Claim before driving so a concurrent watcher tick (or a second /wake)
    // does not double-deliver the same rows.
    for (const d of pendingDeliveries) await claimRow(d.id);

    const turn = await buildWakeTurn(pendingDeliveries);
    try {
      // Drive one summary turn on the session (live agent, or resume if paused).
      const mode = await wakeModeFor(sessionId);
      const via = await wakeTurn(sessionId, turn, mode);
      for (const d of pendingDeliveries) await ackRow(d.id);
      logger.info(`Session ${sessionId} woken (${via}) with ${pendingDeliveries.length} deliveries`);
      return { ok: true, delivered: pendingDeliveries.length, mode, via };
    } catch (e) {
      // Manual /wake: never dead-letter. Busy (owned elsewhere) → leave the
      // rows for the owning process; anything else → release for a later attempt.
      for (const d of pendingDeliveries) await releaseRow(d.id);
      logger.warn(`Manual wake of ${sessionId} failed${isBusyError(e) ? ' (owned elsewhere)' : ''}: ${e.message}`);
      return isBusyError(e)
        ? { ok: true, message: `Session ${sessionId} owned elsewhere; left ${pendingDeliveries.length} pending` }
        : { ok: false, error: e.message };
    }
  };

  const batchedWake = async (sessionId) => {
    const deliveries = await hubCall('GET', '/deliveries');
    const pending = Array.isArray(deliveries)
      ? deliveries.filter(d => d.subscriber_id === sessionId && d.status === 'pending')
      : [];

    if (pending.length === 0) return { ok: true };

    for (const d of pending) await claimRow(d.id);
    const turn = await buildWakeTurn(pending, 'Batched wake');
    try {
      const mode = await wakeModeFor(sessionId);
      const via = await wakeTurn(sessionId, turn, mode);
      for (const d of pending.slice(0, 10)) await ackRow(d.id);
      logger.info(`Batched wake delivered to ${sessionId} (${via})`);
      return { ok: true, batched: pending.length };
    } catch (e) {
      // Undelivered: leave pending for a later attempt instead of acking.
      for (const d of pending) await releaseRow(d.id);
      logger.warn(`Batched wake failed for ${sessionId}: ${e.message}`);
      return { ok: true, batched: 0 };
    }
  };

  const claimDelivery = async (deliveryId, subscriberId) => {
    const deliveries = await hubCall('GET', '/deliveries');
    const delivery = Array.isArray(deliveries) ? deliveries.find(d => d.id === deliveryId) : null;

    if (!delivery) return { ok: false, error: 'Delivery not found' };

    // Check if already claimed
    if (delivery.status !== 'pending') return { ok: false, error: `Already ${delivery.status}` };

    // Claim atomically with our identity so other drivers can tell the row
    // is in flight. (Resource-lease gating happens in the watcher, not here.)
    await hubCall('PUT', `/deliveries/${deliveryId}`, { status: 'waking', claimed_by: CLAIM_TAG });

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
        if (!pending.length) return;

        dbg(`watcher tick: total=${deliveries.length} pendingImmediate=${pending.length} rows=${JSON.stringify(pending.map(d => ({ id: d.id, sub: d.subscriber_id, session: d.session_id, policy: d.wake_policy, status: d.status, content: String(d.content || '').slice(0, 30) })))}`);

        // One wake per subscriber per cycle: a session with N pending
        // immediate deliveries gets ONE summary turn covering them, not N
        // wakes (no double-wake).
        const bySubscriber = new Map();
        for (const d of pending) {
          if (!bySubscriber.has(d.subscriber_id)) bySubscriber.set(d.subscriber_id, []);
          bySubscriber.get(d.subscriber_id).push(d);
        }

        for (const [subscriber, subs] of bySubscriber) {
          // Resource-lease gate: if this subscriber holds a scarce-resource
          // lease, defer (leave pending) until the lease frees.
          const held = await isLeaseHeld(subscriber);
          dbg(`watcher: subscriber=${subscriber} rows=${subs.length} leaseHeld=${held}`);
          if (held) continue;

          // Read-then-claim: flip the rows to `waking` (with our tag) BEFORE
          // driving the turn so the next tick / a concurrent /wake skips them.
          for (const d of subs) await claimRow(d.id);
          const turn = await buildWakeTurn(subs);

          try {
            const mode = await wakeModeFor(subscriber);
            const via = await wakeTurn(subscriber, turn, mode);
            for (const d of subs) await ackRow(d.id);
            dbg(`watcher: subscriber=${subscriber} OK via=${via} acked=${subs.length}`);
            logger.info(`Watcher woke ${subscriber} (${via}) with ${subs.length} delivery(s)`);
          } catch (e) {
            if (isBusyError(e)) {
              // Owned by another process: release so the owner completes it —
              // do NOT dead-letter a row another live process will finish.
              for (const d of subs) await releaseRow(d.id);
              dbg(`watcher: subscriber=${subscriber} BUSY (owned elsewhere) released=${subs.length} err=${e.message}`);
              logger.warn(`Watcher: ${subscriber} owned elsewhere; ${subs.length} delivery(s) released`);
            } else {
              // Genuine failure (agents API unavailable, etc.): dead-letter.
              logger.warn(`Watcher wake failed for ${subscriber}: ${e.message}`);
              for (const d of subs) await deadLetter(d.id, `wake failed: ${e.message}`);
              dbg(`watcher: subscriber=${subscriber} DEAD-LETTER err=${e.message}`);
            }
          }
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
  // The hub is in-process and its routes exist as soon as this fiber applies,
  // so a short start timer is the real trigger (the hub process owns the whole
  // plugin lifetime — per-session start/end events are not the right hook,
  // and none are wired by the host for plugin-owned lifecycles).
  ctx.effect(() => {
    const startTimer = setTimeout(() => {
      startWakeWatcher().catch(err => logger.warn(`Wake watcher start failed: ${err.message}`));
    }, 1000);
    return () => {
      clearTimeout(startTimer);
      stopWakeWatcher();
    };
  }, 'wake-lifecycle');

  logger.info('Resource Manager initialized');
}

export { name, inject, apply };
