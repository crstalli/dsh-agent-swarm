/**
 * Shared hub-token resolution for dsh-agent-swarm (frozen rule, REQUIREMENTS.md):
 *
 *   1. process.env.DSH_COORD_HUB_TOKEN          (explicit env wins)
 *   2. process.env.DSH_HUB_TOKEN_FILE           (explicit file path)
 *   3. <hub-data-dir>/hub-token, where hub-data-dir =
 *      process.env.DASH_HUB_DB_DIR || ~/.dsh-hub/coord
 *
 * The file is created on first use (random 32-byte hex, mode 0600).
 * There is NO default, NO hardcoded value, and the token is never logged.
 * The hub and every in-machine consumer (discord bot, mode-system,
 * resource-mgr) resolve through this module, so they always agree.
 *
 * CJS on purpose: consumed by ESM plugins (named import) AND the
 * CommonJS discord bot (require).
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const TOKEN_FILE_NAME = 'hub-token';

/** Absolute path of the hub-token file (no env token involved). */
function hubTokenFilePath() {
  if (process.env.DSH_HUB_TOKEN_FILE) return path.resolve(process.env.DSH_HUB_TOKEN_FILE);
  const dir = process.env.DASH_HUB_DB_DIR
    ? path.resolve(process.env.DASH_HUB_DB_DIR)
    : path.join(os.homedir(), '.dsh-hub', 'coord');
  return path.join(dir, TOKEN_FILE_NAME);
}

/**
 * Resolve the hub token: env → token file (created 0600 if absent).
 * Returns null only if the file cannot be read or created (e.g. read-only FS).
 */
function resolveHubToken() {
  const fromEnv = process.env.DSH_COORD_HUB_TOKEN;
  if (fromEnv) return fromEnv;
  const file = hubTokenFilePath();
  try {
    if (fs.existsSync(file)) {
      const token = fs.readFileSync(file, 'utf8').trim();
      if (token) return token;
    }
  } catch { /* fall through to create */ }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, token, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch { /* umask may already be stricter */ }
    return token;
  } catch {
    return null;
  }
}

/** Like resolveHubToken() but throws with an actionable message (for clients). */
function requireHubToken(context = 'coord client') {
  const token = resolveHubToken();
  if (token) return token;
  throw new Error(
    `${context}: no hub token available. Set DSH_COORD_HUB_TOKEN, or start the ` +
    `hub once so it creates ${hubTokenFilePath()} (mode 0600).`
  );
}

module.exports = { resolveHubToken, requireHubToken, hubTokenFilePath };
