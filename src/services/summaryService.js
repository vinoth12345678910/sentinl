// Dashboards (docs/ROADMAP_ROUND2.md, step 4): one call for the main dashboard and one for the admin dashboard.
//
//   overview(user)    every signed-in person: their apps only (an owner sees all), health, version, strategy,
//                     public URL, recent activity on those apps, recent incidents; the security score for owners
//   adminOverview()   owner: members, invites, keys, activity trail, node logs, security scan, public tunnels
//
// Everything is read-only and comes from the services that own the data.

const fs = require('fs');
const path = require('path');
const config = require('../config');
const { getDb } = require('../db');
const accessService = require('./accessService');
const deploymentService = require('./deploymentService');

const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
const IN_PROGRESS = ['PENDING', 'STARTED', 'CLONED', 'BUILT', 'DEPLOYED', 'VERIFYING', 'HEALTHY', 'ROLLBACK_STARTED', 'ROLLING_BACK'];
const DAY = 86400000;

function appStatus(repo, deps, incidents24h) {
  if (fs.existsSync(path.join(config.REPOS_BASE_PATH, repo, 'quarantined.txt'))) return 'quarantined';
  const latest = deps[0];
  if (!latest) return 'not deployed';
  if (latest.state === 'CANARY') return 'rolling out';
  if (IN_PROGRESS.includes(latest.state)) return 'deploying';
  const everUp = deps.some((d) => d.state === 'SUCCESS' || d.state === 'ROLLED_BACK');
  if (!everUp) return 'down';
  const live = safe(() => require('./flightRecorder').inspectContainerState(repo), null);
  if (live && (live.health === 'crashing' || live.health === 'down')) return live.health;
  // Serving, but something went wrong lately: a crash in the last 24h or a failed latest deploy (old version still up).
  if (incidents24h > 0 || /^FAILED/.test(latest.state)) return 'degraded';
  return 'up';
}

function strategyLabel(repo) {
  const canary = safe(() => require('./canaryService'), null);
  if (!canary) return 'standard';
  const st = safe(() => canary.getStatus(repo), null);
  if (!st) return 'standard';
  const cur = st.current;
  if (cur && cur.status === 'running') {
    return cur.mode === 'bluegreen' ? `blue-green (${cur.serving} serving)` : `canary ${cur.weight}%`;
  }
  return st.strategy.strategy === 'bluegreen' ? 'blue-green' : st.strategy.strategy;
}

function autopsiesSince(apps, sinceIso) {
  if (!apps.length) return [];
  return safe(() => getDb().prepare(`SELECT id, repo_name, detected_at, reason, rollback_status, drill FROM autopsies
    WHERE repo_name IN (${apps.map(() => '?').join(',')}) AND detected_at >= ? ORDER BY detected_at DESC LIMIT 50`).all(...apps, sinceIso), []);
}

function activityFor(user, apps, limit) {
  const db = getDb();
  const isOwner = accessService.can(user, 'trail.view');
  const toEntry = (r) => {
    let d = null; try { d = r.details ? JSON.parse(r.details) : null; } catch { /* not JSON */ }
    return {
      id: r.id, time: r.created_at, user: r.username || 'system', action: r.action,
      app: r.resource_type === 'app' ? r.resource_id : (d && d.app) || null,
      result: d && d.result ? d.result : (r.action === 'access.denied' ? 'denied' : 'success'),
    };
  };
  if (isOwner) return db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit).map(toEntry);
  // Others: what happened on their apps, and what they did themselves. Never other people's refused attempts.
  const ph = apps.map(() => '?').join(',');
  const appCond = apps.length ? `(resource_type = 'app' AND resource_id IN (${ph}))` : '0';
  return db.prepare(`SELECT * FROM audit_log WHERE (${appCond} AND action != 'access.denied') OR user_id = ? ORDER BY id DESC LIMIT ?`)
    .all(...apps, user.id, limit).map(toEntry);
}

function overview(user) {
  const apps = accessService.listAccessibleApps(user);
  const now = Date.now();
  const dayAgo = new Date(now - DAY).toISOString();
  const today = new Date().toISOString().slice(0, 10);
  const incidents = autopsiesSince(apps, dayAgo);
  let deploysToday = 0;
  const rows = apps.map((repo) => {
    const cfg = safe(() => require('./appConfigService').getAppConfig(repo), null) || {};
    const deps = safe(() => deploymentService.listByApp(repo), []);
    deploysToday += deps.filter((d) => String(d.created_at || '').startsWith(today)).length;
    const live = deps.filter((d) => d.state === 'SUCCESS');
    const status = appStatus(repo, deps, incidents.filter((i) => i.repo_name === repo && !i.drill).length);
    return {
      name: repo,
      status,
      version: live.length ? `v${live.length}` : '-',
      commit: live[0] && live[0].commit_hash ? String(live[0].commit_hash).slice(0, 7) : null,
      strategy: strategyLabel(repo),
      public_url: safe(() => require('./tunnelService').publicUrl(repo), null),
      domain: cfg.domain || null,
      last_deploy_at: deps[0] ? deps[0].created_at : null,
      last_deploy_state: deps[0] ? deps[0].state : null,
    };
  });
  const isOwner = accessService.can(user, 'node.view');
  const scan = isOwner ? safe(() => require('./auditScanService').latestScore(), null) : null;
  return {
    org: accessService.getOrg(),
    role: user.role,
    cards: {
      apps: rows.length,
      healthy: rows.filter((r) => r.status === 'up' || r.status === 'rolling out').length,
      incidents_24h: incidents.filter((i) => !i.drill).length,
      deploys_today: deploysToday,
      security_score: scan ? scan.score : null,
    },
    apps: rows,
    activity: activityFor(user, apps, 12),
    incidents: incidents.slice(0, 6).map((i) => ({ id: i.id, app: i.repo_name, at: i.detected_at, reason: i.reason, rollback: i.rollback_status, drill: !!i.drill })),
    security_scan: scan,
  };
}

function adminOverview() {
  const db = getDb();
  const dayAgo = new Date(Date.now() - DAY).toISOString().slice(0, 19).replace('T', ' ');
  const roles = { owner: 0, developer: 0, viewer: 0 };
  for (const r of safe(() => db.prepare('SELECT role, COUNT(*) AS c FROM users GROUP BY role').all(), [])) {
    const n = accessService.normalizeRole ? accessService.normalizeRole(r.role) : r.role;
    roles[n] = (roles[n] || 0) + r.c;
  }
  const invites = safe(() => db.prepare("SELECT COUNT(*) AS c FROM invites WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > datetime('now')").get().c, 0);
  const keys = safe(() => require('./keyService').list(), null);
  const trail = {
    total_24h: safe(() => db.prepare('SELECT COUNT(*) AS c FROM audit_log WHERE created_at >= ?').get(dayAgo).c, 0),
    denied_24h: safe(() => db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE created_at >= ? AND (action = 'access.denied' OR (json_valid(details) AND json_extract(details, '$.result') = 'denied'))").get(dayAgo).c, 0),
    chain: process.env.AUDIT_CHAIN === '1',
  };
  const nodeLogs = safe(() => require('./nodeLogService').summary(), null);
  const scan = safe(() => require('./auditScanService').latest(), null);
  const apps = safe(() => db.prepare('SELECT repo_name FROM app_configs').all().map((r) => r.repo_name), []);
  const tunnels = apps.filter((a) => safe(() => require('./tunnelService').publicUrl(a), null));
  return {
    org: accessService.getOrg(),
    members: { total: Object.values(roles).reduce((a, b) => a + b, 0), by_role: roles, invites_pending: invites },
    keys: keys ? { active_version: keys.active_version, age_days: keys.active_age_days, rotation_due: keys.rotation_due, secrets: keys.secrets_total } : null,
    trail,
    node_logs: nodeLogs ? { errors_24h: nodeLogs.errors_24h, last_run: nodeLogs.last_run ? nodeLogs.last_run.at : null } : null,
    security_scan: scan ? { score: scan.score, at: scan.at, fail: scan.counts.fail, warn: scan.counts.warn, top: scan.results.filter((r) => r.status === 'fail').slice(0, 3).map((r) => ({ title: r.title, app: r.app })) } : null,
    tunnels: { public_apps: tunnels },
    apps: apps.length,
  };
}

module.exports = { overview, adminOverview, appStatus };
