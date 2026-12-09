// Free public URL through a Cloudflare quick tunnel (docs/ROADMAP_ROUND2.md, step 5).
//
// One switch per app. On: Sentinel starts `cloudflared tunnel --url http://127.0.0.1:<port>` and shows the public
// https://<random>.trycloudflare.com address it prints. No domain, no open ports, no cost.
//
//   start(repo, { hours, user })   start (or restart) the tunnel; resolves once the URL is known or it failed
//   stop(repo, { user, reason })   stop it
//   status(repo)                   what the Public URL tab shows
//   startAll()                     on Sentinel start: bring back the tunnels that were on (they get a NEW url)
//
// Where traffic goes: the app's nginx site (so canary and blue-green weights apply) when the app has a domain,
// otherwise straight to the app's published port on this server.
//
// Honest limits (also shown in the UI): quick tunnels are for demos and testing. The URL changes every time the
// tunnel starts, there is no uptime promise, and a stable URL needs a free Cloudflare account and a domain (a named
// tunnel). cloudflared must be installed; when it is not, the tab says how to install it.
//
// State: repos/<app>/tunnel.json. Tunnels switch themselves off after `hours` (default 24, at most 168).

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const config = require('../config');
const appConfigService = require('./appConfigService');
const auditLogService = require('./auditLogService');
const { encrypt, decrypt } = require('./encryption');
const logger = require('./loggerService');
const { validateRepoName } = require('../middleware/validateInput');

class TunnelError extends Error {
  constructor(code, message) { super(message); this.name = 'TunnelError'; this.code = code; } // INVALID | UNAVAILABLE | NO_TARGET | QUARANTINED | FAILED
}

// Exclude Cloudflare's own API endpoint (api.trycloudflare.com) which appears in retry/error logs.
const URL_RE = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i;
const NAMED_READY_RE = /Registered tunnel connection/i;
const DEFAULT_HOURS = 24;
const MAX_HOURS = 168;
const START_TIMEOUT_MS = Number(process.env.TUNNEL_START_TIMEOUT_MS) || 30000;
const MAX_RESTARTS = 3;
// A new quick-tunnel address does not answer at the moment cloudflared prints it: its name is not found yet (and a
// resolver that asks too early keeps that answer for a while), and Cloudflare answers 530 until the tunnel is registered.
// So the address is shown only once it responds. TUNNEL_REACH_TIMEOUT_MS=0 switches the check off.
const REACH_TIMEOUT_MS = process.env.TUNNEL_REACH_TIMEOUT_MS !== undefined ? Number(process.env.TUNNEL_REACH_TIMEOUT_MS) : 40000;
const REACH_FIRST_DELAY_MS = 4000;
const REACH_INTERVAL_MS = 2000;
const LAUNCH_DEADLINE_MS = 55000; // the API call that starts a tunnel must finish inside the request timeout (60s)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Waits until the public address answers. true = it answered, false = it did not within timeoutMs, null = not checked.
 * Any answer from the person's app counts (even a 404 or 500: the address works). Cloudflare's 530 means "no tunnel
 * registered yet", and a failed lookup means "name not found yet": both mean keep waiting.
 */
async function waitUntilReachable(url, { timeoutMs = REACH_TIMEOUT_MS, intervalMs = REACH_INTERVAL_MS, firstDelayMs = REACH_FIRST_DELAY_MS, fetchImpl = fetch } = {}) {
  if (!(timeoutMs > 0)) return null;
  const deadline = Date.now() + timeoutMs;
  await sleep(Math.min(firstDelayMs, timeoutMs)); // do not ask too early
  for (;;) {
    try {
      const r = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(8000) });
      if (r && r.body && typeof r.body.cancel === 'function') r.body.cancel().catch(() => {});
      if (r && r.status !== 530) return true;
    } catch { /* name not found yet, or the connection failed: try again */ }
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
  }
}
const NOTE = 'Quick tunnels are for demos and testing: the address changes every time the tunnel starts and there is no uptime promise. For a stable address, use a free Cloudflare account and your own domain (a named tunnel).';

const procs = new Map(); // repo -> { child, timer, restarts, stopping }

function bin() { return process.env.CLOUDFLARED_BIN || 'cloudflared'; }
function checkRepo(repo) { if (!validateRepoName(repo)) throw new TunnelError('INVALID', 'Invalid repository name'); }
const stateFile = (repo) => path.join(config.REPOS_BASE_PATH, repo, 'tunnel.json');
function readState(repo) { try { return JSON.parse(fs.readFileSync(stateFile(repo), 'utf8')); } catch { return null; } }
function saveState(repo, s) {
  fs.mkdirSync(path.dirname(stateFile(repo)), { recursive: true });
  fs.writeFileSync(stateFile(repo), JSON.stringify(s, null, 2));
}
function audit(user, action, repo, details) { try { auditLogService.log(user || null, action, 'app', repo, details); } catch { /* never block */ } }

let availability = null; // { at, available, version }
/** Is cloudflared installed? Cached for a minute. */
function checkAvailable(force = false) {
  if (!force && availability && Date.now() - availability.at < 60000) return Promise.resolve(availability);
  return new Promise((resolve) => {
    execFile(bin(), ['--version'], { timeout: 5000 }, (err, stdout, stderr) => {
      const out = `${stdout || ''}${stderr || ''}`.trim();
      const m = /version\s+([0-9][^\s]*)/i.exec(out);
      availability = { at: Date.now(), available: !err, version: !err ? (m ? m[1] : out.split('\n')[0].slice(0, 60)) : null };
      resolve(availability);
    });
  });
}

/** Where the tunnel should send traffic. */
function targetFor(repo) {
  const cfg = appConfigService.getAppConfig(repo);
  if (!cfg) throw new TunnelError('NO_TARGET', 'App not found');
  if (cfg.domain && /^[a-z0-9.-]{1,253}$/i.test(cfg.domain)) {
    const nginxPort = Number(process.env.NGINX_HTTP_PORT) || (process.env.INTERNAL_NGINX === '1' ? Number(process.env.NGINX_LISTEN_PORT) || 8080 : 80);
    return { url: `http://127.0.0.1:${nginxPort}`, host: cfg.domain, via: 'nginx' };
  }
  const port = Number(cfg.host_port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TunnelError('NO_TARGET', 'This app has no port on this server yet: deploy it once first');
  }
  return { url: `http://${process.env.HEALTH_HOST || '127.0.0.1'}:${port}`, host: null, via: 'port' };
}

function isQuarantined(repo) { return fs.existsSync(path.join(config.REPOS_BASE_PATH, repo, 'quarantined.txt')); }

function kill(repo) {
  const p = procs.get(repo);
  if (!p) return;
  p.stopping = true;
  clearTimeout(p.timer);
  try { p.child.kill('SIGTERM'); } catch { /* already gone */ }
  procs.delete(repo);
}

/** Spawn cloudflared and wait for its public URL (quick) or registered connection (named). */
function launch(repo, state) {
  return new Promise((resolve) => {
    const isNamed = state.mode === 'named';
    let args;
    let spawnOpts = { stdio: ['ignore', 'pipe', 'pipe'] };
    if (isNamed) {
      let plainToken;
      try { plainToken = decrypt(state.token_encrypted); } catch {
        resolve({ ok: false, error: 'Saved tunnel token could not be decrypted; paste a fresh token' });
        return;
      }
      // Pass token via env var (not CLI args) so process listings never expose it.
      args = ['tunnel', '--no-autoupdate', 'run'];
      spawnOpts.env = Object.assign({}, process.env, { TUNNEL_TOKEN: plainToken });
    } else {
      args = ['tunnel', '--no-autoupdate', '--url', state.target.url];
      if (state.target.host) args.push('--http-host-header', state.target.host);
    }
    let child;
    try {
      child = spawn(bin(), args, spawnOpts);
    } catch (err) {
      resolve({ ok: false, error: err.message }); return;
    }
    const entry = { child, timer: null, restarts: (procs.get(repo) || {}).restarts || 0, stopping: false };
    procs.set(repo, entry);
    let done = false;
    let tail = '';
    let seenUrl = false;
    const startedAt = Date.now();
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    const onData = (buf) => {
      const text = buf.toString();
      tail = (tail + text).slice(-2000);
      if (isNamed) {
        if (NAMED_READY_RE.test(text) || NAMED_READY_RE.test(tail)) {
          finish({ ok: true, url: state.public_url || null, pid: child.pid });
        }
      } else {
        const m = URL_RE.exec(text) || URL_RE.exec(tail);
        if (m && !seenUrl) {
          seenUrl = true;
          // Show the address only once it answers (bounded, so starting a tunnel never hangs).
          const left = Math.max(0, Math.min(REACH_TIMEOUT_MS, LAUNCH_DEADLINE_MS - (Date.now() - startedAt)));
          waitUntilReachable(m[0], { timeoutMs: left })
            .then((reachable) => finish({ ok: true, url: m[0], pid: child.pid, reachable }), () => finish({ ok: true, url: m[0], pid: child.pid, reachable: null }));
        }
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => finish({ ok: false, error: err.code === 'ENOENT' ? 'cloudflared is not installed' : err.message }));
    child.on('exit', (code) => {
      finish({ ok: false, error: `cloudflared exited (${code}) before connecting${tail ? `: ${tail.trim().split('\n').pop().slice(0, 200)}` : ''}` });
      onExit(repo, entry, code);
    });
    setTimeout(() => { if (!seenUrl) finish({ ok: false, error: isNamed ? 'cloudflared did not connect within 30 seconds (check your token)' : 'cloudflared did not give an address within 30 seconds' }); }, START_TIMEOUT_MS).unref();
  });
}

/** cloudflared stopped. If nobody asked for that, try again a few times (the address will change). */
function onExit(repo, entry, code) {
  if (entry.stopping || procs.get(repo) !== entry) return;
  procs.delete(repo);
  const state = readState(repo);
  // Only a tunnel that was up gets restarted; a failed start is reported by start() itself.
  if (!state || !state.enabled || state.status !== 'running') return;
  if (entry.restarts >= MAX_RESTARTS) {
    saveState(repo, { ...state, status: 'error', url: null, pid: null, error: `cloudflared stopped (exit ${code}) and did not stay up after ${MAX_RESTARTS} restarts` });
    logger.log(repo, 'ERROR', '-', 'Public tunnel stopped and could not be restarted');
    return;
  }
  const delay = 2000 * (entry.restarts + 1);
  saveState(repo, { ...state, status: 'restarting', url: null, pid: null });
  setTimeout(async () => {
    const s = readState(repo);
    if (!s || !s.enabled) return;
    procs.set(repo, { child: null, timer: null, restarts: entry.restarts + 1, stopping: false });
    await bringUp(repo, s, null).catch(() => {});
  }, delay).unref();
}

async function bringUp(repo, state, user) {
  const r = await launch(repo, state);
  const cur = readState(repo);
  if (!procs.has(repo) || (cur && cur.enabled === false)) {
    kill(repo);
    return cur || { ...state, enabled: false, status: 'stopped' };
  }
  const now = new Date();
  if (!r.ok) {
    kill(repo);
    const failed = { ...state, status: 'error', url: null, pid: null, error: r.error };
    saveState(repo, failed);
    return failed;
  }
  const up = { ...state, status: 'running', url: r.url, pid: r.pid, error: null, url_since: now.toISOString(), reachable: r.reachable === undefined ? null : r.reachable };
  saveState(repo, up);
  const p = procs.get(repo);
  if (p && state.expires_at) {
    const ms = Math.max(0, new Date(state.expires_at).getTime() - Date.now());
    p.timer = setTimeout(() => { stop(repo, { reason: 'Switched off automatically (time limit reached)' }).catch(() => {}); }, ms);
    p.timer.unref();
  }
  audit(user, 'tunnel.url', repo, { url: r.url, mode: state.mode || 'quick' });
  logger.log(repo, 'INFO', '-', `Public tunnel up (${state.mode || 'quick'}): ${r.url || 'connected'}`);
  return up;
}

function normalizePublicUrl(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const trimmed = String(raw).trim();
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try { parsed = new URL(withScheme); } catch {
    throw new TunnelError('INVALID', 'public_url must be a valid https:// hostname or URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new TunnelError('INVALID', 'public_url must use http:// or https://');
  }
  return parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, ''));
}

async function start(repo, { hours, mode = 'quick', token, public_url, user } = {}) {
  checkRepo(repo);
  if (mode !== 'quick' && mode !== 'named') {
    throw new TunnelError('INVALID', 'mode must be "quick" or "named"');
  }
  if (isQuarantined(repo)) throw new TunnelError('QUARANTINED', 'This app is quarantined: release it before making it public');
  const avail = await checkAvailable(true);
  if (!avail.available) throw new TunnelError('UNAVAILABLE', 'cloudflared is not installed on this server');

  const existing = readState(repo) || {};
  const now = new Date();
  let state;

  if (mode === 'named') {
    let tokenEncrypted = existing.token_encrypted || null;
    if (token !== undefined && token !== null && String(token).trim() !== '') {
      const cleanToken = String(token).trim();
      if (/\s/.test(cleanToken) || cleanToken.length < 20 || cleanToken.length > 2048) {
        throw new TunnelError('INVALID', 'Invalid Cloudflare tunnel token format');
      }
      tokenEncrypted = encrypt(cleanToken);
    }
    if (!tokenEncrypted) {
      throw new TunnelError('INVALID', 'A Cloudflare tunnel token is required for a named tunnel');
    }
    const cleanUrl = public_url !== undefined ? normalizePublicUrl(public_url) : (existing.public_url || null);
    let target = null;
    try { target = targetFor(repo); } catch { target = { url: null, host: null, via: 'named' }; }
    kill(repo);
    state = {
      enabled: true, mode: 'named', status: 'starting', url: cleanUrl, public_url: cleanUrl,
      token_encrypted: tokenEncrypted, pid: null, error: null, target: { ...target, via: 'named' },
      started_at: now.toISOString(), expires_at: null, hours: null,
      started_by: user && user.username ? user.username : null,
    };
    saveState(repo, state);
    procs.set(repo, { child: null, timer: null, restarts: 0, stopping: false });
    audit(user, 'tunnel.start', repo, { mode: 'named', public_url: cleanUrl });
  } else {
    const h = hours === undefined ? DEFAULT_HOURS : Number(hours);
    if (!Number.isInteger(h) || h < 1 || h > MAX_HOURS) throw new TunnelError('INVALID', `hours must be a whole number from 1 to ${MAX_HOURS}`);
    const target = targetFor(repo);
    kill(repo);
    state = {
      enabled: true, mode: 'quick', status: 'starting', url: null, pid: null, error: null, target,
      token_encrypted: existing.token_encrypted || null, public_url: existing.public_url || null,
      started_at: now.toISOString(), expires_at: new Date(now.getTime() + h * 3600000).toISOString(), hours: h,
      started_by: user && user.username ? user.username : null,
    };
    saveState(repo, state);
    procs.set(repo, { child: null, timer: null, restarts: 0, stopping: false });
    audit(user, 'tunnel.start', repo, { mode: 'quick', hours: h, via: target.via });
  }

  const result = await bringUp(repo, state, user);
  if (result.status !== 'running') throw new TunnelError('FAILED', result.error || 'The tunnel did not start');
  return status(repo);
}

async function setPublicUrl(repo, { public_url, user } = {}) {
  checkRepo(repo);
  const existing = readState(repo);
  if (!existing || existing.mode !== 'named') {
    throw new TunnelError('INVALID', 'Connect a named tunnel first before saving a public URL');
  }
  const cleanUrl = normalizePublicUrl(public_url);
  if (!cleanUrl) throw new TunnelError('INVALID', 'Enter a valid https:// hostname or URL');
  const next = { ...existing, public_url: cleanUrl, url: existing.status === 'running' ? cleanUrl : existing.url };
  saveState(repo, next);
  audit(user, 'tunnel.url', repo, { mode: 'named', url: cleanUrl });
  return status(repo);
}

async function stop(repo, { user, reason, clear_token = false } = {}) {
  checkRepo(repo);
  const existing = readState(repo);
  if (!clear_token && !procs.has(repo) && (!existing || !existing.enabled)) return status(repo); // nothing to stop
  kill(repo);
  const state = existing || {};
  const next = { ...state, enabled: false, status: 'stopped', url: null, pid: null, stopped_at: new Date().toISOString(), stop_reason: reason || null };
  if (clear_token) {
    next.token_encrypted = null;
    next.public_url = null;
    next.mode = 'quick';
  }
  saveState(repo, next);
  audit(user, 'tunnel.stop', repo, { reason: reason || (clear_token ? 'token cleared' : 'switched off') });
  logger.log(repo, 'INFO', '-', `Public tunnel stopped${reason ? `: ${reason}` : ''}`);
  return status(repo);
}

async function status(repo) {
  checkRepo(repo);
  const avail = await checkAvailable();
  const s = readState(repo) || { enabled: false, status: 'stopped' };
  const cfg = appConfigService.getAppConfig(repo) || {};
  // A tunnel marked running whose process is gone (Sentinel restarted, or the process was killed) is not running.
  const alive = procs.has(repo) && procs.get(repo).child;
  const st = s.status === 'running' && !alive ? 'stopped' : s.status;
  return {
    available: avail.available, version: avail.version,
    mode: s.mode || 'quick', has_token: Boolean(s.token_encrypted), public_url: s.public_url || null,
    local_service_url: cfg.host_port ? `http://${process.env.HEALTH_HOST || '127.0.0.1'}:${cfg.host_port}` : null,
    enabled: !!s.enabled && st !== 'stopped', status: st, url: st === 'running' ? s.url : null,
    // reachable: true = the address answered; false = it was created but did not answer yet (give it a minute); null = not checked
    reachable: st === 'running' && s.reachable !== undefined ? s.reachable : null,
    started_at: s.started_at || null, expires_at: s.expires_at || null, hours: s.hours || DEFAULT_HOURS,
    via: s.target ? s.target.via : null, error: s.error || null, stop_reason: s.stop_reason || null,
    note: NOTE,
    install_help: avail.available ? null : 'Install cloudflared on the server: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ (for example `sudo apt install cloudflared` after adding Cloudflare\'s package repository). Then try again.',
  };
}

/** Public URL of a running tunnel, or null (for the dashboard). */
function publicUrl(repo) {
  const s = readState(repo);
  return s && s.status === 'running' && procs.has(repo) ? s.url : null;
}

/** On Sentinel start: tunnels that were on come back, unless a quick tunnel's time is up. */
async function startAll() {
  let repos = [];
  try { repos = fs.readdirSync(config.REPOS_BASE_PATH); } catch { return; }
  for (const repo of repos) {
    if (!validateRepoName(repo)) continue;
    const s = readState(repo);
    if (!s || !s.enabled) continue;
    if (s.mode === 'named') {
      try { await start(repo, { mode: 'named', user: null }); } catch (err) {
        logger.log(repo, 'WARN', '-', `Named tunnel could not be restarted: ${err.message}`);
      }
      continue;
    }
    const hoursLeft = (new Date(s.expires_at).getTime() - Date.now()) / 3600000;
    if (!(hoursLeft > 0)) { await stop(repo, { reason: 'Time limit reached while Sentinel was off' }).catch(() => {}); continue; }
    try { await start(repo, { mode: 'quick', hours: Math.max(1, Math.ceil(hoursLeft)), user: null }); } catch (err) {
      logger.log(repo, 'WARN', '-', `Public tunnel could not be restarted: ${err.message}`);
    }
  }
}

function stopAllForShutdown() { for (const repo of [...procs.keys()]) kill(repo); }

module.exports = { TunnelError, start, stop, setPublicUrl, status, publicUrl, startAll, stopAllForShutdown, checkAvailable, waitUntilReachable, NOTE, URL_RE };
