// Cloudflare: one tunnel for the whole server, one wildcard DNS record, and a route per app.
//
//   connect({ token, baseDomain })   verify the API token, find the zone, create the tunnel and the wildcard record,
//                                    start the tunnel, push the routes
//   syncRoutes()                     push the current apps and previews to the tunnel (<app>.<base> -> its port)
//   status() / disconnect()
//
// Why this design: no open ports, no certificates to issue (Cloudflare terminates HTTPS), and no per-app setup. The
// token only needs "Account: Cloudflare Tunnel: Edit" and "Zone: DNS: Edit" for the one zone.
//
// Nothing is overwritten that Sentinel did not create: an existing DNS record for the wildcard name that points
// elsewhere stops the setup with a clear message instead of being replaced.

const crypto = require('crypto');
const os = require('os');
const config = require('../config');
const settingsService = require('./settingsService');
const appConfigService = require('./appConfigService');
const nodeTunnel = require('./nodeTunnel');
const logger = require('./loggerService');

class CloudflareError extends Error {
  constructor(code, message) { super(message); this.name = 'CloudflareError'; this.code = code; } // INVALID | AUTH | API | CONFLICT | NOT_CONNECTED
}

const apiBase = () => (process.env.CLOUDFLARE_API_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
const CFG_KEY = 'cloudflare';
const readCfg = () => settingsService.getJson(CFG_KEY, null);
const saveCfg = (c) => settingsService.setJson(CFG_KEY, c);

async function cf(method, path, { token, body, query } = {}) {
  const qs = query ? `?${new URLSearchParams(query).toString()}` : '';
  let res;
  try {
    res = await fetch(`${apiBase()}${path}${qs}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    throw new CloudflareError('API', `Could not reach Cloudflare: ${err.message}`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.success === false) {
    const msg = data && data.errors && data.errors[0] && data.errors[0].message ? data.errors[0].message : `HTTP ${res.status}`;
    const err = new CloudflareError(res.status === 401 || res.status === 403 ? 'AUTH' : 'API', `Cloudflare: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return data.result;
}

const apiToken = () => settingsService.getSecret('cloudflare_token');
function needToken() {
  const t = apiToken();
  if (!t || !readCfg()) throw new CloudflareError('NOT_CONNECTED', 'Cloudflare is not connected');
  return t;
}

function isConnected() {
  const cfg = readCfg();
  return !!(cfg && cfg.tunnel_id && settingsService.get('cloudflare_tunnel_token'));
}

function tunnelHostname() {
  const cfg = readCfg();
  return cfg && cfg.tunnel_id ? `${cfg.tunnel_id}.cfargotunnel.com` : null;
}

/** The zone that holds `domain`: the domain itself or its closest parent that is a zone on this account. */
async function findZone(token, domain) {
  const labels = domain.split('.');
  for (let i = 0; i <= labels.length - 2; i++) {
    const candidate = labels.slice(i).join('.');
    const zones = await cf('GET', '/zones', { token, query: { name: candidate, status: 'active' } });
    if (Array.isArray(zones) && zones.length) return zones[0];
  }
  return null;
}

async function ensureTunnel(token, cfg) {
  if (cfg.tunnel_id) {
    try { await cf('GET', `/accounts/${cfg.account_id}/cfd_tunnel/${cfg.tunnel_id}`, { token }); return cfg; } catch (err) {
      if (err.status !== 404) throw err; // gone on Cloudflare's side: create a new one below
    }
  }
  const name = `sentinel-${os.hostname().replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 30)}-${crypto.randomBytes(3).toString('hex')}`;
  const tunnel = await cf('POST', `/accounts/${cfg.account_id}/cfd_tunnel`, { token, body: { name, config_src: 'cloudflare' } });
  const tunnelToken = await cf('GET', `/accounts/${cfg.account_id}/cfd_tunnel/${tunnel.id}/token`, { token });
  // the tunnel token is a secret: stored encrypted only
  settingsService.setSecret('cloudflare_tunnel_token', typeof tunnelToken === 'string' ? tunnelToken : String(tunnelToken));
  return { ...cfg, tunnel_id: tunnel.id, tunnel_name: tunnel.name || name };
}

async function ensureWildcardDns(token, cfg, base) {
  const name = `*.${base}`;
  const target = `${cfg.tunnel_id}.cfargotunnel.com`;
  const existing = await cf('GET', `/zones/${cfg.zone_id}/dns_records`, { token, query: { name } });
  const record = Array.isArray(existing) ? existing[0] : null;
  if (record) {
    if (record.type === 'CNAME' && record.content === target) return { ...cfg, dns_record_id: record.id };
    if (record.id !== cfg.dns_record_id) {
      throw new CloudflareError('CONFLICT', `A DNS record for ${name} already exists (${record.type} ${record.content}). Remove it or pick another base domain; Sentinel will not overwrite it.`);
    }
    await cf('PUT', `/zones/${cfg.zone_id}/dns_records/${record.id}`, { token, body: { type: 'CNAME', name, content: target, proxied: true, ttl: 1 } });
    return { ...cfg, dns_record_id: record.id };
  }
  const created = await cf('POST', `/zones/${cfg.zone_id}/dns_records`, {
    token, body: { type: 'CNAME', name, content: target, proxied: true, ttl: 1, comment: 'Managed by Sentinel' },
  });
  return { ...cfg, dns_record_id: created.id };
}

/** Set everything up. Safe to run again: each step reuses what already exists. */
async function connect({ token, baseDomain }) {
  const base = settingsService.cleanDomain(baseDomain);
  if (!base) throw new CloudflareError('INVALID', 'Enter your domain like mycompany.com');
  if (process.env.BASE_DOMAIN && settingsService.cleanDomain(process.env.BASE_DOMAIN) !== base) {
    throw new CloudflareError('CONFLICT', 'BASE_DOMAIN is set in the server environment; change it there');
  }
  if (!token || typeof token !== 'string' || token.length < 20 || /\s/.test(token)) throw new CloudflareError('INVALID', 'That does not look like a Cloudflare API token');

  const verified = await cf('GET', '/user/tokens/verify', { token });
  if (!verified || verified.status !== 'active') throw new CloudflareError('AUTH', 'That Cloudflare API token is not active');
  const zone = await findZone(token, base);
  if (!zone) throw new CloudflareError('INVALID', `${base} is not an active zone on this Cloudflare account. Add the domain to Cloudflare first (or buy it there), then try again.`);

  const previous = readCfg() || {};
  let cfg = { ...previous, zone_id: zone.id, zone_name: zone.name, account_id: zone.account && zone.account.id };
  if (!cfg.account_id) throw new CloudflareError('API', 'Cloudflare did not say which account owns that zone');
  if (previous.zone_id && previous.zone_id !== zone.id) { delete cfg.dns_record_id; }

  // Check for a clashing wildcard record BEFORE creating anything, so a refusal leaves no orphan tunnel behind.
  const existing = await cf('GET', `/zones/${cfg.zone_id}/dns_records`, { token, query: { name: `*.${base}` } });
  const clash = Array.isArray(existing) ? existing[0] : null;
  const ours = clash && typeof clash.comment === 'string' && clash.comment.includes('Managed by Sentinel');
  if (ours) cfg.dns_record_id = clash.id; // left behind by an earlier setup of ours: adopt it instead of refusing
  if (clash && !ours && clash.id !== previous.dns_record_id) {
    throw new CloudflareError('CONFLICT', `A DNS record for *.${base} already exists (${clash.type} ${clash.content}). Remove it or pick another base domain; Sentinel will not overwrite it.`);
  }

  settingsService.setSecret('cloudflare_token', token);
  cfg = await ensureTunnel(token, cfg);
  cfg = await ensureWildcardDns(token, cfg, base);
  cfg.connected_at = previous.connected_at || new Date().toISOString();
  saveCfg(cfg);
  settingsService.set('base_domain', base);

  startTunnel();
  await syncRoutes();
  return status();
}

function startTunnel() {
  const tunnelToken = settingsService.getSecret('cloudflare_tunnel_token');
  if (tunnelToken) nodeTunnel.start(tunnelToken);
}

// ---- routes -----------------------------------------------------------------------------------------------------

/** Every hostname we serve and where it goes. The last rule (404) is required by Cloudflare. */
function buildIngress() {
  const base = settingsService.baseDomain();
  const upstream = process.env.APP_UPSTREAM_HOST || process.env.HEALTH_HOST || 'localhost';
  const rules = new Map();
  if (base) rules.set(`sentinel.${base}`, `http://localhost:${config.PORT}`);
  const domainService = require('./domainService');
  // Docker install: nginx inside the container routes by hostname and does the canary traffic split
  const viaNginx = domainService.internalNginx() ? `http://localhost:${process.env.NGINX_LISTEN_PORT || 8080}` : null;
  for (const app of appConfigService.getAllAppConfigs()) {
    if (app.host_port) {
      for (const h of domainService.routedDomains(app)) if (!rules.has(h)) rules.set(h, viaNginx || `http://${upstream}:${app.host_port}`);
    }
    for (const p of Object.values(app.previews || {})) {
      if (p && p.domain && p.host_port && !rules.has(p.domain.toLowerCase())) rules.set(p.domain.toLowerCase(), viaNginx || `http://${upstream}:${p.host_port}`);
    }
  }
  const ingress = [...rules.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([hostname, service]) => ({ hostname, service }));
  ingress.push({ service: 'http_status:404' });
  return ingress;
}

let chain = Promise.resolve();
let lastHash = null;

/** Push the routes. Calls are queued so two deploys finishing together cannot overwrite each other with stale data. */
function syncRoutes({ force = false } = {}) {
  const run = async () => {
    if (!isConnected()) return { synced: false, reason: 'not connected' };
    const cfg = readCfg();
    const token = needToken();
    const ingress = buildIngress();
    const hash = crypto.createHash('sha256').update(JSON.stringify(ingress)).digest('hex');
    if (!force && hash === lastHash) return { synced: false, reason: 'unchanged', hostnames: ingress.length - 1 };
    try {
      await cf('PUT', `/accounts/${cfg.account_id}/cfd_tunnel/${cfg.tunnel_id}/configurations`, { token, body: { config: { ingress } } });
      lastHash = hash;
      saveCfg({ ...readCfg(), last_sync_at: new Date().toISOString(), last_sync_error: null, hostnames: ingress.filter((r) => r.hostname).map((r) => r.hostname) });
      return { synced: true, hostnames: ingress.length - 1 };
    } catch (err) {
      saveCfg({ ...readCfg(), last_sync_error: err.message });
      throw err;
    }
  };
  const next = chain.then(run, run);
  chain = next.catch(() => {});
  return next;
}

function status() {
  const cfg = readCfg();
  const base = settingsService.baseDomain();
  return {
    base_domain: base || null,
    connected: isConnected(),
    zone: cfg ? cfg.zone_name : null,
    tunnel_id: cfg ? cfg.tunnel_id || null : null,
    tunnel_hostname: tunnelHostname(),
    wildcard_dns: !!(cfg && cfg.dns_record_id),
    dashboard_url: base && isConnected() ? `https://sentinel.${base}` : null,
    hostnames: cfg && cfg.hostnames ? cfg.hostnames : [],
    last_sync_at: cfg ? cfg.last_sync_at || null : null,
    last_sync_error: cfg ? cfg.last_sync_error || null : null,
    node_tunnel: nodeTunnel.status(),
  };
}

/** Stop the tunnel and forget the credentials. With cleanup, also remove the DNS record and tunnel we created. */
async function disconnect({ cleanup = false } = {}) {
  const cfg = readCfg();
  nodeTunnel.stop();
  if (cleanup && cfg) {
    const token = apiToken();
    if (token) {
      try { if (cfg.dns_record_id) await cf('DELETE', `/zones/${cfg.zone_id}/dns_records/${cfg.dns_record_id}`, { token }); } catch (e) { logger.log('cloudflare', 'WARN', '-', `DNS record not removed: ${e.message}`); }
      try { if (cfg.tunnel_id) await cf('DELETE', `/accounts/${cfg.account_id}/cfd_tunnel/${cfg.tunnel_id}`, { token, query: { cascade: 'true' } }); } catch (e) { logger.log('cloudflare', 'WARN', '-', `Tunnel not removed: ${e.message}`); }
    }
  }
  for (const k of [CFG_KEY, 'cloudflare_token', 'cloudflare_tunnel_token']) settingsService.del(k);
  lastHash = null;
  return status();
}

/** On server start: bring the tunnel back and refresh the routes. */
async function startOnBoot() {
  if (!isConnected()) return;
  startTunnel();
  try { await syncRoutes({ force: true }); } catch (err) { logger.log('cloudflare', 'WARN', '-', `Routes not refreshed at start: ${err.message}`); }
}

module.exports = {
  CloudflareError, connect, syncRoutes, status, disconnect, startOnBoot, isConnected, tunnelHostname, buildIngress,
  _resetForTests: () => { chain = Promise.resolve(); lastHash = null; },
};
