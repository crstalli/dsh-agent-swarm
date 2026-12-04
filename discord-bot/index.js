/**
 * DSH Discord Bot supervisor — discord-bot
 *
 * A Cordis function-style plugin (same contract as coord-core / mode-system /
 * resource-mgr: `name`, `inject`, `apply`) that keeps the standalone Discord
 * bridge (channel-ui/discord/discord-bot.js) running under the DSH process
 * tree — the same auto-start + self-heal pattern the chrome-eye bridge uses.
 *
 * Lifecycle (via ctx.effect):
 *   - On load:   spawn `node channel-ui/discord/discord-bot.js` as a child of
 *                the dsh web process (non-detached, so it dies with the fiber).
 *   - On child exit (crash, hub outage, etc.): respawn after RESTART_DELAY_MS.
 *   - On dispose (profile shutdown / reload): SIGTERM, escalate to SIGKILL.
 *
 * Environment contract (env-var-first, no env file unless needed):
 *   Every variable the bot reads is resolved from the running process
 *   environment FIRST. Only when a variable is absent from `process.env` do we
 *   fall back to channel-ui/discord/.env (so a `.env` can fill gaps, but real
 *   process env always wins). Sources are logged so the origin is visible.
 *
 * The bot itself does not read `.env` — it reads process.env only and throws
 * if DISCORD_TOKEN is missing. This plugin is therefore the single place the
 * env file may be consulted, and only as a fallback.
 *
 * Config (optional, supplied by the cordis.patch.yml row's `config:` block):
 *   - botPath : override the bridge script path
 *   - nodeBin : override the node binary (default: the running node)
 *   - logFile : override the bridge stdout/stderr log (default: bot.log)
 *   - hubUrl  / hubToken : override DSH_COORD_HUB_URL / DSH_COORD_HUB_TOKEN
 *   - guildId / categoryId : override DISCORD_GUILD_ID / DISCORD_CHANNEL_CATEGORY_ID
 *   - noRestart : log fatal errors once instead of respawning (bot file missing)
 *
 * Hub token hardening:
 *   If no explicit DSH_COORD_HUB_TOKEN comes from process env, `.env`, or
 *   config, the supervisor resolves it via the shared lib/hub-token.cjs
 *   (env DSH_COORD_HUB_TOKEN, else the 0600 hub-token file in the hub data
 *   dir) and injects it into the child, so the bot never falls back to a
 *   default token. If no token can be resolved at all, spawning is deferred
 *   (retried on the restart cycle) and an error is logged once.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { requireHubToken } from '../lib/hub-token.cjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bundleRoot = path.join(__dirname, '..');
const botDir = path.join(bundleRoot, 'channel-ui', 'discord');

// Variables the bridge reads. Resolution order: process.env, then .env file.
const WANTED = [
  'DISCORD_TOKEN',
  'DISCORD_GUILD_ID',
  'DISCORD_CHANNEL_CATEGORY_ID',
  'DSH_COORD_HUB_URL',
  'DSH_COORD_HUB_TOKEN',
];

// Optional config -> env var name mapping (so a patch row can pin values).
const CONFIG_ENV = {
  guildId: 'DISCORD_GUILD_ID',
  categoryId: 'DISCORD_CHANNEL_CATEGORY_ID',
  hubUrl: 'DSH_COORD_HUB_URL',
  hubToken: 'DSH_COORD_HUB_TOKEN',
};

const RESTART_DELAY_MS = 2000;
const KILL_GRACE_MS = 2000;

const name = 'discord-bot';
const inject = [];

function apply(ctx, config) {
  config = config || {};
  const logger = ctx.get('logger') || {
    info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
  };
  logger.info('Discord Bot supervisor starting...');

  const botPath = config.botPath || path.join(botDir, 'discord-bot.js');
  const envFile = path.join(botDir, '.env');
  const nodeBin = config.nodeBin || process.execPath || 'node';
  const logFile = config.logFile || path.join(botDir, 'bot.log');

  // --- env resolution: process.env first, .env only fills missing keys ---
  function parseEnvFile(file) {
    const vals = {};
    let txt;
    try {
      txt = fs.readFileSync(file, 'utf8');
    } catch {
      return vals;
    }
    for (const raw of txt.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (m) {
        // strip optional surrounding quotes
        vals[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
      }
    }
    return vals;
  }

  function resolveBotEnv() {
    const env = { ...process.env };
    const fileVals = fs.existsSync(envFile) ? parseEnvFile(envFile) : {};
    const sources = {};
    for (const k of WANTED) {
      if (process.env[k] !== undefined && process.env[k] !== '') {
        // process env wins — do not touch it
        env[k] = process.env[k];
        sources[k] = 'process.env';
      } else if (fileVals[k] !== undefined && fileVals[k] !== '') {
        env[k] = fileVals[k];
        sources[k] = '.env';
      }
    }
    // config overrides are highest priority (explicit row-level pinning)
    for (const [cfgKey, envKey] of Object.entries(CONFIG_ENV)) {
      if (config[cfgKey] !== undefined) {
        env[envKey] = String(config[cfgKey]);
        sources[envKey] = 'config';
      }
    }
    // Legacy sentinel: GUIs/rows booted before T1 may still carry the old
    // hardcoded default 'dev-token' (via process env or the pre-T1
    // cordis.patch.yml config default). T1 hubs only accept dev-token when
    // the hub itself was booted with that env override, so inheriting it
    // here would almost always 401. Drop it so the shared lib resolves the
    // real token (env override first, then the token file) instead.
    if (env.DSH_COORD_HUB_TOKEN === 'dev-token') {
      delete env.DSH_COORD_HUB_TOKEN;
      sources.DSH_COORD_HUB_TOKEN = '(legacy dev-token ignored)';
    }
    // hub token hardening: last-resort resolution via the shared lib so the
    // child always authenticates with the real hub token (never a default).
    // Explicit sources above (process env, .env, config) still win.
    if (!env.DSH_COORD_HUB_TOKEN) {
      try {
        env.DSH_COORD_HUB_TOKEN = requireHubToken('discord-bridge');
        sources.DSH_COORD_HUB_TOKEN = 'lib/hub-token.cjs (resolved)';
      } catch (e) {
        return { env, sources, tokenError: e.message };
      }
    }
    return { env, sources };
  }

  // --- spawn / supervise / self-heal ---
  let child = null;
  let stopping = false;
  let fatal = false;
  let restartTimer = null;
  let tokenErrLogged = false;

  function scheduleRestart() {
    if (stopping || fatal || restartTimer) return;
    restartTimer = setTimeout(spawnChild, RESTART_DELAY_MS);
  }

  function spawnChild() {
    if (stopping) return;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }

    if (!fs.existsSync(botPath)) {
      if (!fatal) {
        logger.error(`discord-bot: bridge script not found at ${botPath}; not starting.`);
        fatal = true;
      }
      return;
    }

    const { env, sources } = resolveBotEnv();
    if (sources.tokenError) {
      if (!tokenErrLogged) {
        logger.error(`discord-bot: cannot resolve hub token (${sources.tokenError}); deferring spawn until a token is available.`);
        tokenErrLogged = true;
      }
      scheduleRestart();
      return;
    }
    tokenErrLogged = false;
    if (!env.DISCORD_TOKEN) {
      logger.error('discord-bot: DISCORD_TOKEN is not set (neither in process env nor .env); not spawning. Export it before `dsh web` to enable the bridge.');
      return;
    }

    // open the bridge log (append); fall back to /dev/null on failure
    let fd = 'ignore';
    try {
      fd = fs.openSync(logFile, 'a');
    } catch (e) {
      logger.warn(`discord-bot: cannot open log ${logFile} (${e.message}); discarding bridge output.`);
    }

    logger.info(`discord-bot: spawning ${botPath} (node=${nodeBin}); env sources: ${JSON.stringify(sources)}`);
    try {
      child = spawn(nodeBin, [botPath], {
        env,
        cwd: botDir,
        stdio: ['ignore', fd, fd],
        detached: false,
      });
    } catch (e) {
      if (typeof fd === 'number') { try { fs.closeSync(fd); } catch {} }
      logger.error(`discord-bot: spawn threw: ${e.message}`);
      scheduleRestart();
      return;
    }
    if (typeof fd === 'number') { try { fs.closeSync(fd); } catch {} }

    child.on('error', (err) => {
      logger.error(`discord-bot: child spawn error: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      child = null;
      if (stopping) return;
      logger.warn(`discord-bot: child exited (code=${code}, signal=${signal}); restarting in ${RESTART_DELAY_MS}ms`);
      scheduleRestart();
    });
  }

  function stopChild() {
    stopping = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    const c = child;
    child = null;
    if (!c) return;
    try { c.kill('SIGTERM'); } catch {}
    const killTimer = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} }, KILL_GRACE_MS);
    c.on('exit', () => clearTimeout(killTimer));
  }

  // Register the lifecycle: start the bridge, tear it down on dispose.
  ctx.effect(() => {
    spawnChild();
    return () => stopChild();
  }, 'discord-bot-child');

  logger.info('Discord Bot supervisor initialized');
}

export { name, inject, apply };
