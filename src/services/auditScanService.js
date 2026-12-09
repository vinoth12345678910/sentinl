// Security audit scan (docs/ROADMAP_ROUND2.md, step 9), in the spirit of AWS Trusted Advisor / Security Hub.
//
// One button checks the server and every app against a checklist and gives a score out of 100 with a fix for each
// failed check. Read-only: it never changes anything. Owner only (node.view).
//
// Each check returns { id, category, title, severity: high|medium|low, status: pass|warn|fail|skip, detail, fix,
// app? }. Score = weight of passed checks / weight of checks that ran (skip = could not run, e.g. Docker missing),
// with warn counting half. Weights: high 10, medium 5, low 2.
//
// History: audit_scans (last 50 scans).

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const config = require('../config');
const { getDb } = require('../db');
const auditLogService = require('./auditLogService');

const WEIGHT = { high: 10, medium: 5, low: 2 };
const KEEP = 50;
const env = (k) => (process.env[k] === undefined ? '' : String(process.env[k]));
const dockerBin = () => env('DOCKER_BIN') || 'docker';

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '') }));
  });
}
const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };

function check(id, category, severity, title, status, detail, fix, app) {
  return { id, category, severity, title, status, detail, fix: status === 'pass' ? null : fix, app: app || null };
}

// ---- platform checks ---------------------------------------------------------------------------------------------

function platformChecks() {
  const out = [];
  const keys = safe(() => require('./keyService').list(), null);
  if (keys) {
    out.push(check('keys.rotation', 'Keys', 'high', 'Master key rotated in the last 90 days',
      keys.rotation_due ? 'fail' : 'pass',
      `Active key v${keys.active_version} is ${keys.active_age_days} days old.`,
      'Admin > Keys > Rotate master key. It takes a second and nothing needs a redeploy.'));
    out.push(check('keys.legacy', 'Keys', 'medium', 'Every secret has its own data key (envelope encryption)',
      keys.legacy_secrets ? 'warn' : 'pass',
      keys.legacy_secrets ? `${keys.legacy_secrets} secret(s) still use the old single-key format.` : 'All stored secrets use envelope encryption.',
      'Rotate the master key once: old-format secrets are moved to one data key per secret.'));
    const ring = safe(() => require('./encryption').keyringInfo().file, null);
    let mode = null;
    if (ring) mode = safe(() => fs.statSync(ring).mode & 0o777, null);
    out.push(check('keys.file', 'Keys', 'high', 'Keyring file readable only by Sentinel',
      mode === null || process.platform === 'win32' ? 'skip' : (mode & 0o077 ? 'fail' : 'pass'),
      mode === null ? 'Keyring not found.' : `${ring} has mode ${mode.toString(8)}.`,
      `chmod 600 ${ring}`));
  }

  const apiKey = env('SENTINEL_API_KEY');
  out.push(check('auth.apikey', 'Access', 'high', 'Pipeline API key is long and random',
    apiKey.length >= 32 ? 'pass' : 'fail', `SENTINEL_API_KEY is ${apiKey.length} characters.`,
    'Set SENTINEL_API_KEY to at least 32 random characters, e.g. `openssl rand -hex 32`, then restart Sentinel.'));
  const jwtOk = env('JWT_ACCESS_SECRET').length >= 32 && env('JWT_REFRESH_SECRET').length >= 32;
  out.push(check('auth.jwt', 'Access', 'medium', 'Sign-in secrets are fixed (sessions survive a restart)',
    jwtOk ? 'pass' : 'warn',
    jwtOk ? 'JWT_ACCESS_SECRET and JWT_REFRESH_SECRET are set.' : 'Without them, a random secret is made on each start and everyone is signed out on every restart.',
    'Set JWT_ACCESS_SECRET and JWT_REFRESH_SECRET to 64 random characters each (`openssl rand -hex 32`).'));
  out.push(check('auth.signup', 'Access', 'high', 'Sign-up is by invite only',
    env('OPEN_SIGNUP') === '1' ? 'fail' : 'pass',
    env('OPEN_SIGNUP') === '1' ? 'OPEN_SIGNUP=1: anyone who can reach Sentinel can create an account.' : 'New people need an invite link.',
    'Remove OPEN_SIGNUP from the environment and invite people from Admin > Members.'));

  const db = getDb();
  const owners = safe(() => db.prepare("SELECT COUNT(*) AS c FROM users WHERE role IN ('owner','admin')").get().c, 0);
  out.push(check('access.owners', 'Access', 'medium', 'Few people have full control (owners)',
    owners <= 2 ? 'pass' : owners <= 4 ? 'warn' : 'fail', `${owners} owner(s).`,
    'Admin > Members: make people who only deploy Developers, and people who only look Viewers.'));
  const ownerInvites = safe(() => db.prepare("SELECT COUNT(*) AS c FROM invites WHERE role = 'owner' AND used_at IS NULL AND revoked_at IS NULL AND expires_at > datetime('now')").get().c, 0);
  out.push(check('access.invites', 'Access', 'low', 'No open invite links that create owners',
    ownerInvites ? 'warn' : 'pass', `${ownerInvites} open owner invite(s).`,
    'Admin > Members > Invites: revoke owner invites you no longer need.'));

  const chainOn = env('AUDIT_CHAIN') === '1' && env('AUDIT_CHAIN_KEY').length >= 16;
  out.push(check('trail.chain', 'Activity trail', 'medium', 'Activity trail is tamper-evident',
    chainOn ? 'pass' : 'warn', chainOn ? 'AUDIT_CHAIN=1: every entry is chained to the previous one.' : 'Entries can be edited or deleted without anyone noticing.',
    'Set AUDIT_CHAIN=1 and AUDIT_CHAIN_KEY (32+ random characters), then restart.'));
  if (chainOn) {
    const v = safe(() => require('./auditChain').verifyChain(), null);
    out.push(check('trail.intact', 'Activity trail', 'high', 'Activity trail has not been tampered with',
      !v ? 'skip' : v.intact ? 'pass' : 'fail',
      !v ? 'Could not verify.' : v.intact ? `${v.checked} entries verified.` : `Broken at entry #${v.first_broken_id}: ${v.reason}.`,
      'Treat this as an incident: compare with a backup of the database and find who had access to the server.'));
  }

  const guard = (env('GUARD_MODE') || 'warn').toLowerCase();
  out.push(check('guard.mode', 'Deploys', 'high', 'Pre-flight Guard blocks leaked secrets',
    guard === 'block' ? 'pass' : guard === 'off' ? 'fail' : 'warn',
    `GUARD_MODE=${guard}.`, 'Set GUARD_MODE=block so a commit with a leaked secret never deploys.'));
  out.push(check('guard.cve', 'Deploys', 'low', 'Dependencies are checked for known vulnerabilities',
    env('GUARD_CVE') === '1' ? 'pass' : 'warn', env('GUARD_CVE') === '1' ? 'CVE Gate is on.' : 'CVE Gate is off.',
    'Set GUARD_CVE=1.'));

  // Per-app alert channels live in repos/<app>/alerts.json (alertService).
  const anyAppAlert = () => safe(() => fs.readdirSync(config.REPOS_BASE_PATH).some((d) => {
    const a = safe(() => JSON.parse(fs.readFileSync(path.join(config.REPOS_BASE_PATH, d, 'alerts.json'), 'utf8')), null);
    return !!(a && (a.slack_url || a.discord_url));
  }), false);
  const alerts = !!env('ALERT_WEBHOOK_URL') || anyAppAlert();
  out.push(check('ops.alerts', 'Operations', 'medium', 'Someone is told when an app crashes',
    alerts ? 'pass' : 'fail', alerts ? 'An alert channel is configured.' : 'No Slack / Discord alert channel anywhere.',
    'App page > Alerts: add a Slack or Discord webhook (or set ALERT_WEBHOOK_URL for all apps).'));

  const backupDir = env('SENTINEL_BACKUP_DIR') || path.join(config.DATA_PATH, 'backups');
  const newest = safe(() => Math.max(...fs.readdirSync(backupDir).map((f) => fs.statSync(path.join(backupDir, f)).mtimeMs)), -Infinity);
  const ageDays = Number.isFinite(newest) ? Math.floor((Date.now() - newest) / 86400000) : null;
  out.push(check('ops.backup', 'Operations', 'high', 'Database and keyring backed up in the last 7 days',
    ageDays !== null && ageDays <= 7 ? 'pass' : 'fail',
    ageDays === null ? `No backups in ${backupDir}.` : `Newest backup is ${ageDays} day(s) old.`,
    `Add a daily cron job: sqlite3 ${path.join(config.DATA_PATH, 'sentinel.db')} ".backup ${backupDir}/sentinel-$(date +%F).db" && cp ${path.join(config.DATA_PATH, 'keyring.json')} ${backupDir}/ — and copy the folder off the server.`));
  return out;
}

// ---- app checks ------------------------------------------------------------------------------------------------------

function latestPreflight(repo) {
  const dir = path.join(config.REPOS_BASE_PATH, repo, 'preflight');
  const files = safe(() => fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })), []);
  if (!files.length) return null;
  files.sort((a, b) => b.t - a.t);
  return safe(() => JSON.parse(fs.readFileSync(path.join(dir, files[0].f), 'utf8')), null);
}

async function appChecks() {
  const out = [];
  const apps = safe(() => getDb().prepare('SELECT repo_name, domain, ssl, host_port FROM app_configs ORDER BY repo_name').all(), []);
  for (const a of apps) {
    const repo = a.repo_name;
    if (a.domain) {
      out.push(check('app.https', 'Apps', 'high', 'Served over HTTPS', a.ssl ? 'pass' : 'fail',
        a.ssl ? `${a.domain} has a certificate.` : `${a.domain} is served over plain HTTP.`,
        'Redeploy with SSL, or run scripts/provision-ssl.sh for this app.', repo));
    }
    const pf = latestPreflight(repo);
    if (pf) {
      const warn = (pf.warnings || []);
      const envFile = warn.some((w) => /env-file/.test(w.rule || ''));
      out.push(check('app.guard', 'Apps', 'medium', 'Last Pre-flight Guard scan is clean',
        (pf.blocking || []).length ? 'fail' : warn.length ? 'warn' : 'pass',
        `${(pf.blocking || []).length} blocking, ${warn.length} warnings in the last scan.`,
        'App page > Pre-flight: fix the findings, then redeploy.', repo));
      if (envFile) {
        out.push(check('app.envfile', 'Apps', 'high', 'No .env file committed to the repository', 'fail',
          'The repository contains a committed .env file.', 'Remove it from git (and rotate what was in it); keep values in Sentinel > Environment.', repo));
      }
    }
    const tunnel = safe(() => JSON.parse(fs.readFileSync(path.join(config.REPOS_BASE_PATH, repo, 'tunnel.json'), 'utf8')), null);
    if (tunnel && tunnel.enabled && tunnel.status === 'running') {
      out.push(check('app.tunnel', 'Apps', 'low', 'Not exposed through a temporary public tunnel', 'warn',
        `Public at ${tunnel.url} until ${tunnel.expires_at}.`, 'App page > Public URL > Switch off when the demo is over.', repo));
    }
    if (fs.existsSync(path.join(config.REPOS_BASE_PATH, repo, 'quarantined.txt'))) {
      out.push(check('app.quarantine', 'Apps', 'high', 'Not under quarantine', 'warn', 'This app is quarantined (suspected compromise).',
        'App page > Security: review the saved evidence, then release or delete the app.', repo));
    }
  }

  // Containers: run as root? published on every interface (bypassing nginx and HTTPS)?
  const names = apps.map((a) => a.repo_name);
  if (names.length) {
    const ping = await run(dockerBin(), ['info', '--format', '{{.ServerVersion}}']);
    if (!ping.ok) {
      out.push(check('app.containers', 'Apps', 'high', 'Containers checked (user and published ports)', 'skip', 'Docker is not reachable from Sentinel.', 'Run Sentinel on the server where Docker runs.'));
    } else {
      const r = await run(dockerBin(), ['inspect', '--format', '{{json .}}', ...names]);
      for (const line of r.out.split('\n').filter(Boolean)) {
        let c; try { c = JSON.parse(line); } catch { continue; }
        const name = String(c.Name || '').replace(/^\//, '');
        const user = (c.Config && c.Config.User) || '';
        const root = !user || user === '0' || user === 'root' || user.startsWith('0:');
        out.push(check('app.root', 'Apps', 'high', 'Container does not run as root', root ? 'fail' : 'pass',
          root ? 'The container runs as root: a break-in gets full control of the container.' : `Runs as "${user}".`,
          'Add a USER line to the Dockerfile (for example `USER node`) and redeploy.', name));
        const bindings = (c.HostConfig && c.HostConfig.PortBindings) || {};
        const open = Object.values(bindings).flat().filter(Boolean).filter((b) => !b.HostIp || b.HostIp === '0.0.0.0' || b.HostIp === '::');
        out.push(check('app.ports', 'Apps', 'medium', 'Port published on localhost only (traffic goes through nginx)', open.length ? 'fail' : 'pass',
          open.length ? `Published on all interfaces: ${open.map((b) => b.HostPort).join(', ')}. Anyone can bypass nginx and HTTPS.` : 'Only reachable through nginx.',
          'Publish as 127.0.0.1:<port>:<port>, and close the port in the firewall (ufw deny <port>).', name));
      }
    }
  }
  return out;
}

// ---- score, save, read ------------------------------------------------------------------------------------------------

function score(results) {
  let total = 0; let got = 0;
  for (const r of results) {
    if (r.status === 'skip') continue;
    const w = WEIGHT[r.severity] || 2;
    total += w;
    if (r.status === 'pass') got += w; else if (r.status === 'warn') got += w / 2;
  }
  return total ? Math.round((got / total) * 100) : 100;
}

function counts(results) {
  const c = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const r of results) c[r.status] = (c[r.status] || 0) + 1;
  return c;
}

async function runScan(user) {
  const results = [...platformChecks(), ...(await appChecks())];
  const order = { fail: 0, warn: 1, skip: 2, pass: 3 };
  const sev = { high: 0, medium: 1, low: 2 };
  results.sort((a, b) => order[a.status] - order[b.status] || sev[a.severity] - sev[b.severity]);
  const s = score(results);
  const c = counts(results);
  const at = new Date().toISOString();
  const db = getDb();
  const info = db.prepare('INSERT INTO audit_scans (at, score, counts, results, run_by) VALUES (?, ?, ?, ?, ?)')
    .run(at, s, JSON.stringify(c), JSON.stringify(results), user && user.username ? user.username : null);
  db.prepare('DELETE FROM audit_scans WHERE id NOT IN (SELECT id FROM audit_scans ORDER BY id DESC LIMIT ?)').run(KEEP);
  try { auditLogService.log(user || null, 'security.scan', 'scan', String(info.lastInsertRowid), { score: s, ...c }); } catch { /* never block */ }
  return { id: Number(info.lastInsertRowid), at, score: s, counts: c, results, run_by: user && user.username ? user.username : null };
}

function rowToScan(r, withResults) {
  if (!r) return null;
  const out = { id: r.id, at: r.at, score: r.score, counts: JSON.parse(r.counts), run_by: r.run_by };
  if (withResults) out.results = JSON.parse(r.results);
  return out;
}
function latest() { return rowToScan(getDb().prepare('SELECT * FROM audit_scans ORDER BY id DESC LIMIT 1').get(), true); }
function history() { return getDb().prepare('SELECT * FROM audit_scans ORDER BY id DESC LIMIT ?').all(KEEP).map((r) => rowToScan(r, false)); }
/** The latest score, or null if no scan has run (for the dashboards). */
function latestScore() { const r = getDb().prepare('SELECT score, at FROM audit_scans ORDER BY id DESC LIMIT 1').get(); return r ? { score: r.score, at: r.at } : null; }

module.exports = { runScan, latest, history, latestScore, score, WEIGHT };
