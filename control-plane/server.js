// Sentinel central account service ("control plane").
//
// One small server that holds people's Sentinel accounts and knows which Sentinel servers belong to them. It is NOT in the
// path of any deploy: every server keeps running, deploying and logging in locally if this service is down.
//
//   POST /api/signup, /api/login, /api/logout   GET /api/me
//   POST /api/link/start                        a server asks for a code            (called by `sentinel link`)
//   POST /api/link/poll                         the server waits for approval
//   POST /api/link/approve                      the signed-in person approves the code
//   GET  /api/instances                         my servers (+ online / last seen)   DELETE /api/instances/:id
//   POST /api/instances/heartbeat               a server reports in                 DELETE /api/instances/self
//   GET  /sso/authorize                         sends the browser back to a server with a one-minute signed token
//
// Run: node control-plane/server.js   (CP_PORT, CP_DATA, CP_PUBLIC_URL, CP_OPEN_SIGNUP=0 to close sign-up)

const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const token = require('../src/services/centralToken');

const SESSION_DAYS = 14;
const LINK_TTL_S = 10 * 60;
const ONLINE_MS = 12 * 60 * 1000;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const now = () => Date.now();

function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'control-plane.db');
  const db = new Database(file);
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS instances (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, name TEXT NOT NULL, url TEXT NOT NULL,
      secret_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER, version TEXT, apps INTEGER);
    CREATE TABLE IF NOT EXISTS link_codes (
      device_hash TEXT PRIMARY KEY, user_code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, url TEXT NOT NULL, expires_at INTEGER NOT NULL,
      account_id TEXT, instance_id TEXT, instance_secret TEXT);
  `);
  return db;
}

function loadKeys(dataDir) {
  const f = path.join(dataDir, 'signing-key.json');
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* first start */ }
  const keys = token.generateKeyPair();
  fs.writeFileSync(f, JSON.stringify(keys), { mode: 0o600 });
  return keys;
}

/** A tiny per-IP limiter (this service has a handful of users; no dependency needed). */
function limiter(max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const k = req.ip; const t = now();
    const h = (hits.get(k) || []).filter((x) => t - x < windowMs);
    if (h.length >= max) return res.status(429).json({ message: 'Too many requests. Slow down.' });
    h.push(t); hits.set(k, h);
    if (hits.size > 5000) for (const [kk, v] of hits) if (!v.some((x) => t - x < windowMs)) hits.delete(kk);
    return next();
  };
}

function cleanUrl(raw) {
  const u = String(raw || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^\s/]+(:\d+)?$/.test(u) ? u : null;
}

function userCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const pick = () => Array.from(crypto.randomBytes(4)).map((b) => A[b % A.length]).join('');
  return `${pick()}-${pick()}`;
}

const listFromEnv = (v) => String(v || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

function createApp({
  dataDir = process.env.CP_DATA || path.join(__dirname, 'data'), publicUrl = process.env.CP_PUBLIC_URL || '', openSignup = process.env.CP_OPEN_SIGNUP !== '0',
  adminEmails = listFromEnv(process.env.CP_ADMIN_EMAILS),            // who may open the owner view (the person who runs this service)
  githubRepo = process.env.CP_GITHUB_REPO || '', githubToken = process.env.CP_GITHUB_TOKEN || '',   // the repository whose stars and forks the owner view shows
} = {}) {
  const db = openDb(dataDir);
  const keys = loadKeys(dataDir);
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '50kb' }));
  app.use(cookieParser());
  app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }); next(); });
  const strict = limiter(Number(process.env.CP_RATE_LIMIT) || 60, 60 * 1000);

  const base = (req) => publicUrl || `${req.protocol}://${req.get('host')}`;
  const bearer = (req) => (/^Bearer (.+)$/.exec(req.get('authorization') || '') || [])[1];

  app.get('/health', (req, res) => res.json({ ok: true }));

  // ---- accounts ---------------------------------------------------------------------------------------------
  function newSession(accountId) {
    const t = crypto.randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)').run(sha(t), accountId, now() + SESSION_DAYS * 86400000);
    return t;
  }
  function sessionOf(req) {
    const t = req.cookies.cp_session || bearer(req);
    if (!t) return null;
    const row = db.prepare('SELECT s.expires_at, a.id, a.email, a.name FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ?').get(sha(t));
    return row && row.expires_at > now() ? row : null;
  }
  const needSession = (req, res, next) => { const s = sessionOf(req); if (!s) return res.status(401).json({ message: 'Sign in first' }); req.account = s; return next(); };
  const setCookie = (req, res, t) => res.cookie('cp_session', t, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: SESSION_DAYS * 86400000, path: '/' });

  app.post('/api/signup', strict, async (req, res) => {
    if (!openSignup) return res.status(403).json({ message: 'Sign-up is closed on this service' });
    const { email, name, password } = req.body || {};
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '')) || String(email).length > 200) return res.status(400).json({ message: 'A valid email is required' });
    if (!name || String(name).length > 80) return res.status(400).json({ message: 'A name is required' });
    if (String(password || '').length < 10) return res.status(400).json({ message: 'Password must be at least 10 characters' });
    const mail = String(email).trim().toLowerCase();
    if (db.prepare('SELECT 1 FROM accounts WHERE email = ?').get(mail)) return res.status(409).json({ message: 'An account with this email already exists' });
    const id = crypto.randomUUID();
    db.prepare('INSERT INTO accounts (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)').run(id, mail, String(name).trim(), await bcrypt.hash(String(password), 12), now());
    const t = newSession(id); setCookie(req, res, t);
    return res.status(201).json({ token: t, account: { id, email: mail, name: String(name).trim() } });
  });

  app.post('/api/login', strict, async (req, res) => {
    const { email, password } = req.body || {};
    const row = db.prepare('SELECT * FROM accounts WHERE email = ?').get(String(email || '').trim().toLowerCase());
    // Same work and same answer whether or not the account exists
    const ok = await bcrypt.compare(String(password || ''), row ? row.password_hash : '$2b$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidinva');
    if (!row || !ok) return res.status(401).json({ message: 'Invalid email or password' });
    const t = newSession(row.id); setCookie(req, res, t);
    return res.json({ token: t, account: { id: row.id, email: row.email, name: row.name } });
  });

  app.post('/api/logout', (req, res) => {
    const t = req.cookies.cp_session || bearer(req);
    if (t) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(t));
    res.clearCookie('cp_session', { path: '/' });
    res.json({ message: 'Signed out' });
  });

  app.get('/api/me', (req, res) => {
    const s = sessionOf(req);
    if (!s) return res.status(401).json({ message: 'Not signed in' });
    return res.json({ account: { id: s.id, email: s.email, name: s.name }, open_signup: openSignup, is_admin: isAdmin(s) });
  });

  // ---- linking a server ---------------------------------------------------------------------------------------
  app.post('/api/link/start', strict, (req, res) => {
    const url = cleanUrl(req.body && req.body.url);
    const name = String((req.body && req.body.name) || '').trim().slice(0, 60);
    if (!url || !name) return res.status(400).json({ message: 'name and url (https://host) are required' });
    db.prepare('DELETE FROM link_codes WHERE expires_at < ?').run(now());
    if (db.prepare('SELECT COUNT(*) AS n FROM link_codes').get().n > 1000) return res.status(429).json({ message: 'Too many pending links' });
    const device = crypto.randomBytes(24).toString('base64url');
    let code = userCode();
    while (db.prepare('SELECT 1 FROM link_codes WHERE user_code = ?').get(code)) code = userCode();
    db.prepare('INSERT INTO link_codes (device_hash, user_code, name, url, expires_at) VALUES (?, ?, ?, ?, ?)').run(sha(device), code, name, url, now() + LINK_TTL_S * 1000);
    return res.json({ device_code: device, user_code: code, verification_url: `${base(req)}/?code=${code}`, expires_in: LINK_TTL_S, interval: 3 });
  });

  app.post('/api/link/poll', strict, (req, res) => {
    const h = sha((req.body && req.body.device_code) || '');
    const row = db.prepare('SELECT * FROM link_codes WHERE device_hash = ?').get(h);
    if (!row || row.expires_at < now()) return res.json({ state: 'expired' });
    if (!row.account_id) return res.json({ state: 'pending' });
    // Approved: hand the credentials over once, then forget the code
    db.prepare('DELETE FROM link_codes WHERE device_hash = ?').run(h);
    return res.json({ state: 'approved', instance_id: row.instance_id, instance_secret: row.instance_secret, public_key: keys.publicKey });
  });

  app.post('/api/link/approve', strict, needSession, (req, res) => {
    const code = String((req.body && req.body.user_code) || '').trim().toUpperCase();
    const row = db.prepare('SELECT * FROM link_codes WHERE user_code = ?').get(code);
    if (!row || row.expires_at < now()) return res.status(404).json({ message: 'That code is wrong or has expired' });
    if (row.account_id) return res.status(409).json({ message: 'That code was already used' });
    const id = crypto.randomBytes(9).toString('hex');
    const secret = crypto.randomBytes(32).toString('base64url');
    db.transaction(() => {
      db.prepare('INSERT INTO instances (id, account_id, name, url, secret_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, req.account.id, row.name, row.url, sha(secret), now());
      db.prepare('UPDATE link_codes SET account_id = ?, instance_id = ?, instance_secret = ? WHERE device_hash = ?').run(req.account.id, id, secret, row.device_hash);
    })();
    return res.json({ message: 'Linked', name: row.name, url: row.url });
  });

  // What the approving person sees before they confirm
  app.get('/api/link/preview', strict, needSession, (req, res) => {
    const row = db.prepare('SELECT name, url, expires_at, account_id FROM link_codes WHERE user_code = ?').get(String(req.query.code || '').trim().toUpperCase());
    if (!row || row.expires_at < now() || row.account_id) return res.status(404).json({ message: 'That code is wrong or has expired' });
    return res.json({ name: row.name, url: row.url });
  });

  // ---- my servers --------------------------------------------------------------------------------------------------
  const present = (i) => ({ id: i.id, name: i.name, url: i.url, version: i.version, apps: i.apps, last_seen: i.last_seen, online: !!(i.last_seen && now() - i.last_seen < ONLINE_MS) });

  app.get('/api/instances', needSession, (req, res) => {
    res.json({ instances: db.prepare('SELECT * FROM instances WHERE account_id = ? ORDER BY created_at').all(req.account.id).map(present) });
  });

  function instanceAuth(req, res, next) {
    const m = /^Bearer ([0-9a-f]+)\.(.+)$/.exec(req.get('authorization') || '');
    const row = m && db.prepare('SELECT * FROM instances WHERE id = ?').get(m[1]);
    const a = row && Buffer.from(row.secret_hash);
    const b = m && Buffer.from(sha(m[2]));
    if (!row || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ message: 'Unknown server' });
    req.instance = row;
    return next();
  }

  app.post('/api/instances/heartbeat', strict, instanceAuth, (req, res) => {
    const b = req.body || {};
    const url = cleanUrl(b.url) || req.instance.url;
    db.prepare('UPDATE instances SET last_seen = ?, version = ?, apps = ?, url = ? WHERE id = ?')
      .run(now(), String(b.version || '').slice(0, 40), Number.isInteger(b.apps) ? b.apps : null, url, req.instance.id);
    res.json({ ok: true });
  });

  app.delete('/api/instances/self', strict, instanceAuth, (req, res) => {
    db.prepare('DELETE FROM instances WHERE id = ?').run(req.instance.id);
    res.json({ message: 'Unlinked' });
  });

  app.delete('/api/instances/:id', needSession, (req, res) => {
    const r = db.prepare('DELETE FROM instances WHERE id = ? AND account_id = ?').run(req.params.id, req.account.id);
    if (!r.changes) return res.status(404).json({ message: 'Server not found' });
    return res.json({ message: 'Removed' });
  });

  // ---- sign in to a server --------------------------------------------------------------------------------------------
  // The server sends the browser here with its state. If the person is signed in and owns the server, the browser goes
  // straight back with one-minute signed tokens. The redirect target must be that server's own callback: never anything else.
  app.get('/sso/authorize', strict, (req, res) => {
    const { instance, state, redirect } = req.query;
    const inst = db.prepare('SELECT * FROM instances WHERE id = ?').get(String(instance || ''));
    if (!inst || !state || String(state).length > 200 || redirect !== `${inst.url}/central/callback`) return res.status(400).send('Invalid sign-in request');
    const s = sessionOf(req);
    if (!s) return res.redirect(`/?next=${encodeURIComponent(req.originalUrl)}`);
    if (inst.account_id !== s.id) return res.status(403).send('This server belongs to another account');
    const exp = Math.floor(now() / 1000) + 60;
    const make = (purpose) => token.sign({ sub: s.id, email: s.email, aud: inst.id, purpose, state: String(state), jti: token.randomId(12), exp }, keys.privateKey);
    // The server remembers which purpose (login or connect) it started for this state and only accepts that token.
    const q = new URLSearchParams({ state: String(state), token: make('login'), link_token: make('link') });
    return res.redirect(`${redirect}?${q}`);
  });

  // ---- the owner view -----------------------------------------------------------------------------------------------
  // Only the person who runs this service (CP_ADMIN_EMAILS) can open it. It shows what people chose to give this service
  // (an account, a server they linked) and public GitHub facts. Nothing is collected silently from installs.
  const isAdmin = (s) => !!s && adminEmails.includes(String(s.email).toLowerCase());
  const needAdmin = (req, res, next) => {
    const s = sessionOf(req);
    if (!s) return res.status(401).json({ message: 'Sign in first' });
    if (!isAdmin(s)) return res.status(403).json({ message: 'Only the owner of this service can see this' });
    req.account = s; return next();
  };

  app.get('/api/admin/overview', needAdmin, (req, res) => {
    const t = now();
    const accounts = db.prepare('SELECT a.id, a.email, a.name, a.created_at, (SELECT COUNT(*) FROM instances i WHERE i.account_id = a.id) AS servers FROM accounts a ORDER BY a.created_at DESC').all();
    const instances = db.prepare('SELECT i.*, a.email AS account_email FROM instances i JOIN accounts a ON a.id = i.account_id ORDER BY i.created_at DESC').all().map((i) => ({
      id: i.id, name: i.name, url: i.url, account_email: i.account_email, version: i.version, apps: i.apps, created_at: i.created_at,
      last_seen: i.last_seen, online: !!(i.last_seen && t - i.last_seen < ONLINE_MS),
    }));
    const versions = {};
    for (const i of instances) { const v = i.version || 'unknown'; versions[v] = (versions[v] || 0) + 1; }
    res.json({
      totals: {
        accounts: accounts.length, servers: instances.length, online_now: instances.filter((i) => i.online).length,
        seen_last_7_days: instances.filter((i) => i.last_seen && t - i.last_seen < 7 * 86400000).length,
        apps_total: instances.reduce((n, i) => n + (Number.isInteger(i.apps) ? i.apps : 0), 0),
      },
      versions, servers: instances,
      accounts: accounts.map((a) => ({ email: a.email, name: a.name, created_at: a.created_at, servers: a.servers })),
    });
  });

  let ghCache = null;
  app.get('/api/admin/github', needAdmin, async (req, res) => {
    if (!/^[\w.-]+\/[\w.-]+$/.test(githubRepo)) return res.json({ configured: false, message: 'Set CP_GITHUB_REPO=owner/name to see who stars and forks the repository' });
    if (ghCache && now() - ghCache.at < 10 * 60 * 1000 && !req.query.refresh) return res.json(ghCache.data);
    const base = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
    const get = async (p, accept) => {
      const r = await fetch(`${base}${p}`, { headers: { accept: accept || 'application/vnd.github+json', 'user-agent': 'sentinel-control-plane', ...(githubToken ? { authorization: `Bearer ${githubToken}` } : {}) }, signal: AbortSignal.timeout(15000) });
      if (r.status === 403 || r.status === 429) throw new Error('GitHub refused the request (rate limit reached without a token, or no access). Give this service a read-only GitHub token: CP_GITHUB_TOKEN.');
      if (r.status === 404) throw new Error(`GitHub cannot find ${githubRepo}: it is private or misspelled. For a private repository give this service a read-only GitHub token: CP_GITHUB_TOKEN.`);
      if (!r.ok) throw new Error(`GitHub answered ${r.status} for ${p}`);
      return r.json();
    };
    try {
      const repo = await get(`/repos/${githubRepo}`);
      const stars = []; const forks = [];
      for (let page = 1; page <= 5; page++) {                      // up to 500 of each: enough to see who they are
        const s = await get(`/repos/${githubRepo}/stargazers?per_page=100&page=${page}`, 'application/vnd.github.star+json');
        stars.push(...s.map((x) => ({ login: x.user && x.user.login, url: x.user && x.user.html_url, starred_at: x.starred_at })));
        if (s.length < 100) break;
      }
      for (let page = 1; page <= 5; page++) {
        const f = await get(`/repos/${githubRepo}/forks?per_page=100&page=${page}`);
        forks.push(...f.map((x) => ({ owner: x.owner && x.owner.login, url: x.html_url, created_at: x.created_at, pushed_at: x.pushed_at })));
        if (f.length < 100) break;
      }
      const data = { configured: true, repo: githubRepo, stars: repo.stargazers_count, forks: repo.forks_count, watchers: repo.subscribers_count, open_issues: repo.open_issues_count, stargazers: stars.reverse(), forked_by: forks, fetched_at: new Date().toISOString() };
      ghCache = { at: now(), data };
      return res.json(data);
    } catch (err) {
      return res.json({ configured: true, repo: githubRepo, error: err.message });
    }
  });

  app.use(express.static(path.join(__dirname, 'public')));
  app.close = () => db.close();
  app.publicKey = keys.publicKey;
  return app;
}

if (require.main === module) {
  const port = Number(process.env.CP_PORT) || 4100;
  createApp().listen(port, () => console.log(`Sentinel central account service on :${port}`));
}

module.exports = { createApp };
