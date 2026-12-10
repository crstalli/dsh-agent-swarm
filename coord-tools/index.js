// coord-tools — T4: agent-facing coordination tools (flat names) on top of
// the coord-core hub. Registers five tools via ctx.tools.register():
//
//   coord_publish     — publish a broadcast to a flat topic
//   coord_inbox       — read the caller's pending inbox OR replay a topic
//   coord_subscribe   — subscribe the caller's session to a topic
//   coord_unsubscribe — remove the caller's subscriptions to a topic
//   coord_ack         — acknowledge (remove) one inbox delivery
//
// Conventions follow resource-mgr: hub URL from DSH_COORD_HUB_URL (default
// http://127.0.0.1:4100), Bearer auth via lib/hub-token.cjs (never a
// default token), non-fatal hub-error envelopes, exec.signal propagated.
//
// Tool registration uses the plain-object dsh-tools contract:
//   { name, description, parameters (JSON Schema), output: { schema, render },
//     execute(args, exec) }
// dispatch does NOT validate args, so every tool validates its arguments
// manually. Caller identity = exec.agent.id (the agent registry guarantees
// agent.id === session.id), which is the hub subscriber_id / publisher.

import { resolveHubToken } from '../lib/hub-token.cjs';

const name = 'coord-tools';
const inject = ['tools'];

const HUB_TIMEOUT_MS = 8000;
const MAX_LAST = 500;
const DEFAULT_LAST = 50;
const WAKE_MODES = ['auto', 'append', 'turn'];

function apply(ctx, config) {
  const cfg = config || {};
  const HUB_URL = process.env.DSH_COORD_HUB_URL || cfg.hubUrl || 'http://127.0.0.1:4100';
  const logger = (ctx.get && ctx.get('logger')) || ctx.logger || { info() {}, warn() {}, error() {} };

  // --- hub transport -------------------------------------------------------
  // Never throws: returns { ok, status, data } (data = parsed JSON when
  // possible, raw text otherwise; .error set on transport failure).
  const hubCall = async (method, pathname, body, signal) => {
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + resolveHubToken()
    };
    const signals = [AbortSignal.timeout(HUB_TIMEOUT_MS)];
    if (signal) signals.push(signal);
    try {
      const res = await fetch(HUB_URL + pathname, {
        method,
        headers,
        body: body === undefined || body === null ? undefined : JSON.stringify(body),
        signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0]
      });
      const text = await res.text();
      let data = null;
      if (text) { try { data = JSON.parse(text); } catch { data = text; } }
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      return { ok: false, status: 0, data: null, error: err && err.message ? err.message : String(err) };
    }
  };

  const enc = (s) => encodeURIComponent(String(s));

  // The hub archive stores acked deliveries with status 'acknowledged';
  // the agent-facing contract (output-schema enums) uses 'acked'.
  const normStatus = (s, dflt) => (s === 'acknowledged' ? 'acked' : s || dflt);

  const failDetail = (res) => {
    if (!res) return 'hub call failed (no response)';
    if (res.error) return `hub transport error: ${res.error}`;
    const detail = res.data && typeof res.data === 'object'
      ? (res.data.error || JSON.stringify(res.data))
      : (typeof res.data === 'string' ? res.data : '');
    return `hub ${res.status}${detail ? ': ' + detail : ''}`;
  };

  // --- caller identity -----------------------------------------------------
  // exec.agent.id === the live session id (AgentRegistry.enter enforces
  // agent.id === agent.session.id), which is exactly the hub subscriber_id.
  const callerId = (exec) => {
    const sid = exec && exec.agent && exec.agent.id;
    if (!sid) {
      throw new Error('coord tool called outside an agent session (no exec.agent.id); cannot attribute publisher/subscriber');
    }
    return String(sid);
  };

  const execSignal = (exec) => (exec && exec.signal) || undefined;

  // Ensure the caller's session exists in the hub store (GET-then-POST with
  // an explicit id). Returns the hub session row, used for project
  // attribution. POST /sessions honors body.id and 409s on duplicates.
  const ensureSession = async (sid, signal) => {
    let res = await hubCall('GET', `/sessions/${enc(sid)}`, undefined, signal);
    if (res.ok && res.data && res.data.id) return res.data;
    if (res.status !== 404) throw new Error(`GET /sessions/${sid} failed (${failDetail(res)})`);
    const created = await hubCall('POST', '/sessions', { id: sid }, signal);
    if (created.ok && created.data && created.data.id) return created.data;
    if (created.status === 409) {
      // Lost a race — another caller registered the same id; re-fetch.
      res = await hubCall('GET', `/sessions/${enc(sid)}`, undefined, signal);
      if (res.ok && res.data && res.data.id) return res.data;
    }
    throw new Error(`could not register session ${sid} with the hub (${failDetail(created)})`);
  };

  const projectOf = async (sid, signal) => {
    const row = await ensureSession(sid, signal);
    return (row && row.project_id) || 'default';
  };

  const clampLast = (raw) => {
    let n = raw === undefined || raw === null ? DEFAULT_LAST : Number(raw);
    if (!Number.isFinite(n)) n = DEFAULT_LAST;
    n = Math.floor(n);
    if (n < 1) n = 1;
    if (n > MAX_LAST) n = MAX_LAST;
    return n;
  };

  const requireStr = (value, field) => {
    const s = typeof value === 'string' ? value.trim() : '';
    if (!s) throw new Error(`${field} is required (non-empty string)`);
    return s;
  };

  const optStr = (value) => (typeof value === 'string' && value.trim()) ? value.trim() : '';

  // ISO-8601 timestamp or epoch-ms → epoch-ms, or null when absent/unparseable.
  const sinceMs = (raw) => {
    if (raw === undefined || raw === null || raw === '') return null;
    const ms = /^\d+$/.test(String(raw)) ? Number(raw) : Date.parse(String(raw));
    return Number.isFinite(ms) ? ms : null;
  };

  // Count recent broadcasts on a topic within a project (replay hint for
  // late subscribers). topic '*' counts everything in the project.
  const countTopic = async (topic, project, signal) => {
    const qs = new URLSearchParams({ topic, project_id: project, last: String(MAX_LAST) });
    const res = await hubCall('GET', `/broadcasts?${qs.toString()}`, undefined, signal);
    return res.ok && Array.isArray(res.data) ? res.data.length : 0;
  };

  // Map broadcast_id → { delivery_id, status } across the caller's live and
  // archived deliveries. Used to annotate replay results and to verify
  // ack ownership.
  const deliveryStateMap = async (sid, signal) => {
    const map = new Map();
    const live = await hubCall('GET', `/sessions/${enc(sid)}/inbox`, undefined, signal);
    if (live.ok && Array.isArray(live.data)) {
      for (const d of live.data) {
        if (d && d.broadcast_id) map.set(d.broadcast_id, { delivery_id: d.id, status: normStatus(d.status, 'pending') });
      }
    }
    const acked = await hubCall('GET', `/sessions/${enc(sid)}/inbox?acked=1`, undefined, signal);
    if (acked.ok && Array.isArray(acked.data)) {
      for (const d of acked.data) {
        if (d && d.broadcast_id) map.set(d.broadcast_id, { delivery_id: d.id, status: normStatus(d.status, 'acked') });
      }
    }
    return map;
  };

  // --- tool definitions ----------------------------------------------------
  const renderJson = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }];

  const deliveryItemSchema = {
    type: 'object',
    properties: {
      delivery_id: { type: 'string', description: 'Hub delivery id (pass to coord_ack). Empty when the caller has no delivery row for this broadcast (e.g. replaying a topic it is not subscribed to).' },
      status: { type: 'string', enum: ['pending', 'acked', 'expired', 'none'], description: "Caller's delivery state: 'pending' = live inbox, 'acked'/'expired' = archived, 'none' = no delivery row." },
      broadcast_id: { type: 'string' },
      topic: { type: 'string' },
      summary: { type: 'string' },
      payload_ref: { type: 'string' },
      publisher: { type: 'string' },
      created_at: { type: 'string' }
    },
    required: ['delivery_id', 'status', 'broadcast_id', 'topic', 'summary', 'payload_ref', 'publisher', 'created_at'],
    additionalProperties: false
  };

  const publishTool = {
    name: 'coord_publish',
    description: "Publish a broadcast to a flat topic on the coordination hub. Every session subscribed to the topic (or to '*') receives one inbox delivery. A message published to a topic named session-<id> also reaches that session directly, with no subscription needed. Returns the broadcast id and the fan-out delivery count.",
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Flat topic name to publish to, e.g. "build-status" or "session-abc123".' },
        summary: { type: 'string', description: 'One-line human-readable summary. Subscribers see summaries and pointers only, never full payloads.' },
        payload_ref: { type: 'string', description: 'Optional pointer (file path, URL, or id) where the full payload lives.' },
        project_id: { type: 'string', description: "Optional project id for isolation; defaults to the caller session's project." }
      },
      required: ['topic', 'summary'],
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          broadcast_id: { type: 'string' },
          deliveries: { type: 'integer', description: 'Number of inbox delivery rows created by fan-out.' },
          project_id: { type: 'string' },
          publisher: { type: 'string' }
        },
        required: ['topic', 'broadcast_id', 'deliveries', 'project_id', 'publisher'],
        additionalProperties: false
      },
      render: renderJson
    },
    async execute(args, exec) {
      const a = args || {};
      const topic = requireStr(a.topic, 'topic');
      const summary = requireStr(a.summary, 'summary');
      const sid = callerId(exec);
      const signal = execSignal(exec);
      const project = optStr(a.project_id) || await projectOf(sid, signal);
      const body = { name: topic, summary, project_id: project, publisher: sid };
      const ref = optStr(a.payload_ref);
      if (ref) body.payload_ref = ref;
      const res = await hubCall('POST', '/broadcasts', body, signal);
      if (!res.ok || !res.data || !res.data.id) throw new Error(`coord_publish failed (${failDetail(res)})`);
      return {
        topic: res.data.name || topic,
        broadcast_id: res.data.id,
        deliveries: typeof res.data.deliveries === 'number' ? res.data.deliveries : 0,
        project_id: project,
        publisher: sid
      };
    }
  };

  const inboxTool = {
    name: 'coord_inbox',
    description: "Read coordination messages. Default mode returns the caller session's pending inbox (oldest first; summaries and pointers only; project-isolated). Pass topic to REPLAY that topic's recent broadcast history instead — chronological, capped by last — so a late subscriber can catch up. include_acked also lists archived deliveries. since filters to messages at/after an ISO-8601 timestamp or epoch-ms. Each item carries its delivery_id for coord_ack.",
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: "Optional. Replay this topic's broadcast history (\"*\" = all topics in the project) instead of reading the pending inbox." },
        last: { type: 'integer', description: `Max items to return (default ${DEFAULT_LAST}, cap ${MAX_LAST}).` },
        since: { type: 'string', description: 'Optional ISO-8601 timestamp or epoch-ms; only messages at/after this time.' },
        include_acked: { type: 'boolean', description: 'Also include archived (acked/expired) deliveries in inbox mode.' },
        project_id: { type: 'string', description: "Optional project override; defaults to the caller session's project." }
      },
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['inbox', 'replay'] },
          topic: { type: 'string', description: "Topic when mode is 'replay', empty string otherwise." },
          count: { type: 'integer' },
          items: { type: 'array', items: deliveryItemSchema }
        },
        required: ['mode', 'topic', 'count', 'items'],
        additionalProperties: false
      },
      render: renderJson
    },
    async execute(args, exec) {
      const a = args || {};
      const sid = callerId(exec);
      const signal = execSignal(exec);
      const project = optStr(a.project_id) || await projectOf(sid, signal);
      const since = sinceMs(a.since);

      if (optStr(a.topic)) {
        // Replay mode: the topic's recent broadcast history, project-isolated,
        // annotated with the caller's delivery state per broadcast.
        const topic = optStr(a.topic);
        const qs = new URLSearchParams({ topic, project_id: project, last: String(clampLast(a.last)) });
        if (since !== null) qs.set('since', String(a.since));
        const res = await hubCall('GET', `/broadcasts?${qs.toString()}`, undefined, signal);
        if (!res.ok) throw new Error(`coord_inbox replay failed (${failDetail(res)})`);
        const broadcasts = Array.isArray(res.data) ? res.data : [];
        const states = await deliveryStateMap(sid, signal);
        const items = broadcasts.map((b) => {
          const st = states.get(b.id);
          return {
            delivery_id: st ? st.delivery_id : '',
            status: st ? st.status : 'none',
            broadcast_id: b.id || '',
            topic: b.name || topic,
            summary: b.summary || '',
            payload_ref: b.payload_ref || '',
            publisher: b.publisher || '',
            created_at: b.created_at || ''
          };
        });
        return { mode: 'replay', topic, count: items.length, items };
      }

      // Inbox mode: live pending deliveries joined with broadcast rows for
      // name/summary/project, then project-isolated.
      const live = await hubCall('GET', `/sessions/${enc(sid)}/inbox`, undefined, signal);
      if (!live.ok) throw new Error(`coord_inbox failed (${failDetail(live)})`);
      const liveRows = Array.isArray(live.data) ? live.data : [];
      let rows = liveRows.map((d) => ({ d, status: normStatus(d.status, 'pending') }));
      if (a.include_acked === true) {
        const acked = await hubCall('GET', `/sessions/${enc(sid)}/inbox?acked=1`, undefined, signal);
        if (acked.ok && Array.isArray(acked.data)) {
          rows = rows.concat(acked.data.map((d) => ({ d, status: normStatus(d.status, 'acked') })));
        }
      }
      const all = await hubCall('GET', '/broadcasts', undefined, signal);
      const byId = new Map();
      if (all.ok && Array.isArray(all.data)) {
        for (const b of all.data) if (b && b.id) byId.set(b.id, b);
      }
      const items = [];
      for (const { d, status } of rows) {
        if (!d || !d.broadcast_id) continue; // direct session deliveries carry no broadcast row
        const b = byId.get(d.broadcast_id);
        if (!b) continue;
        if ((b.project_id || 'default') !== project) continue;
        if (since !== null && Date.parse(b.created_at) < since) continue;
        items.push({
          delivery_id: d.id || '',
          status,
          broadcast_id: b.id,
          topic: b.name || '',
          summary: b.summary || '',
          payload_ref: b.payload_ref || '',
          publisher: b.publisher || '',
          created_at: b.created_at || ''
        });
      }
      return { mode: 'inbox', topic: '', count: items.length, items };
    }
  };

  const subscribeTool = {
    name: 'coord_subscribe',
    description: "Subscribe the caller session to a flat topic. Future broadcasts to the topic fan out one delivery into the caller's inbox. Re-subscribing is idempotent (returns the existing subscription). past_messages reports how many recent messages already exist on the topic — use coord_inbox with that topic to replay them.",
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: "Flat topic name to subscribe to, or \"*\" for all topics in the project." },
        wake_mode: { type: 'string', enum: WAKE_MODES, description: "How the wake watcher delivers to this session: 'auto' (default), 'append' into a running turn, or 'turn' waiting for the next turn." },
        wake_policy: { type: 'string', description: "Delivery wake policy, e.g. 'immediate' (default) or 'batched'." },
        project_id: { type: 'string', description: "Optional project override for the replay count; defaults to the caller session's project." }
      },
      required: ['topic'],
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          subscription_id: { type: 'string' },
          topic: { type: 'string' },
          wake_mode: { type: 'string', enum: WAKE_MODES },
          wake_policy: { type: 'string' },
          already_subscribed: { type: 'boolean' },
          past_messages: { type: 'integer', description: 'Number of recent broadcasts on this topic within the caller project (replay hint).' }
        },
        required: ['subscription_id', 'topic', 'wake_mode', 'wake_policy', 'already_subscribed', 'past_messages'],
        additionalProperties: false
      },
      render: renderJson
    },
    async execute(args, exec) {
      const a = args || {};
      const topic = requireStr(a.topic, 'topic');
      const sid = callerId(exec);
      const signal = execSignal(exec);
      const wakeMode = optStr(a.wake_mode) || 'auto';
      if (!WAKE_MODES.includes(wakeMode)) {
        throw new Error(`wake_mode must be one of: ${WAKE_MODES.join(', ')} (got ${JSON.stringify(a.wake_mode)})`);
      }
      const project = optStr(a.project_id) || await projectOf(sid, signal);

      // The hub does not dedupe POST /subscriptions — check first so repeated
      // subscribes do not stack duplicate delivery fan-outs.
      const subs = await hubCall('GET', '/subscriptions', undefined, signal);
      if (!subs.ok) throw new Error(`coord_subscribe: listing subscriptions failed (${failDetail(subs)})`);
      const rows = Array.isArray(subs.data) ? subs.data : [];
      const findOwn = (list) => list.find((s) => s && s.subscriber_id === sid && (s.broadcast_name === topic || s.topic === topic));
      const existing = findOwn(rows);
      if (existing) {
        return {
          subscription_id: existing.id,
          topic,
          wake_mode: WAKE_MODES.includes(existing.wake_mode) ? existing.wake_mode : 'auto',
          wake_policy: existing.wake_policy || 'immediate',
          already_subscribed: true,
          past_messages: await countTopic(topic, project, signal)
        };
      }
      const body = {
        subscriber_id: sid,
        broadcast_name: topic,
        wake_policy: optStr(a.wake_policy) || 'immediate',
        wake_mode: wakeMode
      };
      const created = await hubCall('POST', '/subscriptions', body, signal);
      if (created.ok && created.data && created.data.id) {
        return {
          subscription_id: created.data.id,
          topic,
          wake_mode: WAKE_MODES.includes(created.data.wake_mode) ? created.data.wake_mode : wakeMode,
          wake_policy: created.data.wake_policy || 'immediate',
          already_subscribed: false,
          past_messages: await countTopic(topic, project, signal)
        };
      }
      if (created.status === 409) {
        // Lost a race — an identical subscription appeared; re-fetch it.
        const again = await hubCall('GET', '/subscriptions', undefined, signal);
        const row = again.ok && Array.isArray(again.data) ? findOwn(again.data) : null;
        if (row) {
          return {
            subscription_id: row.id,
            topic,
            wake_mode: WAKE_MODES.includes(row.wake_mode) ? row.wake_mode : 'auto',
            wake_policy: row.wake_policy || 'immediate',
            already_subscribed: true,
            past_messages: await countTopic(topic, project, signal)
          };
        }
      }
      throw new Error(`coord_subscribe failed (${failDetail(created)})`);
    }
  };

  const unsubscribeTool = {
    name: 'coord_unsubscribe',
    description: "Remove the caller session's subscription(s) to a flat topic. Future broadcasts to the topic no longer fan out to the caller; deliveries already in the inbox stay until acked. Errors when the caller has no subscription to the topic.",
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Flat topic name to unsubscribe from.' }
      },
      required: ['topic'],
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          removed: { type: 'integer', description: 'Number of subscription rows removed.' }
        },
        required: ['topic', 'removed'],
        additionalProperties: false
      },
      render: renderJson
    },
    async execute(args, exec) {
      const a = args || {};
      const topic = requireStr(a.topic, 'topic');
      const sid = callerId(exec);
      const signal = execSignal(exec);
      const subs = await hubCall('GET', '/subscriptions', undefined, signal);
      if (!subs.ok) throw new Error(`coord_unsubscribe: listing subscriptions failed (${failDetail(subs)})`);
      const rows = Array.isArray(subs.data) ? subs.data : [];
      const mine = rows.filter((s) => s && s.subscriber_id === sid && (s.broadcast_name === topic || s.topic === topic));
      if (!mine.length) throw new Error(`no subscription to topic ${JSON.stringify(topic)} for session ${sid}`);
      for (const s of mine) {
        const del = await hubCall('DELETE', `/subscriptions/${enc(s.id)}`, undefined, signal);
        if (!del.ok && del.status !== 404) {
          throw new Error(`coord_unsubscribe: DELETE /subscriptions/${s.id} failed (${failDetail(del)})`);
        }
      }
      return { topic, removed: mine.length };
    }
  };

  const ackTool = {
    name: 'coord_ack',
    description: "Acknowledge one inbox delivery: removes it from the caller's live inbox into the archive. Idempotent — an already-acked delivery reports already_acked. Use coord_inbox to list delivery ids first. Acking does not delete the broadcast; other subscribers keep their own copies.",
    parameters: {
      type: 'object',
      properties: {
        delivery_id: { type: 'string', description: 'The delivery id from coord_inbox items.' }
      },
      required: ['delivery_id'],
      additionalProperties: false
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          delivery_id: { type: 'string' },
          status: { type: 'string', enum: ['acked', 'already_acked'] }
        },
        required: ['delivery_id', 'status'],
        additionalProperties: false
      },
      render: renderJson
    },
    async execute(args, exec) {
      const a = args || {};
      const deliveryId = requireStr(a.delivery_id, 'delivery_id');
      const sid = callerId(exec);
      const signal = execSignal(exec);
      // Ownership: the delivery must be in the caller's inbox (live or archived).
      const live = await hubCall('GET', `/sessions/${enc(sid)}/inbox`, undefined, signal);
      const liveRows = live.ok && Array.isArray(live.data) ? live.data : [];
      if (liveRows.some((d) => d && d.id === deliveryId)) {
        const ack = await hubCall('POST', `/deliveries/${enc(deliveryId)}/ack`, {}, signal);
        if (ack.ok) return { delivery_id: deliveryId, status: 'acked' };
        if (ack.status === 404) return { delivery_id: deliveryId, status: 'already_acked' };
        throw new Error(`coord_ack failed (${failDetail(ack)})`);
      }
      const acked = await hubCall('GET', `/sessions/${enc(sid)}/inbox?acked=1`, undefined, signal);
      const ackedRows = acked.ok && Array.isArray(acked.data) ? acked.data : [];
      if (ackedRows.some((d) => d && d.id === deliveryId)) {
        return { delivery_id: deliveryId, status: 'already_acked' };
      }
      throw new Error(`delivery ${deliveryId} is not in session ${sid}'s inbox (unknown id, another session's delivery, or expired)`);
    }
  };

  // --- registration --------------------------------------------------------
  const tools = ctx.tools || (ctx.get && ctx.get('tools'));
  if (!tools || typeof tools.register !== 'function') {
    throw new Error('coord-tools: tools service not available (expected ctx.tools.register)');
  }
  const definitions = [publishTool, inboxTool, subscribeTool, unsubscribeTool, ackTool];
  const disposers = definitions.map((definition) => tools.register(definition));
  logger.info(`coord-tools: registered ${definitions.length} tools (${definitions.map((d) => d.name).join(', ')}) against ${HUB_URL}`);
  ctx.effect(() => {
    return () => {
      for (const dispose of disposers) {
        try { dispose(); } catch { /* best effort */ }
      }
    };
  }, 'coord-tools-lifecycle');
}

export { name, inject, apply };