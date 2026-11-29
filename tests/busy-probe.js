// Minimal probe: mint cookie, fire a raw session/prompt, print elapsed + raw response.
// Used to confirm whether the gateway write path fails fast (LOCK_NB "active
// write handle") or blocks until timeout when a cross-process flock holder owns
// the session.lock.
const fs = require('fs');
const path = require('path');
const http = require('http');

const BASE = process.env.DSH_BASE || 'http://127.0.0.1:3088';
const PROFILE = process.env.DSH_PROFILE_DIR || '/home/cztl/.dsh/profiles/pwtest-audit2';
const B = process.env.TARGET_SESSION || 'session-bc41db27-16cf-4722-8553-e76939059ea0';
const TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MS || 12000);
const [HOST, PORT] = (() => { const u = new URL(BASE); return [u.hostname, u.port || 80]; })();

function newestToken() {
  try {
    const m = fs.readFileSync(path.join(PROFILE, 'server.log'), 'utf8').match(/token=([A-Za-z0-9_-]{20,})/g);
    return m ? m[m.length - 1].slice('token='.length) : null;
  } catch { return null; }
}
function mintCookie() {
  return new Promise((resolve) => {
    const token = newestToken();
    if (!token) return resolve('dsh_token=none');
    const req = http.get({ host: HOST, port: PORT, path: '/connect?token=' + encodeURIComponent(token) }, (res) => {
      const sc = res.headers['set-cookie'] || [];
      const auth = sc.find((c) => c.startsWith('dsh-auth-'));
      resolve(auth ? auth.split(';')[0] : 'dsh_token=' + token);
      res.resume();
    });
    req.on('error', () => resolve('dsh_token=' + token));
    req.setTimeout(5000, () => req.destroy());
  });
}
async function rpc(cookie, method, arg, timeoutMs) {
  const rpcId = `probe-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const body = JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request: arg } } });
  const t0 = Date.now();
  const out = await new Promise((resolve) => {
    const u = new URL(BASE + '/api/' + method);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'content-length': Buffer.byteLength(body) } },
      (res) => {
        let data = '';
        res.on('data', (c) => data += c);
        res.on('end', () => resolve({ status: res.statusCode, elapsed: Date.now() - t0, body: data }));
      });
    req.on('error', (e) => resolve({ transportError: String(e), elapsed: Date.now() - t0 }));
    req.setTimeout(timeoutMs, () => req.destroy(new Error('probe-timeout')));
    req.write(body); req.end();
  });
  return out;
}
(async () => {
  const cookie = await mintCookie();
  const ck = cookie.split('=');
  console.log('COOKIE=' + ck[0] + '=' + (ck[1] || '').slice(0, 10) + '…  (timeout ' + TIMEOUT_MS + 'ms)');
  const out = await rpc(cookie, 'session/prompt',
    { requestId: `probe-${Date.now()}`, sessionId: B, mode: 'queue', content: [{ type: 'text', text: 'Reply with exactly: BUSY DEMO.' }] },
    TIMEOUT_MS);
  console.log('ELAPSED_MS=' + out.elapsed);
  console.log('HTTP=' + out.status);
  console.log('RAW_BODY=' + out.body);
  let parsed = null; try { parsed = JSON.parse(out.body); } catch {}
  console.log('OK=' + (parsed && parsed.result && parsed.result.ok));
  console.log('ERROR=' + (parsed && parsed.result && parsed.result.error ? (typeof parsed.result.error === 'string' ? parsed.result.error : JSON.stringify(parsed.result.error)) : '(none)'));
})().catch((e) => { console.error('PROBE ERROR:', e); process.exit(1); });
