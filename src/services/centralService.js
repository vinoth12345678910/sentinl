// Link this Sentinel server to a central account (the control plane, see control-plane/).
//
//   link       `sentinel link` (or the dashboard) asks the control plane for a code; the person approves it while signed in
//              to their central account; this server then holds an instance id + secret and the control plane's PUBLIC key
//   sign in    "Sign in with your Sentinel account": the control plane sends the browser back with a one-minute signed token
//   connect    a signed-in local user can connect their central account to their local user. Sign-in only works for
//              accounts connected that way: the central account's email is never trusted to pick a local user
//   heartbeat  every few minutes the server tells the control plane it is alive (version, number of apps)
//
// The control plane never sees passwords of this server, app code, secrets or logs. Unlinking removes the connection and
// every connected account; local passwords keep working the whole time.

const { getDb } = require('../db');
const settings = require('./settingsService');
const token = require('./centralToken');

class CentralError extends Error {
  constructor(code, message) { super(message); this.code = code; } // NOT_LINKED | ALREADY_LINKED | NO_CENTRAL | CENTRAL | INVALID | STATE
}

const K = { url: 'central_url', id: 'central_instance_id', secret: 'central_secret', key: 'central_public_key', self: 'central_self_url', name: 'central_name', pending: 'central_pending' };

function configuredCentral() { return (process.env.SENTINEL_CENTRAL_URL || settings.get(K.url) || '').replace(/\/+$/, ''); }
function isLinked() { return !!(settings.get(K.id) && settings.get(K.key)); }

function cleanUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password || u.pathname !== '/' && u.pathname !== '' || u.search || u.hash) return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/** The address people reach this server on (what the control plane redirects back to). */
function selfUrl() {
  const saved = settings.get(K.self);
  if (saved) return saved;
  try { return require('./domainService').publicUrl() || ''; } catch { return ''; }
}

function status() {
  const linked = isLinked();
  let accounts = 0;
  try { accounts = getDb().prepare('SELECT COUNT(*) AS n FROM central_users').get().n; } catch { /* none */ }
  return {
    central_url: configuredCentral() || null,
    linked,
    name: linked ? settings.get(K.name) : null,
    instance_id: linked ? settings.get(K.id) : null,
    url: linked ? selfUrl() || null : null,
    connected_accounts: accounts,
    pending: !linked && !!settings.getJson(K.pending),
  };
}

// ---- talking to the control plane ----------------------------------------------------------------------------------

async function call(method, base, path, { body, auth } = {}) {
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) { throw new CentralError('CENTRAL', `Cannot reach the central account service at ${base}: ${err.message}`); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new CentralError(res.status === 404 || res.status === 410 ? 'INVALID' : 'CENTRAL', data.message || `Central account service answered ${res.status}`);
  return data;
}

// ---- linking ---------------------------------------------------------------------------------------------------------

async function startLink({ central, name, url } = {}) {
  if (isLinked()) throw new CentralError('ALREADY_LINKED', 'This server is already linked. Unlink it first.');
  const base = cleanUrl(central) || configuredCentral();
  if (!base) throw new CentralError('NO_CENTRAL', 'No central account service address: pass --central https://... or set SENTINEL_CENTRAL_URL');
  const self = cleanUrl(url) || selfUrl();
  if (!self) throw new CentralError('INVALID', 'This server has no public address yet. Give it one (--url https://...), or connect a domain first.');
  const label = String(name || require('os').hostname()).slice(0, 60);
  const r = await call('POST', base, '/api/link/start', { body: { name: label, url: self } });
  settings.setJson(K.pending, { central: base, device_code: r.device_code, name: label, url: self, expires_at: Date.now() + r.expires_in * 1000 });
  return { user_code: r.user_code, verification_url: r.verification_url, expires_in: r.expires_in, interval: r.interval };
}

/** { state: 'pending' | 'linked' | 'expired' } */
async function pollLink() {
  if (isLinked()) return { state: 'linked' };
  const p = settings.getJson(K.pending);
  if (!p || p.expires_at < Date.now()) { settings.del(K.pending); return { state: 'expired' }; }
  const r = await call('POST', p.central, '/api/link/poll', { body: { device_code: p.device_code } });
  if (r.state !== 'approved') return { state: r.state === 'expired' ? 'expired' : 'pending' };
  settings.set(K.url, p.central);
  settings.set(K.id, r.instance_id);
  settings.setSecret(K.secret, r.instance_secret);
  settings.set(K.key, r.public_key);          // pinned: only tokens signed by THIS key are ever accepted
  settings.set(K.self, p.url);
  settings.set(K.name, p.name);
  settings.del(K.pending);
  startHeartbeat();
  heartbeat().catch(() => {});
  return { state: 'linked' };
}

async function unlink() {
  if (!isLinked()) { settings.del(K.pending); return; }
  const base = settings.get(K.url);
  try { await call('DELETE', base, '/api/instances/self', { auth: `${settings.get(K.id)}.${settings.getSecret(K.secret)}` }); } catch { /* the control plane may be gone: unlink locally anyway */ }
  stopHeartbeat();
  getDb().prepare('DELETE FROM central_users').run();
  for (const k of Object.values(K)) settings.del(k);
}

// ---- signing in with the central account -----------------------------------------------------------------------------------

const states = new Map(); // state -> { intent, userId, exp }
const STATE_TTL = 10 * 60 * 1000;

function sweep(now) { for (const [k, v] of states) if (v.exp < now) states.delete(k); }

function authorizeUrl(state) {
  const base = settings.get(K.url);
  const q = new URLSearchParams({ instance: settings.get(K.id), state, redirect: `${selfUrl()}/central/callback` });
  return `${base}/sso/authorize?${q}`;
}

/** Start "sign in with your Sentinel account". Returns { state, url } (the state also goes into a cookie). */
function beginLogin() {
  if (!isLinked()) throw new CentralError('NOT_LINKED', 'This server is not linked to a central account');
  sweep(Date.now());
  const state = token.randomId(24);
  states.set(state, { intent: 'login', exp: Date.now() + STATE_TTL });
  return { state, url: authorizeUrl(state) };
}

/** A signed-in local user connects their central account to themselves. */
function beginConnect(userId) {
  if (!isLinked()) throw new CentralError('NOT_LINKED', 'This server is not linked to a central account');
  sweep(Date.now());
  const state = token.randomId(24);
  states.set(state, { intent: 'link', userId, exp: Date.now() + STATE_TTL });
  return { state, url: authorizeUrl(state) };
}

/**
 * The browser came back from the control plane. Returns { intent: 'login', user } (a local user) or { intent: 'link' }.
 * `cookieState` is the state cookie of the browser that started a login: the callback must come from that same browser.
 */
function finishCallback({ token: loginToken, linkToken, state, cookieState }) {
  if (!isLinked()) throw new CentralError('NOT_LINKED', 'This server is not linked to a central account');
  const entry = states.get(state);
  if (!entry || entry.exp < Date.now()) throw new CentralError('STATE', 'This sign-in attempt expired. Start again.');
  if (cookieState !== state) throw new CentralError('STATE', 'This sign-in was started in another browser. Start again.');
  states.delete(state); // one attempt, one callback
  const t = entry.intent === 'link' ? linkToken : loginToken;
  const r = token.check(t, { publicKey: settings.get(K.key), audience: settings.get(K.id), purpose: entry.intent, state });
  if (!r.ok) throw new CentralError('STATE', `The sign-in token was refused (${r.reason})`);
  const db = getDb();
  const accountId = String(r.payload.sub);
  if (entry.intent === 'link') {
    const user = db.prepare('SELECT id FROM users WHERE id = ?').get(entry.userId);
    if (!user) throw new CentralError('INVALID', 'The local user no longer exists');
    const taken = db.prepare('SELECT user_id FROM central_users WHERE central_user_id = ?').get(accountId);
    if (taken && taken.user_id !== user.id) throw new CentralError('INVALID', 'That central account is already connected to another user of this server');
    db.prepare('DELETE FROM central_users WHERE user_id = ?').run(user.id); // one central account per local user
    db.prepare('INSERT OR REPLACE INTO central_users (central_user_id, user_id, email) VALUES (?, ?, ?)').run(accountId, user.id, String(r.payload.email || ''));
    return { intent: 'link', userId: user.id };
  }
  const row = db.prepare('SELECT u.id, u.username, u.role FROM central_users c JOIN users u ON u.id = c.user_id WHERE c.central_user_id = ?').get(accountId);
  if (!row) throw new CentralError('INVALID', 'This central account is not connected to a user of this server. Sign in with your local password, then connect it under Account.');
  return { intent: 'login', user: row };
}

function connectedAccount(userId) {
  try { return getDb().prepare('SELECT central_user_id, email FROM central_users WHERE user_id = ?').get(userId) || null; } catch { return null; }
}

function disconnectAccount(userId) {
  getDb().prepare('DELETE FROM central_users WHERE user_id = ?').run(userId);
}

// ---- heartbeat -------------------------------------------------------------------------------------------------------

async function heartbeat() {
  if (!isLinked()) return null;
  let apps = 0;
  try { apps = require('./appConfigService').getAllAppConfigs().length; } catch { /* none */ }
  let version = '';
  try { version = require('../../package.json').version; } catch { /* none */ }
  return call('POST', settings.get(K.url), '/api/instances/heartbeat', {
    auth: `${settings.get(K.id)}.${settings.getSecret(K.secret)}`,
    body: { version, apps, url: selfUrl() },
  });
}

let timer = null;
function startHeartbeat(everyMs = 5 * 60 * 1000) {
  if (timer || !isLinked()) return;
  timer = setInterval(() => heartbeat().catch(() => {}), everyMs);
  timer.unref();
}
function stopHeartbeat() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = {
  CentralError, status, isLinked, startLink, pollLink, unlink, beginLogin, beginConnect, finishCallback,
  connectedAccount, disconnectAccount, heartbeat, startHeartbeat, stopHeartbeat, cleanUrl,
};
