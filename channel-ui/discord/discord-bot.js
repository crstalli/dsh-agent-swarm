/**
 * DSH Agent Swarm - Discord Bridge Bot
 * 
 * Syncs DSH sessions to Discord channels in real-time
 * 
 * Features:
 * - Auto-create Discord channels for new DSH sessions
 * - Auto-delete channels when sessions are archived
 * - Mirror messages between Discord and DSH sessions
 * - Use threads for detailed reasoning/output
 * - Real-time sync with hub server
 */

const { Client, GatewayIntentBits, Partials, ChannelType, PermissionFlagsBits } = require('discord.js');
// node-fetch v3 is ESM-only; require() returns the module namespace, so unwrap .default.
// Fall back to Node's built-in global fetch (Node 18+).
const _fetchModule = require('node-fetch');
const fetch = (typeof _fetchModule === 'function') ? _fetchModule : (_fetchModule.default || globalThis.fetch);
const path = require('path');
const fs = require('fs');
const { resolveHubToken } = require('../../lib/hub-token.cjs');

// Configuration
const CONFIG = {
  HUB_URL: process.env.DSH_COORD_HUB_URL || 'http://127.0.0.1:4100',
  // Resolved lazily at first hub call (env, else 0600 <hub-data>/hub-token file).
  // Never a default: the hub creates the file on first boot.
  get HUB_TOKEN() { return resolveHubToken(); },
  DISCORD_GUILD_ID: process.env.DISCORD_GUILD_ID,
  DISCORD_CHANNEL_CATEGORY_ID: process.env.DISCORD_CHANNEL_CATEGORY_ID,
  // 1.5s poll keeps DSH→Discord sync comfortably inside the 5s target even with
  // gateway/REST jitter (worst case ≈ poll phase + send + test sampling).
  POLL_INTERVAL: 1500, // 1.5 seconds
  BOT_PREFIX: '!',
};

// Discord client setup
const client = new Client({
  // NOTE: GuildMembers (privileged) intentionally omitted — the bridge never reads
  // member data. MessageContent (privileged) is required; enable it in the
  // Developer Portal: Applications -> dsh -> Bot -> Privileged Gateway Intents.
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
});

// State management
const sessionChannelMap = new Map(); // sessionId -> channelId
const channelSessionMap = new Map(); // channelId -> sessionId
const pendingMessages = new Map(); // messageId -> {sessionId, processed}
const postedDeliveries = new Set(); // deliveryId -> true (dedupe overlapping poll windows)
// Outbox for Discord→DSH posts that failed because the hub was unreachable
// (e.g. hub mid-restart). The poll loop drains it once the hub answers again,
// so no message is dropped during a brief hub outage. Bounded to protect RAM.
const pendingDiscordPosts = [];
const OUTBOX_MAX = 1000;
const OUTBOX_MAX_ATTEMPTS = 20;
const OUTBOX_MAX_AGE_MS = 3600000;

// ===========================================================================
// DSH HARNESS LAYER
// Mirrors every live dsh session (via the hub's /api/harness bridge to the
// dedicated dsh gateway on :3120) into its own Discord channel, grouped by
// cwd under f / ai / cztl / windows / other categories. The channel topic
// carries "DSH Session <apiId>" as the restart-recovery key, channel names
// follow live session renames, and assistant output is relayed in-channel.
// Archived sessions collapse into one index channel to stay under the guild
// channel cap. Purely additive: the hub-store sync above keeps running as-is.
// ===========================================================================
const HARNESS_TOPIC_PREFIX = 'DSH Session ';
// Matches both apiId formats the gateway returns: "session-<uuid>" and the
// bare "<uuid>" form (most sessions on disk use the bare form).
const HARNESS_API_ID_RE = /^DSH Session ((?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/i;
const HARNESS_STATE_FILE = path.join(__dirname, 'harness-state.json');
const HARNESS_CREATE_PACE_MS = 120; // Discord REST pacing for create/delete calls
const HARNESS_NAME_THROTTLE_MS = 60000; // per-channel setName throttle (renames)
const HARNESS_TOPIC_THROTTLE_MS = 5000; // per-channel setTopic throttle (metadata)
const HARNESS_INDEX_CHUNK = 1800; // archived-index message chunk size
const HARNESS_PAUSE_FILE = path.join(__dirname, '.harness-sync-paused'); // integration-test marker
const ARCHIVED_CATEGORY_NAME = 'archived';
const ARCHIVED_CHANNEL_NAME = 'archived-sessions';

const harnessChannelMap = new Map();    // apiId -> channelId
const harnessApiByChannel = new Map();  // channelId -> apiId
const harnessSessionMeta = new Map();   // apiId -> {title, cwd} last synced
const harnessTopicAt = new Map();       // channelId -> last setTopic ts
const harnessRenameAt = new Map();      // channelId -> last setName ts
const harnessCommandNames = new Map();  // commandId -> "/name" (from command_run, used to label command_done)
let harnessCursor = 0;                  // /api/harness/poll cursor (persisted)
let harnessChannelLimitHit = false;     // guild channel cap reached; stop creating
let harnessPauseExisting = null;        // Set<apiId> snapshot taken when the test-pause marker appears
let archivedIndexMessageIds = [];       // archived-index message ids we own (persisted)
let archivedIndexSig = null;            // fingerprint of the indexed archived list (persisted)
let harnessLastErrorAt = 0;             // error-log throttle

// Initialize bot
async function initialize() {
  console.log('🤖 DSH Agent Swarm Discord Bridge Starting...');
  
  // Login to Discord
  const token = process.env.DISCORD_TOKEN;
  if (!token) {
    throw new Error('DISCORD_TOKEN environment variable is required');
  }
  
  await client.login(token);
  console.log('✅ Connected to Discord');
  
  // Load existing sessions and sync channels
  await syncAllSessions();
  
  // DSH harness layer: restore persisted state, then mirror the full live
  // dsh inventory (every session, grouped by cwd category).
  loadHarnessState();
  try {
    await syncHarnessInventory();
  } catch (error) {
    console.error('❌ Initial harness sync failed (will retry on poll):', error);
  }

  // One-time: give every restored harness channel its message history (the
  // relay only forwards live events, so pre-existing sessions start empty).
  setTimeout(() => { backfillAllHarnessChannels().catch(() => {}); }, 5000);

  // Start polling for changes
  startPolling();
  
  console.log('🎯 Discord bridge ready!');
}

// Find an existing channel whose topic marks it as belonging to a session
function findChannelBySessionId(sessionId) {
  const guild = client.guilds.cache.get(CONFIG.DISCORD_GUILD_ID);
  if (!guild) return null;
  for (const channel of guild.channels.cache.values()) {
    if (channel.type === ChannelType.GuildText && channel.topic === `DSH Session: ${sessionId}`) {
      return channel;
    }
  }
  return null;
}

// Sync all sessions with Discord channels
async function syncAllSessions() {
  console.log('🔄 Syncing all sessions with Discord channels...');
  
  try {
    const sessions = await fetchSessions();
    
    for (const session of sessions) {
      // Archived sessions must not (re)gain channels; cleanup handles any leftovers
      if (session.status === 'archived') continue;
      await ensureChannelForSession(session);
    }
    
    // Clean up orphaned channels
    await cleanupOrphanedChannels(sessions);
    
    console.log(`✅ Synced ${sessions.length} sessions`);
  } catch (error) {
    console.error('❌ Error syncing sessions:', error);
  }
}

// Delete Discord channels whose session no longer exists or is archived,
// plus any stray session channels (duplicates) not mapped to a valid session.
async function cleanupOrphanedChannels(sessions) {
  const validIds = new Set(sessions.filter(s => s.status !== 'archived').map(s => s.id));
  for (const [sessionId] of sessionChannelMap) {
    if (!validIds.has(sessionId)) {
      await deleteChannelForSession(sessionId);
    }
  }

  // Sweep stray session channels (e.g. duplicates left after a restart)
  const guild = client.guilds.cache.get(CONFIG.DISCORD_GUILD_ID);
  if (!guild) return;
  const validChannelIds = new Set([...sessionChannelMap.values()]);
  for (const channel of guild.channels.cache.values()) {
    if (channel.type !== ChannelType.GuildText) continue;
    if (!channel.topic || !channel.topic.startsWith('DSH Session: ')) continue;
    if (validChannelIds.has(channel.id)) continue;
    try {
      await channel.delete();
      console.log(`🧹 Deleted stray channel #${channel.name} (${channel.topic})`);
    } catch (error) {
      console.error('❌ Error deleting stray channel:', error);
    }
  }
}

// Fetch sessions from hub
async function fetchSessions() {
  const response = await fetch(`${CONFIG.HUB_URL}/api/sessions`, {
    headers: { 'Authorization': `Bearer ${CONFIG.HUB_TOKEN}` },
    signal: AbortSignal.timeout(8000)
  });
  
  if (!response.ok) {
    throw new Error(`Hub API error: ${response.status}`);
  }
  
  return await response.json();
}

// Ensure Discord channel exists for a session
async function ensureChannelForSession(session) {
  const existingChannelId = sessionChannelMap.get(session.id);
  
  if (existingChannelId) {
    // Channel exists, verify it's still valid
    const channel = client.channels.cache.get(existingChannelId);
    if (channel) return;
  }

  // Recover a channel that already exists (e.g. after a bot restart) by its topic
  const existing = findChannelBySessionId(session.id);
  if (existing) {
    sessionChannelMap.set(session.id, existing.id);
    channelSessionMap.set(existing.id, session.id);
    console.log(`🔁 Restored channel #${existing.name} for session ${session.id}`);
    return;
  }

  // Create new channel for this session (skipped while a previous attempt is
  // backed off, so a persistently failing create can't hammer Discord every poll)
  if (isChannelCreateBackedOff(session.id)) return;
  try {
    await createChannelForSession(session);
  } catch (error) {
    recordChannelCreateFailure(session.id, error);
    console.error(`❌ Error creating channel for session ${session.id}:`, error);
  }
}

// Retry bookkeeping for channel-creation failures (keeps a persistently
// failing create from hammering Discord every poll)
const channelCreateFailures = new Map(); // sessionId -> { failures, nextAttempt }

function recordChannelCreateFailure(sessionId, error) {
  const st = channelCreateFailures.get(sessionId) || { failures: 0, nextAttempt: 0 };
  st.failures += 1;
  const backoffMs = Math.min(30000 * 2 ** st.failures, 300000); // 60s → 5min cap
  st.nextAttempt = Date.now() + backoffMs;
  channelCreateFailures.set(sessionId, st);
  console.warn(`⏸️ Channel create failed for session ${sessionId} (attempt ${st.failures}); next retry in ${Math.round(backoffMs / 1000)}s`);
}

function clearChannelCreateFailure(sessionId) {
  channelCreateFailures.delete(sessionId);
}

function isChannelCreateBackedOff(sessionId) {
  const st = channelCreateFailures.get(sessionId);
  return !!(st && st.nextAttempt > Date.now());
}

// DSH session channels live in a dedicated category family so they never
// clutter user-managed categories: "DSH Sessions", "DSH Sessions 2", ...
// When a category hits Discord's 50-channel cap (error 50035) the next
// category in the family is used (created on demand).
const DSH_CATEGORY_BASE = 'DSH Sessions';
const dshCategoryName = (n) => (n <= 1 ? DSH_CATEGORY_BASE : `${DSH_CATEGORY_BASE} ${n}`);
const isCategoryCapError = (err) =>
  err?.code === 50035 ||
  /CHANNEL_PARENT_MAX_CHANNELS|50035/.test(`${err?.code ?? ''} ${err?.message ?? ''}`);

// GUILD-wide channel cap. Empirically (tier-0 guild, 2026-11-15): error code
// 30013 with message "Maximum number of server channels reached (500)" —
// note "server", not "guild". 30061: "channels for this guild are too
// large". Deliberately narrower than isCategoryCapError: the 50035 message
// ("Maximum number of channels in category reached (50)") must NOT trip the
// guild-wide pause.
const isGuildCapError = (err) =>
  err?.code === 30013 ||
  err?.code === 30061 ||
  /Maximum number of (server|guild) channels|CHANNELS_TOO_LARGE/i.test(`${err?.code ?? ''} ${err?.message ?? ''}`);

// Ensure a DSH category with the given family index exists; returns its id.
async function ensureDshCategory(guild, n) {
  const name = dshCategoryName(n);
  const cached = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildCategory && c.name === name
  );
  if (cached) return cached.id;
  const created = await guild.channels.create({ name, type: ChannelType.GuildCategory });
  console.log(`📁 Created DSH category "${name}"`);
  return created.id;
}

// Remove DSH categories that no longer contain any channels (keeps the guild tidy
// after test runs / mass deletions). Covers both hub-path "DSH Sessions"
// categories and harness-path family categories (f, ai, cztl, windows, other,
// plus their -2/-3… fan-outs).
async function pruneEmptyDshCategories() {
  const guild = client.guilds.cache.get(CONFIG.DISCORD_GUILD_ID);
  if (!guild) return;
  const hubPattern = /^DSH Sessions( \d+)?$/;
  const harnessPattern = /^(f|ai|cztl|windows|other)(-\d+)?$/;
  for (const cat of guild.channels.cache.values()) {
    if (cat.type !== ChannelType.GuildCategory) continue;
    if (!hubPattern.test(cat.name) && !harnessPattern.test(cat.name)) continue;
    const hasChildren = guild.channels.cache.some((ch) => ch.parentId === cat.id);
    if (hasChildren) continue;
    try {
      await cat.delete();
      console.log(`🧹 Removed empty DSH category "${cat.name}"`);
    } catch (error) {
      console.error(`❌ Error removing empty DSH category "${cat.name}":`, error.message);
    }
  }
}

// Create Discord channel for a session, inside the DSH category family.
// If a category is at its 50-channel cap (error 50035), move to the next
// category in the family instead of dropping the channel top-level.
async function createChannelForSession(session) {
  const guild = client.guilds.cache.get(CONFIG.DISCORD_GUILD_ID);
  if (!guild) {
    throw new Error(`Guild ${CONFIG.DISCORD_GUILD_ID} not found`);
  }

  // Sanitize session name for channel name (channel name mirrors the hub session name)
  const channelName = sanitizeChannelName(session.name || session.id);

  const buildOptions = (parent) => ({
    name: channelName,
    type: ChannelType.GuildText,
    ...(parent ? { parent } : {}),
    topic: `DSH Session: ${session.id}`,
    permissionOverwrites: [
      {
        id: guild.id, // @everyone
        deny: [PermissionFlagsBits.ViewChannel]
      }
    ]
  });

  let channel = null;
  let lastCapError = null;
  for (let n = 1; n <= 20; n++) {
    const categoryId = await ensureDshCategory(guild, n);
    try {
      channel = await guild.channels.create(buildOptions(categoryId));
      break;
    } catch (categoryError) {
      if (!isCategoryCapError(categoryError)) throw categoryError;
      lastCapError = categoryError;
      console.warn(`⚠️ DSH category "${dshCategoryName(n)}" is at the 50-channel cap — trying "${dshCategoryName(n + 1)}"`);
    }
  }
  if (!channel) {
    throw lastCapError || new Error(`No free DSH category available for session ${session.id}`);
  }

  // Store mapping (only after a successful create)
  sessionChannelMap.set(session.id, channel.id);
  channelSessionMap.set(channel.id, session.id);
  clearChannelCreateFailure(session.id);

  console.log(`✅ Created channel #${channel.name} for session ${session.id}`);

  // Post initial system message
  try {
    await postSystemMessage(channel.id, {
      type: 'session_created',
      sessionId: session.id,
      sessionName: session.name,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error(`❌ Error posting session_created message:`, error);
  }
}

// Delete Discord channel when session is archived/removed
async function deleteChannelForSession(sessionId) {
  const channelId = sessionChannelMap.get(sessionId);
  if (!channelId) return;
  
  try {
    const channel = client.channels.cache.get(channelId);
    if (channel) {
      await channel.delete();
      console.log(`🗑️ Deleted channel for session ${sessionId}`);
    }
    
    sessionChannelMap.delete(sessionId);
    channelSessionMap.delete(channelId);
  } catch (error) {
    console.error(`❌ Error deleting channel for session ${sessionId}:`, error);
  }
}

// Handle new message from Discord -> DSH session
client.on('messageCreate', async (message) => {
  // Ignore bot messages — but NOT webhook messages: discord.js flags the
  // author of webhook posts as a bot, and those are legitimate Discord→DSH traffic.
  // (A bot's own messages never arrive on its own gateway session anyway.)
  if (message.author.bot && !message.webhookId) return;
  
  // Ignore commands
  if (message.content.startsWith(CONFIG.BOT_PREFIX)) return;
  
  // --- DSH harness channel: topic line 1 is "DSH Session <apiId>" ---
  // Relay the message to the live dsh gateway through the hub's harness bridge.
  if (message.channel.type === ChannelType.GuildText) {
    const harnessMatch = ((message.channel.topic || '').split('\n')[0] || '').trim().match(HARNESS_API_ID_RE);
    if (harnessMatch) {
      const apiId = harnessMatch[1].toLowerCase();
      if (pendingMessages.has(message.id)) return;
      pendingMessages.set(message.id, { sessionId: apiId, processed: true });
      try {
        console.log(`📥 Discord → DSH (harness): ${message.author.tag} → ${apiId}`);
        const response = await fetch(`${CONFIG.HUB_URL}/api/harness/sessions/${apiId}/prompt`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${CONFIG.HUB_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({ text: message.content, mode: 'queue' }),
          signal: AbortSignal.timeout(8000)
        });
        if (response.ok) {
          const ackBody = await response.json().catch(() => ({}));
          // 🟦 marks "user said this in Discord"; 🟩/🟥 mark agent replies/failures (legend in topic).
          message.react('🟦').catch(() => {});
          if (ackBody && ackBody.command) {
            // The line was admitted as a DSH slash command (not a model prompt).
            await message.reply(`⚙️ DSH command \`${message.content}\` accepted — the result will appear here.`);
          } else {
            await message.reply('⏳ Sent to DSH — the agent reply will appear here.');
          }
        } else {
          message.react('🟥').catch(() => {});
          const body = (await response.text().catch(() => '')).slice(0, 200);
          if (/busy|active write handle/i.test(body)) {
            await message.reply('⚠️ That session is busy right now (it is open in another client or mid-turn). Wait a moment and try again.');
          } else {
            await message.reply(`⚠️ Failed to send to DSH: ${response.status} ${body}`);
          }
        }
      } catch (error) {
        console.error('❌ Error relaying harness message:', error);
        await message.reply('⚠️ Failed to relay message to DSH (hub unreachable?).').catch(() => {});
      }
      return;
    }
  }

  // Check if this is a session channel
  const sessionId = channelSessionMap.get(message.channel.id);
  if (!sessionId) return;
  
  // Don't process the same message twice
  if (pendingMessages.has(message.id)) return;
  
  pendingMessages.set(message.id, { sessionId, processed: true });
  
  try {
    console.log(`📥 Discord → DSH: ${message.author.tag} in #${message.channel.name}`);
    
    // Extract content
    let content = message.content;
    let attachments = [];
    
    if (message.attachments.size > 0) {
      for (const attachment of message.attachments.values()) {
        attachments.push({
          url: attachment.url,
          filename: attachment.name
        });
      }
    }
    
    // Handle thread messages differently
    if (message.channel.parentId && message.channel.type === ChannelType.GuildText) {
      const parentChannelId = message.channel.parentId;
      const parentSessionId = channelSessionMap.get(parentChannelId);
      
      if (parentSessionId) {
        // This is a thread - post as reasoning/detail
        await postToSessionAsReasoning(parentSessionId, {
          user: message.author.tag,
          content,
          attachments,
          threadName: message.channel.name,
          messageId: message.id
        });
        return;
      }
    }
    
    // Post to DSH session
    await postToSession(sessionId, {
      user: message.author.tag,
      userId: message.author.id,
      content,
      attachments,
      discordMessageId: message.id,
      timestamp: message.createdTimestamp
    });
    
  } catch (error) {
    console.error('❌ Error processing Discord message:', error);
  }
});

// Handle new messages from DSH -> Discord
async function handleSessionUpdate(sessionId, delivery) {
  // The hub serves a 10s since-window on a 1.5s poll, so the same delivery is
  // fetched multiple times — post each one exactly once.
  if (delivery.id) {
    if (postedDeliveries.has(delivery.id)) return;
    postedDeliveries.add(delivery.id);
    if (postedDeliveries.size > 5000) {
      for (const key of postedDeliveries) {
        postedDeliveries.delete(key);
        if (postedDeliveries.size <= 2500) break;
      }
    }
  }

  const channelId = sessionChannelMap.get(sessionId);
  if (!channelId) return;
  
  const channel = client.channels.cache.get(channelId);
  if (!channel) return;
  
  try {
    // Format message for Discord
    const formattedMessage = formatDeliveryForDiscord(delivery);
    
    // Check if message is too long or has detailed reasoning
    if (shouldUseThread(formattedMessage)) {
      await postToDiscordThread(channel, formattedMessage, delivery);
    } else {
      await channel.send({
        content: formattedMessage.content,
        embeds: formattedMessage.embeds
      });
    }
    
  } catch (error) {
    console.error('❌ Error posting to Discord:', error);
  }
}

// Post system messages to Discord
async function postSystemMessage(channelId, data) {
  const channel = client.channels.cache.get(channelId);
  if (!channel) return;
  
  const embed = {
    color: 0x007acc,
    title: '🤖 System Message',
    description: formatSystemMessage(data),
    timestamp: new Date().toISOString()
  };
  
  await channel.send({ embeds: [embed] });
}

// Format delivery for Discord display
function formatDeliveryForDiscord(delivery) {
  const content = delivery.content || '';
  // Check if this is reasoning/thinking output
  if (delivery.type === 'reasoning' || content.toLowerCase().includes('thinking') || content.length > 2000) {
    return {
      content: `🧠 **Agent Reasoning**\n\n${content.substring(0, 500)}${content.length > 500 ? '...' : ''}`,
      embeds: [],
      useThread: true
    };
  }
  
  // Regular message
  return {
    content: `🤖 **Agent**\n\n${content}`,
    embeds: []
  };
}

// Determine if message should go to a thread
function shouldUseThread(message) {
  return message.content && (
    message.content.length > 1000 ||
    message.content.includes('reasoning') ||
    message.content.includes('thinking')
  );
}

// Post detailed message to thread
async function postToDiscordThread(parentChannel, formattedMessage, delivery) {
  const thread = await parentChannel.threads.create({
    name: `Reasoning ${new Date().toLocaleTimeString()}`,
    autoArchiveDuration: 60,
    reason: 'Detailed agent output'
  });
  
  await thread.send({
    content: formattedMessage.content,
    embeds: formattedMessage.embeds
  });
  
  console.log(`🧵 Posted to thread in #${parentChannel.name}`);
}

// Post to DSH session via API. If the hub is unreachable (or rejects the
// request), the delivery is queued in the outbox and retried by the poll loop
// instead of being dropped.
async function postToSession(sessionId, data) {
  const payload = {
    user: data.user,
    content: data.content,
    attachments: data.attachments,
    source: 'discord',
    discordMessageId: data.discordMessageId || null,
    timestamp: data.timestamp
  };
  if (data.metadata) payload.metadata = data.metadata;
  try {
    const response = await fetch(`${CONFIG.HUB_URL}/api/sessions/${sessionId}/deliveries`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${CONFIG.HUB_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000)
    });

    if (!response.ok) {
      throw new Error(`Failed to post to session: ${response.status}`);
    }
  } catch (error) {
    const dedupeKey = data.discordMessageId || (data.metadata && data.metadata.discordMessageId) || null;
    if (dedupeKey && pendingDiscordPosts.some(p => p.dedupeKey === dedupeKey)) return;
    pendingDiscordPosts.push({ sessionId, payload, dedupeKey, attempts: 0, queuedAt: Date.now() });
    if (pendingDiscordPosts.length > OUTBOX_MAX) {
      pendingDiscordPosts.splice(0, pendingDiscordPosts.length - OUTBOX_MAX);
    }
    console.warn(`⏳ Hub unreachable — queued Discord→DSH message for ${sessionId} (${pendingDiscordPosts.length} pending): ${error.message}`);
  }
}

// Retry queued Discord→DSH posts. Called from the poll loop only after a
// successful fetchSessions(), i.e. when the hub is reachable.
async function drainDiscordOutbox() {
  if (!pendingDiscordPosts.length) return;
  const remaining = [];
  for (const item of pendingDiscordPosts) {
    try {
      const response = await fetch(`${CONFIG.HUB_URL}/api/sessions/${item.sessionId}/deliveries`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${CONFIG.HUB_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(item.payload),
        signal: AbortSignal.timeout(8000)
      });
      if (response.ok) {
        console.log(`✅ Delivered queued Discord→DSH message to ${item.sessionId}`);
        continue;
      }
      // 404 = session is gone (archived/deleted) — the message can never
      // land, so stop retrying it.
      if (response.status === 404) {
        console.log(`🗑️ Dropping queued message for ${item.sessionId}: session no longer exists`);
        continue;
      }
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      item.attempts += 1;
      if (item.attempts >= OUTBOX_MAX_ATTEMPTS || Date.now() - item.queuedAt > OUTBOX_MAX_AGE_MS) {
        console.error(`💔 Dropping queued Discord→DSH message for ${item.sessionId} after ${item.attempts} attempts: ${error.message}`);
        continue;
      }
      remaining.push(item);
    }
  }
  pendingDiscordPosts.length = 0;
  pendingDiscordPosts.push(...remaining);
}

// Post reasoning to DSH as separate delivery
async function postToSessionAsReasoning(sessionId, data) {
  await postToSession(sessionId, {
    user: `${data.user} (thread: ${data.threadName})`,
    content: `Thread discussion:\n\n${data.content}`,
    attachments: data.attachments,
    metadata: {
      type: 'thread_reasoning',
      threadName: data.threadName,
      discordMessageId: data.messageId
    }
  });
}

// Poll for changes from hub
function startPolling() {
  let polling = false;
  setInterval(async () => {
    // Guard against overlapping iterations (channel creation can take longer
    // than the poll interval under rate limits); duplicates would race.
    if (polling) return;
    polling = true;
    try {
      const sessions = await fetchSessions();
      // Hub is reachable — retry any Discord→DSH posts queued during an outage.
      if (pendingDiscordPosts.length) await drainDiscordOutbox();
      const currentSessionIds = new Set(sessions.map(s => s.id));
      
      // Check for new or updated sessions. Channel setup stays serial (guild
      // create rate limits) but delivery posting runs concurrently across
      // sessions so bursts in different channels sync in parallel.
      const deliveryTasks = [];
      for (const session of sessions) {
        try {
          // Archived sessions lose their Discord channel
          if (session.status === 'archived') {
            if (sessionChannelMap.has(session.id)) {
              await postSystemMessage(sessionChannelMap.get(session.id), {
                type: 'session_archived',
                sessionId: session.id,
                sessionName: session.name
              }).catch(() => {});
              await deleteChannelForSession(session.id);
            }
            continue;
          }

          await ensureChannelForSession(session);

          // Check for new deliveries in session (posted concurrently across sessions)
          deliveryTasks.push(checkSessionForNewDeliveries(session));
        } catch (error) {
          console.error(`❌ Error processing session ${session.id}:`, error);
        }
      }
      if (deliveryTasks.length) await Promise.all(deliveryTasks);

      // DSH harness layer: drain relay events + reconcile the full inventory.
      try {
        await pollHarness();
      } catch (error) {
        harnessLogError(`harness poll: ${error.message || error}`);
      }

      // Check for deleted sessions (channel deletes run concurrently)
      const staleSessionIds = [...sessionChannelMap.keys()].filter((sessionId) => !currentSessionIds.has(sessionId));
      if (staleSessionIds.length) {
        await Promise.all(staleSessionIds.map((sessionId) => deleteChannelForSession(sessionId)));
        // Let gateway events settle, then remove DSH categories left empty
        await new Promise((r) => setTimeout(r, 1500));
        await pruneEmptyDshCategories();
      }
    } catch (error) {
      console.error('❌ Polling error:', error);
    } finally {
      polling = false;
    }
  }, CONFIG.POLL_INTERVAL);
}

// Check session for new deliveries
async function checkSessionForNewDeliveries(session) {
  try {
    const response = await fetch(`${CONFIG.HUB_URL}/api/sessions/${session.id}/deliveries?since=${Date.now() - 10000}`, {
      headers: { 'Authorization': `Bearer ${CONFIG.HUB_TOKEN}` },
      signal: AbortSignal.timeout(8000)
    });
    
    if (response.ok) {
      const deliveries = await response.json();
      for (const delivery of deliveries) {
        await handleSessionUpdate(session.id, delivery);
      }
    }
  } catch (error) {
    // Session might not have deliveries endpoint, ignore
  }
}

// Utility: Sanitize channel name
function sanitizeChannelName(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .substring(0, 90);
}

// Utility: Format system message
function formatSystemMessage(data) {
  switch (data.type) {
    case 'session_created':
      return `Session **${data.sessionName}** (${data.sessionId}) has been created and synced to Discord.`;
    case 'session_updated':
      return `Session **${data.sessionName}** has been updated.`;
    case 'session_archived':
      return `Session **${data.sessionName}** has been archived. Channel will be removed.`;
    default:
      return `System update for session ${data.sessionId}`;
  }
}

// ================== DSH harness layer: functions ===========================

function harnessLogError(message) {
  const now = Date.now();
  if (now - harnessLastErrorAt < 30000) return; // bridge retries every ~1.5s; don't spam
  harnessLastErrorAt = now;
  console.error('❌ Harness:', message);
}

function harnessSleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function loadHarnessState() {
  try {
    const s = JSON.parse(fs.readFileSync(HARNESS_STATE_FILE, 'utf8'));
    if (Number.isFinite(s.cursor)) harnessCursor = s.cursor;
    if (Array.isArray(s.archivedIndexMessageIds)) archivedIndexMessageIds = s.archivedIndexMessageIds;
    if (typeof s.archivedIndexSig === 'string') archivedIndexSig = s.archivedIndexSig;
    if (s.channelMap && typeof s.channelMap === 'object') {
      for (const [apiId, channelId] of Object.entries(s.channelMap)) {
        if (typeof channelId === 'string' && channelId) {
          harnessChannelMap.set(String(apiId).toLowerCase(), channelId);
          harnessApiByChannel.set(channelId, String(apiId).toLowerCase());
        }
      }
    }
    if (s.backfilled && typeof s.backfilled === 'object') {
      for (const apiId of Object.keys(s.backfilled)) backfilledApiIds.add(apiId);
    }
  } catch { /* first run — nothing persisted yet */ }
}

function saveHarnessState() {
  try {
    const channelMap = Object.fromEntries(harnessChannelMap.entries());
    fs.writeFileSync(HARNESS_STATE_FILE, JSON.stringify({
      cursor: harnessCursor,
      archivedIndexMessageIds,
      archivedIndexSig,
      channelMap,
      backfilled: backfilledConfirmed,
    }));
  } catch { /* non-fatal */ }
}

// Split long text into ≤size chunks, preferring newline boundaries.
function chunkText(text, size) {
  const out = [];
  let rest = String(text || '');
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size / 2) cut = size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) out.push(rest);
  return out.length ? out : [''];
}

async function fetchHarnessSessions() {
  try {
    const response = await fetch(`${CONFIG.HUB_URL}/api/harness/sessions`, {
      headers: { 'Authorization': `Bearer ${CONFIG.HUB_TOKEN}` },
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) return null;
    const data = await response.json();
    return Array.isArray(data.sessions) ? data.sessions : null;
  } catch {
    return null; // hub or bridge not ready — retry on next tick
  }
}

// Guild category per session cwd (most specific prefix wins).
function harnessCategoryForCwd(cwd) {
  const c = (cwd || '').toLowerCase();
  if (c.startsWith('/mnt/f/ai')) return 'ai';
  if (c.startsWith('/mnt/f')) return 'f';
  if (c.startsWith('/home/cztl')) return 'cztl';
  if (c.startsWith('/mnt/c')) return 'windows';
  return 'other';
}

// Discord allows at most 50 channels per category (error 50035). The
// harness category families fan out to stay under it: "f", "f-2", "f-3", ...
// "ai", "ai-2", ... Existing family categories are reused first (name order)
// while they have room, so a fresh bot run refills the old categories before
// creating new ones. `archived` shares this logic (archived, archived-2, ...).
const HARNESS_CATEGORY_CAP = 50;
function harnessCategoryFamily(guild, base) {
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const baseRe = new RegExp(`^${esc}(-\\d+)?$`, 'i');
  const num = (c) => { const m = c.name.match(/-(\d+)$/i); return m ? Number(m[1]) : 1; };
  return [...guild.channels.cache.values()]
    .filter((c) => c.type === ChannelType.GuildCategory && baseRe.test(c.name))
    .sort((a, b) => num(a) - num(b) || a.name.localeCompare(b.name));
}
async function ensureHarnessCategory(guild, base) {
  const fam = harnessCategoryFamily(guild, base);
  for (const cat of fam) {
    const children = [...guild.channels.cache.values()].filter((c) => c.parentId === cat.id);
    if (children.length < HARNESS_CATEGORY_CAP) return cat;
  }
  // Every family category is full — create the next one (base, base-2, ...).
  const inUse = new Set(fam.map((c) => c.name.toLowerCase()));
  let name = base;
  if (inUse.has(name.toLowerCase())) {
    let n = 2;
    while (inUse.has(`${base}-${n}`.toLowerCase())) n += 1;
    name = `${base}-${n}`;
  }
  try {
    const created = await guild.channels.create({ name, type: ChannelType.GuildCategory });
    console.log(`📁 Harness: created category "${name}" (family "${base}" is full)`);
    return created;
  } catch (error) {
    harnessLogError(`category create failed (${name}): ${error.message || error}`);
    return null;
  }
}

// Topic: line 1 is the machine-readable recovery key, line 2 is human context.
function harnessTopic(s) {
  return `${HARNESS_TOPIC_PREFIX}${s.apiId}\ncwd: ${s.cwd || 'unknown'}\n🟦 your messages → DSH · 🟩 DSH agent replies · 🟥 failed`;
}

// Unique channel name inside the target category (collision-safe).
// Pass the session's own channel id to exclude it from the "taken" set,
// otherwise a stable name would collide with itself on the next sync.
function harnessChannelName(s, guild, categoryId, excludeChannelId) {
  const taken = new Set();
  for (const c of guild.channels.cache.values()) {
    if (c.id === excludeChannelId) continue;
    if (c.type === ChannelType.GuildText && c.parentId === categoryId) taken.add(c.name.toLowerCase());
  }
  const base = (sanitizeChannelName(s.title || s.apiId).replace(/-+$/, '').slice(0, 88) || 'session');
  let name = base;
  if (taken.has(name)) name = `${base.slice(0, 80)}-${s.id.slice(0, 8)}`;
  if (taken.has(name)) {
    let n = 2;
    const suffix = `${s.id.slice(0, 8)}-${''}`;
    while (n < 1000 && taken.has(`${base.slice(0, 70)}-${suffix}${n}`)) n += 1;
    name = `${base.slice(0, 70)}-${suffix}${n}`;
  }
  return name;
}

function harnessTopicOf(channel) {
  return ((channel.topic || '').split('\n')[0] || '').trim();
}

// Bot restart recovery: rebuild apiId→channel map from channel topics.
function restoreHarnessMap(guild) {
  let found = 0;
  for (const channel of guild.channels.cache.values()) {
    if (channel.type !== ChannelType.GuildText) continue;
    const m = harnessTopicOf(channel).match(HARNESS_API_ID_RE);
    if (!m) continue;
    const apiId = m[1].toLowerCase();
    if (harnessChannelMap.has(apiId)) continue;
    harnessChannelMap.set(apiId, channel.id);
    harnessApiByChannel.set(channel.id, apiId);
    found += 1;
  }
  if (found) console.log(`♻️ Harness: restored ${found} channel mapping(s) from channel topics`);
}

// Keep a session's channel (topic + display name) in sync with the inventory.
// Cheap when idle: the topic diff is a string compare and the (expensive)
// collision-aware name is only recomputed when the session title changed.
async function syncHarnessChannelMeta(s, channel) {
  try {
    const guild = client.guilds.cache.get(CONFIG.DISCORD_GUILD_ID);
    if (!guild) return;
    const now = Date.now();

    const wantTopic = harnessTopic(s);
    if (channel.topic !== wantTopic && now - (harnessTopicAt.get(channel.id) || 0) > HARNESS_TOPIC_THROTTLE_MS) {
      await channel.setTopic(wantTopic, 'DSH harness metadata');
      harnessTopicAt.set(channel.id, Date.now());
    }

    const prev = harnessSessionMeta.get(s.apiId);
    const titleChanged = !prev || prev.title !== (s.title || null);
    if (!titleChanged) {
      harnessSessionMeta.set(s.apiId, { title: s.title || null, cwd: s.cwd || null });
      return;
    }

    const wantName = harnessChannelName(s, guild, channel.parentId, channel.id);
    if (channel.name === wantName) {
      harnessSessionMeta.set(s.apiId, { title: s.title || null, cwd: s.cwd || null });
      return;
    }
    // Rename is rate-limited per channel. While the throttle is in effect,
    // HOLD the meta (do not consume the title-change signal) so the rename
    // is retried once the throttle elapses instead of being dropped.
    if (now - (harnessRenameAt.get(channel.id) || 0) <= HARNESS_NAME_THROTTLE_MS) return;

    const oldName = channel.name;
    try {
      await channel.setName(wantName, 'DSH session rename');
      console.log(`🏷️ Harness: renamed #${oldName} → #${wantName} (${s.apiId})`);
      harnessRenameAt.set(channel.id, Date.now());
      harnessSessionMeta.set(s.apiId, { title: s.title || null, cwd: s.cwd || null });
    } catch (error) {
      // Back off for a throttle window on failure, but keep the held meta so
      // the rename is retried afterwards (meta consumed only on success).
      harnessRenameAt.set(channel.id, Date.now());
      harnessLogError(`setName failed for ${s.apiId}: ${error.message || error}`);
    }
  } catch (error) {
    harnessLogError(`meta sync failed for ${s.apiId}: ${error.message || error}`);
  }
}

// Ensure a channel exists for the session; return {channel, created}.
async function ensureHarnessChannel(s) {
  const guild = client.guilds.cache.get(CONFIG.DISCORD_GUILD_ID);
  if (!guild) return { channel: null, created: false };

  let channel = null;
  const mapped = harnessChannelMap.get(s.apiId);
  if (mapped) {
    channel = guild.channels.cache.get(mapped);
    if (!channel) {
      channel = findHarnessChannelByTopic(s.apiId, guild);
      if (channel) harnessChannelMap.set(s.apiId, channel.id);
      else { harnessChannelMap.delete(s.apiId); harnessApiByChannel.delete(mapped); }
    }
  }
  if (!channel) channel = findHarnessChannelByTopic(s.apiId, guild);
  if (channel) {
    await syncHarnessChannelMeta(s, channel);
    return { channel, created: false };
  }

  if (harnessChannelLimitHit) return { channel: null, created: false };

  // Fan out across the category family until one has room (50 per category);
  // retry up to 6 times total to ride out transient Discord errors.
  const base = harnessCategoryForCwd(s.cwd);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const category = await ensureHarnessCategory(guild, base);
    if (!category) return { channel: null, created: false };
    try {
      channel = await guild.channels.create({
        name: harnessChannelName(s, guild, category.id),
        type: ChannelType.GuildText,
        parent: category.id,
        topic: harnessTopic(s),
        permissionOverwrites: [
          { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] }
        ]
      });
      break;
    } catch (error) {
      if (isGuildCapError(error)) {
        harnessChannelLimitHit = true;
        console.warn(`⚠️ Harness: GUILD channel cap hit (code ${error.code ?? '?'}): guild has ${guild.channels.cache.size} channels — ${error.message}; pausing harness channel creation`);
        return { channel: null, created: false };
      }
      if (isCategoryCapError(error)) {
        // Stale cache or a race — refetch so the family scan sees reality,
        // then try the next family category.
        console.warn(`⚠️ Harness: category "${category.name}" full (50) — trying next in family "${base}"`);
        try { await guild.channels.fetch(); } catch { /* keep going with stale cache */ }
        continue;
      }
      throw error;
    }
  }
  if (!channel) return { channel: null, created: false };
  harnessChannelMap.set(s.apiId, channel.id);
  harnessApiByChannel.set(channel.id, s.apiId);
  console.log(`✅ Harness: created #${channel.name} for ${s.apiId} (${s.title || 'untitled'})`);

  // Safety net: if a duplicate with the same recovery key appeared (transient
  // cache miss during a restart), remove it so one apiId = one channel.
  for (const c of guild.channels.cache.values()) {
    if (c.id !== channel.id && c.type === ChannelType.GuildText &&
        harnessTopicOf(c) === HARNESS_TOPIC_PREFIX + s.apiId) {
      try {
        await c.delete('duplicate harness channel');
        console.log(`🧹 Harness: removed duplicate #${c.name} (${s.apiId})`);
      } catch { /* best effort */ }
    }
  }
  return { channel, created: true };
}

function findHarnessChannelByTopic(apiId, guild) {
  const want = HARNESS_TOPIC_PREFIX + apiId;
  for (const channel of guild.channels.cache.values()) {
    if (channel.type !== ChannelType.GuildText) continue;
    if (harnessTopicOf(channel) === want) return channel;
  }
  return null;
}

// One archived index channel listing every archived session (the guild
// channel cap can't hold 494+ channels).
async function updateArchivedIndex(archived) {
  const guild = client.guilds.cache.get(CONFIG.DISCORD_GUILD_ID);
  if (!guild) return;
  const sig = archived
    .map((s) => `${s.apiId}:${s.title || ''}:${s.updatedAt ? new Date(s.updatedAt).toISOString().slice(0, 10) : ''}`)
    .join('|');
  if (sig === archivedIndexSig) return;

  let channel = guild.channels.cache.find(
    (c) => c.type === ChannelType.GuildText && c.name === ARCHIVED_CHANNEL_NAME
  );
  if (!channel) {
    try {
      const category = await ensureHarnessCategory(guild, ARCHIVED_CATEGORY_NAME);
      if (!category) return;
      channel = await guild.channels.create({
        name: ARCHIVED_CHANNEL_NAME,
        type: ChannelType.GuildText,
        parent: category.id,
        topic: 'Index of archived DSH sessions (kept out of the guild channel cap)',
        permissionOverwrites: [
          { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] }
        ]
      });
      console.log(`📦 Harness: created #${channel.name} (archived index)`);
    } catch (error) {
      harnessLogError(`archived index create failed: ${error.message || error}`);
      return;
    }
  }

  // Remove stale index messages, then post the fresh index.
  for (const id of archivedIndexMessageIds) {
    try { await channel.messages.fetch(id).then((m) => m.delete()).catch(() => {}); } catch { /* gone */ }
  }
  archivedIndexMessageIds = [];
  try {
    const sorted = [...archived].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const lines = [`📦 **Archived DSH sessions** (${sorted.length})`];
    for (const s of sorted) {
      const when = s.updatedAt ? new Date(s.updatedAt).toISOString().slice(0, 10) : '?';
      lines.push(`• ${s.title || '(untitled)'} — \`${s.id.slice(0, 13)}…\` (${s.cwd || '?'}, ${when})`);
    }
    for (const chunk of chunkText(lines.join('\n'), HARNESS_INDEX_CHUNK)) {
      const sent = await channel.send(chunk);
      archivedIndexMessageIds.push(sent.id);
    }
    archivedIndexSig = sig;
    saveHarnessState();
  } catch (error) {
    harnessLogError(`archived index update failed: ${error.message || error}`);
  }
}

// --- History backfill ---------------------------------------------------------
// The relay only forwards events that happen while the bot is watching, so
// channels of pre-existing sessions start empty. Backfill posts the last few
// visible messages of each session's history (🟦 user / 🟩 agent, same coding
// as the live relay) into any mapped harness channel that still has no
// messages. Runs once per apiId per process; a channel that already contains
// messages is skipped, so a restart never doubles history.
const HARNESS_BACKFILL_LIMIT = 12;      // last N visible messages per session
const HARNESS_BACKFILL_DELAY_MS = 1100; // per-message pacing (per-channel limit ~5/5s)
const backfilledApiIds = new Set(); // in-process dedupe (claimed or confirmed)
const backfilledConfirmed = {}; // apiId -> ts, persisted in harness-state.json
let backfillAllRunning = false;
const BACKFILL_SEPARATOR_RE = /^📜 \*\*Session history\*\*/;
const BACKFILL_MSG_RE = /^(📜 \*\*Session history\*\*|👤 \*\*You\*\*|🤖 \*\*Agent\*\*)/;

async function sendHarnessBackfillMessage(channel, content, reaction) {
  const send = async () => {
    const sent = await channel.send(content);
    if (reaction) sent.react(reaction).catch(() => {});
    return sent;
  };
  try {
    return await send();
  } catch (error) {
    const rateLimited = error && (error.code === 429 || /rate limit/i.test(String(error.message || error)));
    if (!rateLimited) throw error;
    const waitMs = (error.data && error.data.retry_after) ? error.data.retry_after * 1000 : 2000;
    await new Promise((r) => setTimeout(r, waitMs + 500));
    return send();
  }
}

async function backfillHarnessChannel(apiId, channel) {
  if (backfilledApiIds.has(apiId) || !channel) return;
  backfilledApiIds.add(apiId); // claim synchronously so concurrent calls dedupe
  try {
    // A channel the live relay already wrote into is skipped; a leftover
    // (partial) backfill block is cleared and redone.
    try {
      const existing = await channel.messages.fetch({ limit: 50 });
      // The API returns messages newest-first; sort ascending so oldest comes first.
      const asc = existing
        .values()
        .toArray()
        .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      const oldest = asc[0] || null;
      if (oldest) {
        if (!BACKFILL_SEPARATOR_RE.test(oldest.content || '')) return; // live content exists
        // Delete the contiguous leftover backfill block starting at the oldest,
        // stopping at the first message that looks live (or beyond the fetch window).
        for (let i = 0; i < asc.length; i++) {
          if (i > 0 && !BACKFILL_MSG_RE.test(asc[i].content || '')) break;
          asc[i].delete().catch(() => {});
        }
      }
    } catch { /* unfetchable — proceed; worst case we post into a live channel */ }

    const response = await fetch(`${CONFIG.HUB_URL}/api/harness/sessions/${apiId}/messages?limit=${HARNESS_BACKFILL_LIMIT}`, {
      headers: { 'Authorization': `Bearer ${CONFIG.HUB_TOKEN}` },
    });
    if (!response.ok) return;
    const data = await response.json();
    const messages = (data && data.messages) || [];
    if (!messages.length) {
      backfilledConfirmed[apiId] = Date.now(); // no visible history — live relay covers the rest
      saveHarnessState();
      return;
    }

    console.log(`📜 Harness: backfilling #${channel.name} with ${messages.length} historical message(s) (${apiId})`);
    await sendHarnessBackfillMessage(channel, `📜 **Session history** — last ${messages.length} message(s):`);
    await new Promise((r) => setTimeout(r, HARNESS_BACKFILL_DELAY_MS));
    for (const m of messages) {
      const label = m.role === 'user' ? '👤 **You**' : '🤖 **Agent**';
      const reaction = m.role === 'user' ? '🟦' : '🟩';
      // Long messages must be sent as SEPARATE messages (Discord hard-caps at
      // 2000 chars); only the first carries the label + the color reaction.
      for (const [i, part] of chunkText(m.text || '', 1900).entries()) {
        const content = i === 0 ? `${label}\n\n${part}` : part;
        await sendHarnessBackfillMessage(channel, content, i === 0 ? reaction : null);
        await new Promise((r) => setTimeout(r, HARNESS_BACKFILL_DELAY_MS));
      }
    }
    backfilledConfirmed[apiId] = Date.now();
    saveHarnessState();
  } catch (error) {
    backfilledApiIds.delete(apiId); // not confirmed — allow a later pass to retry
    harnessLogError(`history backfill failed for ${apiId}: ${error.message || error}`);
  }
}

async function backfillAllHarnessChannels() {
  if (backfillAllRunning) return;
  backfillAllRunning = true;
  try {
    const guild = client.guilds.cache.get(CONFIG.DISCORD_GUILD_ID);
    if (!guild) return;
    const pairs = [...harnessChannelMap.entries()]
      .filter(([apiId]) => !backfilledApiIds.has(apiId))
      .map(([apiId, channelId]) => ({ apiId, channel: guild.channels.cache.get(channelId) }))
      .filter((p) => p.channel && p.channel.type === ChannelType.GuildText);
    console.log(`📜 Harness: backfill pass over ${pairs.length} channel(s)`);
    for (const { apiId, channel } of pairs) {
      await backfillHarnessChannel(apiId, channel);
      await harnessSleep(250);
    }
    console.log('📜 Harness: backfill pass complete');
  } finally {
    backfillAllRunning = false;
  }
}

// Reconcile the full harness channel surface with the live dsh inventory.
// Cheap when idle (map hits only); called every poll tick (~1.5s).
async function syncHarnessInventory() {
  const sessions = await fetchHarnessSessions();
  if (!sessions) return; // hub/bridge not ready yet — retry next tick
  const guild = client.guilds.cache.get(CONFIG.DISCORD_GUILD_ID);
  if (!guild) return;

  if (harnessChannelLimitHit && guild.channels.cache.size <= 460) {
    // Channel count back under the (assumed 500) guild cap — resume creating.
    harnessChannelLimitHit = false;
    console.log('♻️ Harness: channel count back under guild cap — resuming creation');
  }

  if (harnessChannelMap.size === 0) restoreHarnessMap(guild);

  const active = sessions.filter((s) => !s.archived);
  const archived = sessions.filter((s) => s.archived);

  // Test-suite pause: while the marker file exists, create channels ONLY for
  // sessions that did not exist when the pause started. The integration suite
  // wipes the guild's channels first, so pre-existing sessions must not be
  // (re)created while tests run; brand-new test sessions still get channels.
  // Archived/orphan/index work is skipped too — the suite owns the guild.
  let paused = false;
  try {
    const st = fs.statSync(HARNESS_PAUSE_FILE);
    paused = Date.now() - st.mtimeMs < 30 * 60 * 1000; // stale marker (>30m) = crashed suite, ignore
    if (!paused) fs.unlinkSync(HARNESS_PAUSE_FILE);
  } catch { /* no marker */ }
  if (paused && !harnessPauseExisting) {
    harnessPauseExisting = new Set(sessions.map((s) => s.apiId));
    console.log(`⏸️ Harness: sync paused (test mode) — ${harnessPauseExisting.size} pre-existing sessions will not be (re)created`);
  }
  if (!paused) harnessPauseExisting = null;
  if (paused) {
    const fresh = active.filter((s) => !harnessPauseExisting.has(s.apiId));
    let createdFresh = 0;
    for (const s of fresh) {
      try {
        const { created: wasCreated } = await ensureHarnessChannel(s);
        if (wasCreated) { createdFresh += 1; await harnessSleep(HARNESS_CREATE_PACE_MS); }
      } catch (error) {
        harnessLogError(`ensure channel failed for ${s.apiId}: ${error.message || error}`);
      }
    }
    if (createdFresh) console.log(`📡 Harness (paused): created ${createdFresh} new-session channel(s)`);
    return;
  }

  let created = 0;
  for (const s of active) {
    try {
      const { channel: newChannel, created: wasCreated } = await ensureHarnessChannel(s);
      if (wasCreated) {
        created += 1;
        if (created % 25 === 0) console.log(`📡 Harness: ${created} channel(s) created so far…`);
        // New channel for an existing session: fill it with recent history
        // (fire-and-forget; deduped by backfilledApiIds, paced internally).
        backfillHarnessChannel(s.apiId, newChannel).catch(() => {});
        await harnessSleep(HARNESS_CREATE_PACE_MS);
      }
    } catch (error) {
      harnessLogError(`ensure channel failed for ${s.apiId}: ${error.message || error}`);
    }
  }
  if (created) console.log(`📡 Harness: created ${created} channel(s) for active sessions`);

  // Archived sessions: drop their channels; they live in the index channel.
  for (const s of archived) {
    const channelId = harnessChannelMap.get(s.apiId);
    if (!channelId) continue;
    const channel = guild.channels.cache.get(channelId);
    try {
      if (channel) await channel.delete('DSH session archived');
    } catch (error) {
      harnessLogError(`delete archived channel failed for ${s.apiId}: ${error.message || error}`);
    }
    harnessChannelMap.delete(s.apiId);
    harnessApiByChannel.delete(channelId);
    await harnessSleep(HARNESS_CREATE_PACE_MS);
  }

  // Orphans: mapped channels whose session no longer exists in the gateway.
  const knownIds = new Set(sessions.map((s) => s.apiId));
  for (const apiId of [...harnessChannelMap.keys()]) {
    if (knownIds.has(apiId)) continue;
    const channelId = harnessChannelMap.get(apiId);
    const channel = guild.channels.cache.get(channelId);
    try { if (channel) await channel.delete('DSH session removed'); } catch { /* best effort */ }
    harnessChannelMap.delete(apiId);
    harnessApiByChannel.delete(channelId);
  }
  for (const apiId of [...harnessSessionMeta.keys()]) {
    if (!knownIds.has(apiId)) harnessSessionMeta.delete(apiId);
  }

  // Standing orphan sweep: scan EVERY harness-topic channel in the guild, not
  // just the ones the map knows. This heals state loss (fresh harness-state
  // file, bot restart, test-suite overwrite): channels of live sessions are
  // adopted back into the map, and channels whose sessions are gone are
  // deleted — so a cold-start bot converges to the live set instead of
  // inheriting hundreds of stale channels from a previous run.
  const liveIds = new Set(active.map((s) => s.apiId));
  let swept = 0;
  for (const channel of guild.channels.cache.values()) {
    if (channel.type !== ChannelType.GuildText) continue;
    const m = harnessTopicOf(channel).match(HARNESS_API_ID_RE);
    if (!m) continue;
    const apiId = m[1].toLowerCase();
    const mappedTo = harnessChannelMap.get(apiId);
    if (liveIds.has(apiId)) {
      if (!mappedTo) {
        harnessChannelMap.set(apiId, channel.id);
        harnessApiByChannel.set(channel.id, apiId);
        swept += 1;
      } else if (mappedTo !== channel.id) {
        // Two channels claim a live session: keep the mapped one unless it no
        // longer exists, in which case adopt this one.
        if (guild.channels.cache.has(mappedTo)) {
          try { await channel.delete('DSH duplicate channel'); } catch { /* best effort */ }
          swept += 1;
          await harnessSleep(HARNESS_CREATE_PACE_MS);
        } else {
          harnessChannelMap.set(apiId, channel.id);
          harnessApiByChannel.set(channel.id, apiId);
          swept += 1;
        }
      }
      continue;
    }
    // Session archived or gone: this channel is stale whether or not mapped.
    if (mappedTo === channel.id) harnessChannelMap.delete(apiId);
    try { await channel.delete('DSH session removed'); } catch { /* best effort */ }
    harnessApiByChannel.delete(channel.id);
    swept += 1;
    await harnessSleep(HARNESS_CREATE_PACE_MS);
  }
  if (swept) {
    console.log(`🧹 Harness: orphan sweep adopted/cleaned ${swept} channel(s)`);
    saveHarnessState();
    await pruneEmptyDshCategories();
  }

  await updateArchivedIndex(archived);
}

async function fetchHarnessPoll(since) {
  try {
    const response = await fetch(`${CONFIG.HUB_URL}/api/harness/poll?since=${since}`, {
      headers: { 'Authorization': `Bearer ${CONFIG.HUB_TOKEN}` },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

// Per-tick harness work: drain relay events, then reconcile the inventory.
async function pollHarness() {
  let data = await fetchHarnessPoll(harnessCursor);
  if (data) {
    if (data.resync) {
      console.warn('⚠️ Harness: bridge cursor reset — re-reading retained events from 0');
      data = await fetchHarnessPoll(0);
    }
    if (data && Array.isArray(data.events) && data.events.length) {
      for (const event of data.events) {
        try {
          await processHarnessEvent(event);
        } catch (error) {
          harnessLogError(`event ${event.kind || '?'} ${event.apiId || '?'}: ${error.message || error}`);
        }
      }
      harnessCursor = data.cursor;
      saveHarnessState();
    }
  }
  await syncHarnessInventory();
}

async function processHarnessEvent(event) {
  const apiId = event.apiId;
  const channelId = harnessChannelMap.get(apiId);
  const channel = channelId ? client.channels.cache.get(channelId) : null;
  if (!channel) return; // channel not up yet (or session gone) — skip

  if (event.kind === 'assistant' && event.text) {
    const chunks = chunkText(event.text, 1900);
    for (let i = 0; i < chunks.length; i += 1) {
      const body = i === 0 ? `🤖 **Agent**\n\n${chunks[i]}` : chunks[i];
      const sent = await channel.send(body);
      sent.react('🟩').catch(() => {}); // 🟩 = DSH agent reply (legend in topic)
    }
  } else if (event.kind === 'error' && event.text) {
    const sent = await channel.send(`⚠️ **Turn failed**\n${String(event.text).slice(0, 1800)}`);
    sent.react('🟥').catch(() => {}); // 🟥 = failed turn
  } else if (event.kind === 'turn_end') {
    // turn finished; nothing to clean up (replies post straight to the channel)
  } else if (event.kind === 'command_run') {
    // Remember the name for the done event; the ack already told the user.
    if (event.commandId) harnessCommandNames.set(event.commandId, event.text || '/?');
  } else if (event.kind === 'command_done') {
    const name = (event.commandId && harnessCommandNames.get(event.commandId)) || 'command';
    if (event.commandId) harnessCommandNames.delete(event.commandId);
    const text = String(event.text || '').slice(0, 1800);
    if (event.outcome === 'error') {
      const sent = await channel.send(`❌ **${name}** failed\n${text}`);
      sent.react('🟥').catch(() => {}); // 🟥 = failed
    } else {
      const sent = await channel.send(`✅ **${name}**\n${text}`);
      sent.react('🟩').catch(() => {});
    }
  }
  // 'title' events: the rename is applied via inventory meta sync (throttled).
}

// Bot ready event
client.once('ready', () => {
  console.log(`🤖 Logged in as ${client.user.tag}`);
  console.log(`📊 Monitoring guild: ${CONFIG.DISCORD_GUILD_ID}`);
});

// Error handling
process.on('unhandledRejection', (error) => {
  console.error('❌ Unhandled rejection:', error);
});

// Start the bot
initialize().catch(console.error);

module.exports = { client, initialize };
