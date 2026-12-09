// Domains of an app: its automatic address (<app>.<base domain>) and custom domains a member adds.
//
// Rules (the old domains API had none of them):
//   - a domain is a plain hostname (no wildcard, no port) and belongs to ONE app on this server
//   - the dashboard host (sentinel.<base domain>) and the base domain itself are reserved
//   - a custom domain is only routed after its owner is proven: a TXT record "_sentinel.<domain>" holding a code only
//     this server can produce. A domain inside the base domain's own Cloudflare zone is trusted without it.
//   - routing is applied in the background and its result is reported, never hidden (no "|| true")

const crypto = require('crypto');
const dns = require('dns').promises;
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const config = require('../config');
const settingsService = require('./settingsService');
const appConfigService = require('./appConfigService');
const logger = require('./loggerService');

class DomainError extends Error {
  constructor(code, message) { super(message); this.name = 'DomainError'; this.code = code; } // INVALID | CONFLICT | NOT_FOUND | UNVERIFIED
}

let resolver = { resolveTxt: (name) => dns.resolveTxt(name) }; // tests replace it
function setResolver(r) { resolver = r || { resolveTxt: (name) => dns.resolveTxt(name) }; }

function reserved() {
  const base = settingsService.baseDomain();
  return base ? [base, `sentinel.${base}`] : [];
}

function cleanForAdd(raw) {
  const d = settingsService.cleanDomain(raw);
  if (!d) throw new DomainError('INVALID', 'Enter a domain like shop.example.com (no wildcard, no port, no https://)');
  if (reserved().includes(d)) throw new DomainError('CONFLICT', 'That name is reserved for Sentinel itself');
  return d;
}

/** The app that already uses this domain (its automatic address or a custom one), or null. */
function ownerOf(domain) {
  for (const app of appConfigService.getAllAppConfigs()) {
    if (app.domain && app.domain.toLowerCase() === domain) return app.repo_name;
    if (Object.keys(app.custom_domains || {}).some((d) => d.toLowerCase() === domain)) return app.repo_name;
    for (const p of Object.values(app.previews || {})) if (p && p.domain && p.domain.toLowerCase() === domain) return app.repo_name;
  }
  return null;
}

function insideZone(domain) {
  const base = settingsService.baseDomain();
  return !!base && (domain === base || domain.endsWith(`.${base}`));
}

function zoneTrusted(domain) {
  try { return insideZone(domain) && require('./cloudflareService').isConnected(); } catch { return false; }
}

/** The TXT record that proves ownership of `domain` for `repoName`. */
function challenge(repoName, domain) {
  let key = settingsService.getSecret('domain_challenge_key');
  if (!key) { key = crypto.randomBytes(32).toString('hex'); settingsService.setSecret('domain_challenge_key', key); }
  const code = crypto.createHmac('sha256', key).update(`${repoName}|${domain}`).digest('hex').slice(0, 32);
  return { type: 'TXT', name: `_sentinel.${domain}`, value: `sentinel-verify=${code}` };
}

function list(repoName) {
  const app = appConfigService.getAppConfig(repoName);
  if (!app) throw new DomainError('NOT_FOUND', 'App not found');
  const out = [];
  if (app.domain) out.push({ domain: app.domain, kind: 'automatic', verified: true, ssl: !!app.ssl });
  for (const [domain, info] of Object.entries(app.custom_domains || {})) {
    const verified = !!info.verified;
    out.push({
      id: domain, domain, kind: 'custom', verified, ssl_enabled: !!info.ssl, created_at: info.created_at,
      challenge: verified ? null : challenge(repoName, domain),
      points_to: routingTarget(),
    });
  }
  return out;
}

/** Where a custom domain's DNS must point once verified (shown to the user). */
function routingTarget() {
  try {
    const t = require('./cloudflareService').tunnelHostname();
    if (t) return { type: 'CNAME', value: t };
  } catch { /* not connected */ }
  return null;
}

function add(repoName, rawDomain) {
  const domain = cleanForAdd(rawDomain);
  const app = appConfigService.getAppConfig(repoName);
  if (!app) throw new DomainError('NOT_FOUND', 'App not found');
  const owner = ownerOf(domain);
  if (owner && owner !== repoName) throw new DomainError('CONFLICT', 'That domain is already used by another app');
  const custom = { ...(app.custom_domains || {}) };
  if (custom[domain]) throw new DomainError('CONFLICT', 'Domain already added');
  custom[domain] = { ssl: false, verified: zoneTrusted(domain), created_at: new Date().toISOString() };
  appConfigService.updateAppConfig(repoName, { custom_domains: custom });
  if (custom[domain].verified) applyRouting(repoName);
  return list(repoName).find((d) => d.domain === domain);
}

/** Check the DNS proof. Resolves to the domain entry; throws UNVERIFIED with what to publish if it is not there yet. */
async function verify(repoName, rawDomain) {
  const domain = settingsService.cleanDomain(rawDomain);
  const app = appConfigService.getAppConfig(repoName);
  if (!domain || !app || !(app.custom_domains || {})[domain]) throw new DomainError('NOT_FOUND', 'Domain not found on this app');
  if (app.custom_domains[domain].verified) return list(repoName).find((d) => d.domain === domain);
  const want = challenge(repoName, domain);
  let records = [];
  try { records = (await resolver.resolveTxt(want.name)).map((parts) => parts.join('')); } catch { records = []; }
  if (!records.includes(want.value)) {
    throw new DomainError('UNVERIFIED', `Not verified yet: publish a TXT record named ${want.name} with the value ${want.value}, wait a minute and try again`);
  }
  const custom = { ...app.custom_domains, [domain]: { ...app.custom_domains[domain], verified: true, verified_at: new Date().toISOString() } };
  appConfigService.updateAppConfig(repoName, { custom_domains: custom });
  applyRouting(repoName);
  return list(repoName).find((d) => d.domain === domain);
}

function remove(repoName, rawDomain) {
  const domain = settingsService.cleanDomain(rawDomain) || String(rawDomain);
  const app = appConfigService.getAppConfig(repoName);
  if (!app || !(app.custom_domains || {})[domain]) throw new DomainError('NOT_FOUND', 'Custom domain not found');
  const custom = { ...app.custom_domains };
  delete custom[domain];
  appConfigService.updateAppConfig(repoName, { custom_domains: custom });
  applyRouting(repoName);
}

/** Domains that are really routed: the automatic one and the verified custom ones. */
function routedDomains(app) {
  const out = [];
  if (app.domain) out.push(app.domain.toLowerCase());
  for (const [d, info] of Object.entries(app.custom_domains || {})) if (info && info.verified) out.push(d.toLowerCase());
  return out;
}

function routingMode() {
  if (process.env.ROUTING_MODE) return process.env.ROUTING_MODE;
  try { if (require('./cloudflareService').isConnected()) return 'tunnel'; } catch { /* not connected */ }
  return settingsService.baseDomain() ? 'nginx' : 'none';
}

/**
 * The address GitHub can reach this server at, or null. With Cloudflare connected it is https://sentinel.<base>; otherwise
 * PUBLIC_URL (set by the operator when the server is reachable some other way). localhost is never public.
 */
function publicUrl() {
  const base = settingsService.baseDomain();
  try { if (base && require('./cloudflareService').isConnected()) return `https://sentinel.${base}`; } catch { /* not connected */ }
  const env = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^\s/]+\.[^\s/]+/.test(env) && !/^https?:\/\/(localhost|127\.|\[::1\])/.test(env) ? env : null;
}

function webhookUrl() {
  const u = publicUrl();
  return u ? `${u}/webhook` : null;
}

/** nginx inside the Docker image (INTERNAL_NGINX=1) sits between the tunnel and the apps, so canary and blue-green work there too. */
function internalNginx() { return process.env.INTERNAL_NGINX === '1'; }

function writeNginx(repoName, domain, { port, main = true } = {}) {
  const app = appConfigService.getAppConfig(repoName);
  if (!app || !(port || app.host_port)) return Promise.resolve();
  const extra = (app.custom_domains ? Object.entries(app.custom_domains).filter(([, i]) => i && i.verified).map(([d]) => d) : []).join(',');
  return new Promise((resolve) => {
    execFile('bash', ['./nginx-config.sh', repoName, String(port || app.host_port), domain || '', domain && main ? 'main' : ''], {
      cwd: config.SCRIPTS_PATH, timeout: 60000,
      env: { ...process.env, REPOS_DIR: config.REPOS_BASE_PATH, CUSTOM_DOMAINS: extra, BASE_DOMAIN: settingsService.baseDomain() },
    }, (err, stdout, stderr) => {
      if (err) logger.log(repoName, 'WARN', '-', `nginx could not be updated: ${String(stderr || err.message).trim().split('\n').pop()}`);
      else logger.log(repoName, 'INFO', '-', 'nginx updated for the app\'s domains');
      resolve();
    });
  });
}

/** Apply the app's current domains to whatever serves them. Runs in the background; failures are logged. */
async function applyRouting(repoName) {
  const mode = routingMode();
  const app = appConfigService.getAppConfig(repoName);
  if (mode === 'tunnel') {
    if (internalNginx()) {
      if (app && app.domain) await writeNginx(repoName, app.domain.toLowerCase());
      if (app && app.previews) {
        for (const p of Object.values(app.previews)) {
          if (p && p.domain && p.host_port) {
            await writeNginx(repoName, String(p.domain).toLowerCase(), { port: p.host_port, main: false });
          }
        }
      }
    }
    return require('./cloudflareService').syncRoutes()
      .catch((err) => logger.log(repoName, 'WARN', '-', `Could not update the Cloudflare routes: ${err.message}`));
  }
  if (mode !== 'nginx') return undefined;
  const domain = app && app.domain ? app.domain.toLowerCase() : '';
  await writeNginx(repoName, domain);
  if (app && app.ssl && domain) {
    const extra = (app.custom_domains ? Object.entries(app.custom_domains).filter(([, i]) => i && i.verified).map(([d]) => d) : []);
    await new Promise((resolve) => {
      execFile('bash', ['./provision-ssl.sh', domain, ...extra], { cwd: config.SCRIPTS_PATH, timeout: 60000 }, () => resolve());
    });
  }
  return undefined;
}

function removePreviewRouting(repoName, domain) {
  if (domain) {
    const avail = nginxConfPath(domain);
    const enabledDir = process.env.NGINX_SITES_ENABLED || '/etc/nginx/sites-enabled';
    const enabled = path.join(enabledDir, path.basename(avail));
    try { fs.rmSync(avail, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(enabled, { force: true }); } catch { /* ignore */ }
    const reloadCmd = process.env.NGINX_RELOAD_CMD || 'nginx -s reload 2>/dev/null || systemctl reload nginx 2>/dev/null || true';
    require('child_process').exec(reloadCmd, () => {});
  }
  return applyRouting(repoName);
}

/** Where nginx-config.sh keeps the server block of a domain (same naming as the script). */
function nginxConfPath(domain) {
  const dir = process.env.NGINX_SITES_AVAILABLE || '/etc/nginx/sites-available';
  return path.join(dir, `sentinel-${String(domain).replace(/[^a-zA-Z0-9-]/g, '-')}.conf`);
}

/**
 * Docker install only: apps deployed before nginx was added to the image (or whose block was lost) have no server block, and the
 * tunnel now points at nginx. Create the MISSING blocks at start. A block that exists is never touched, so a canary that is
 * running keeps its traffic split. Resolves with the list of domains that were created.
 */
async function reconcileNginx() {
  if (!internalNginx() || routingMode() !== 'tunnel') return [];
  const made = [];
  for (const app of appConfigService.getAllAppConfigs()) {
    if (app.domain && app.host_port && !fs.existsSync(nginxConfPath(app.domain.toLowerCase()))) {
      await writeNginx(app.repo_name, app.domain.toLowerCase());
      made.push(app.domain.toLowerCase());
    }
    for (const p of Object.values(app.previews || {})) {
      if (p && p.domain && p.host_port && !fs.existsSync(nginxConfPath(p.domain.toLowerCase()))) {
        await writeNginx(app.repo_name, p.domain.toLowerCase(), { port: p.host_port, main: false });
        made.push(p.domain.toLowerCase());
      }
    }
  }
  return made;
}

module.exports = {
  reconcileNginx, nginxConfPath, internalNginx, DomainError, setResolver, add, list, verify, remove, challenge, ownerOf, routedDomains, routingMode, applyRouting, publicUrl, webhookUrl,
  insideZone, reserved, cleanForAdd, scriptsDir: () => path.resolve(config.SCRIPTS_PATH),
};
