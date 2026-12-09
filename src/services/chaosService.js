// OWNER: Vinoth | docs/ADDONS.md §6 — Chaos Drill
//
// "Test my recovery": kill the app container on purpose and MEASURE what the platform does.
//   killed -> down (first failed health check) -> recovered (health is back)
// Docker's restart policy does NOT restart a container that was `docker kill`ed, so recovery comes from
// Sentinel's own safety net (monitor.sh rolls back after 5 failed checks; later the crash handler).
// If nothing recovers the app within the timeout, the drill restores it itself (`docker start`) so a drill
// never leaves an app dead, and reports status "not_recovered".
//
// Records: repos/<app>/chaos/<drillId>.json. Switch: CHAOS_DRILL=1 (default off).
// Tuning (seconds unless noted): CHAOS_COOLDOWN_SECONDS=600, CHAOS_RECOVERY_TIMEOUT_SECONDS=240, CHAOS_POLL_MS=1000.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const config = require('../config');
const { validateRepoName } = require('../middleware/validateInput');
const deploymentService = require('./deploymentService');
const auditLogService = require('./auditLogService');

const DOCKER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const DRILL_ID = /^drill-[A-Za-z0-9_-]{1,100}-\d{10,}$/;
const IN_PROGRESS_STATES = new Set(['PENDING', 'STARTED', 'CLONED', 'BUILT', 'DEPLOYED', 'VERIFYING', 'HEALTHY', 'SSL_PROVISIONING', 'CANARY', 'ROLLBACK_STARTED', 'ROLLING_BACK']);
const DEPLOY_FRESH_MS = 20 * 60 * 1000; // an "in progress" deployment older than this is considered abandoned
const RUNNING_STATUSES = new Set(['killed', 'down']);

class ChaosError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ChaosError';
    this.code = code; // INVALID | DISABLED | BUSY | COOLDOWN | QUARANTINED | NO_CONTAINER
  }
}

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const settings = () => ({
  cooldownMs: num(process.env.CHAOS_COOLDOWN_SECONDS, 600) * 1000,
  recoveryTimeoutMs: num(process.env.CHAOS_RECOVERY_TIMEOUT_SECONDS, 240) * 1000,
  pollMs: num(process.env.CHAOS_POLL_MS, 1000),
});

const repoDir = (repoName) => {
  if (!validateRepoName(repoName)) throw new ChaosError('INVALID', 'Invalid repository name');
  return path.join(config.REPOS_BASE_PATH, repoName);
};
const chaosDir = (repoName) => path.join(repoDir(repoName), 'chaos');
const readText = (file) => { try { return fs.readFileSync(file, 'utf8').trim() || null; } catch { return null; } };
const docker = (args) => execFileSync('docker', args, { timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const isoNow = () => new Date().toISOString();
const secondsBetween = (a, b) => (a && b ? Math.round(((new Date(b) - new Date(a)) / 1000) * 10) / 10 : null);

function activeContainer(repoName) {
  const name = readText(path.join(repoDir(repoName), 'active_container.txt')) || repoName;
  if (!DOCKER_NAME.test(name)) throw new ChaosError('INVALID', 'Invalid container name');
  return name;
}

function writeDrill(repoName, drill) {
  fs.mkdirSync(chaosDir(repoName), { recursive: true });
  fs.writeFileSync(path.join(chaosDir(repoName), `${drill.drill_id}.json`), JSON.stringify(drill, null, 2));
}

function readDrill(repoName, drillId) {
  if (!DRILL_ID.test(String(drillId))) return null;
  try { return JSON.parse(fs.readFileSync(path.join(chaosDir(repoName), `${drillId}.json`), 'utf8')); } catch { return null; }
}

function listDrillRecords(repoName) {
  try {
    return fs.readdirSync(chaosDir(repoName)).filter((f) => f.endsWith('.json'))
      .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(chaosDir(repoName), f), 'utf8')); } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => new Date(b.started_at) - new Date(a.started_at));
  } catch { return []; }
}

/**
 * Safety checks. Returns { allowed: true } or { allowed: false, code, reason }.
 * Not allowed when: disabled, quarantined, a deploy/rollback is in progress, another drill is running,
 * the cooldown has not passed, or the app has no running container.
 */
function canRunDrill(repoName) {
  try {
    if (process.env.CHAOS_DRILL !== '1') return { allowed: false, code: 'DISABLED', reason: 'Chaos drill is disabled on this server' };
    const base = repoDir(repoName);
    if (fs.existsSync(path.join(base, 'quarantined.txt'))) return { allowed: false, code: 'QUARANTINED', reason: 'App is quarantined' };

    const now = Date.now();
    const deploying = deploymentService.listByApp(repoName).some((d) => IN_PROGRESS_STATES.has(d.state) && now - new Date(d.updated_at || d.created_at).getTime() < DEPLOY_FRESH_MS);
    if (deploying) return { allowed: false, code: 'BUSY', reason: 'A deployment or rollback is in progress' };

    const drills = listDrillRecords(repoName);
    if (drills.some((d) => RUNNING_STATUSES.has(d.status) && now - new Date(d.started_at).getTime() < settings().recoveryTimeoutMs + 60000)) {
      return { allowed: false, code: 'BUSY', reason: 'A drill is already running for this app' };
    }
    const last = drills[0];
    if (last && now - new Date(last.started_at).getTime() < settings().cooldownMs) {
      const wait = Math.ceil((settings().cooldownMs - (now - new Date(last.started_at).getTime())) / 1000);
      return { allowed: false, code: 'COOLDOWN', reason: `Please wait ${wait}s before the next drill` };
    }

    try {
      if (docker(['inspect', '-f', '{{.State.Running}}', activeContainer(repoName)]) !== 'true') throw new Error('not running');
    } catch (e) {
      if (e instanceof ChaosError) throw e;
      return { allowed: false, code: 'NO_CONTAINER', reason: 'The app has no running container' };
    }
    return { allowed: true };
  } catch (e) {
    if (e instanceof ChaosError) return { allowed: false, code: e.code, reason: e.message };
    throw e;
  }
}

async function probe(healthUrl, container) {
  if (healthUrl) {
    try { return (await fetch(healthUrl, { signal: AbortSignal.timeout(2000) })).status === 200; } catch { return false; }
  }
  try { return docker(['inspect', '-f', '{{.State.Running}}', container]) === 'true'; } catch { return false; }
}

const watchers = new Map(); // drillId -> promise (tests and shutdown can await it)

async function watch(repoName, drill, container, healthUrl, startedAtOfContainer) {
  const { pollMs, recoveryTimeoutMs } = settings();
  const killedMs = new Date(drill.killed_at).getTime();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // The Flight Recorder may link its autopsy to this drill while we watch; never overwrite that link.
  const persist = () => {
    const current = readDrill(repoName, drill.drill_id);
    if (current && current.autopsy_id) drill.autopsy_id = current.autopsy_id;
    writeDrill(repoName, drill);
  };
  const finish = (status, extra = {}) => {
    drill.status = status;
    Object.assign(drill, extra);
    const imageAfter = readText(path.join(repoDir(repoName), 'active_image.txt'));
    drill.image_after = imageAfter;
    drill.rolled_back = !!(drill.image_before && imageAfter && drill.image_before !== imageAfter);
    drill.detection_seconds = secondsBetween(drill.killed_at, drill.detected_at);
    drill.recovery_seconds = secondsBetween(drill.killed_at, drill.recovered_at);
    drill.finished_at = isoNow();
    persist();
  };

  try {
    while (Date.now() - killedMs < recoveryTimeoutMs) {
      await sleep(pollMs);
      const healthy = await probe(healthUrl, container);
      if (drill.status === 'killed' && !healthy) {
        drill.status = 'down';
        drill.detected_at = isoNow();
        persist();
      } else if (healthy && (drill.status === 'down' || (drill.status === 'killed' && restartedSince(container, startedAtOfContainer)))) {
        if (!drill.detected_at) drill.detected_at = isoNow(); // came back before the first failed probe
        return finish('recovered', { recovered_at: isoNow() });
      }
    }
    // Nothing recovered the app in time: restore it ourselves so the drill never leaves it dead.
    let restored = false;
    try { docker(['start', container]); restored = true; } catch { /* maybe it is already running or gone */ }
    if (restored) {
      const end = Date.now() + 30000;
      while (Date.now() < end && !(await probe(healthUrl, container))) await sleep(pollMs);
    }
    return finish('not_recovered', { restored_by_sentinel: restored, detected_at: drill.detected_at || isoNow() });
  } catch (err) {
    return finish('abandoned', { error: String((err && err.message) || err).slice(0, 200) });
  }
}

function restartedSince(container, startedAt) {
  try { return !!startedAt && docker(['inspect', '-f', '{{.State.StartedAt}}', container]) !== startedAt; } catch { return false; }
}

/**
 * Start a drill. Returns { drill_id, killed_at, status } immediately; a background watcher keeps the record
 * up to date (poll getDrill). Throws ChaosError (INVALID, DISABLED, BUSY, COOLDOWN, QUARANTINED, NO_CONTAINER).
 */
function runDrill(repoName, user) {
  const check = canRunDrill(repoName);
  if (!check.allowed) throw new ChaosError(check.code, check.reason);

  const base = repoDir(repoName);
  const container = activeContainer(repoName);
  const hostPort = readText(path.join(base, 'host_port.txt'));
  const healthPath = readText(path.join(base, 'health_path.txt')) || '/health';
  const healthUrl = hostPort && /^\d{2,5}$/.test(hostPort) ? `http://127.0.0.1:${hostPort}${healthPath.startsWith('/') ? healthPath : `/${healthPath}`}` : null;

  let startedAtOfContainer = null;
  try { startedAtOfContainer = docker(['inspect', '-f', '{{.State.StartedAt}}', container]); } catch { /* checked above */ }

  const drill = {
    drill_id: `drill-${repoName}-${Date.now()}`,
    drill: true,
    repo_name: repoName,
    container,
    status: 'killed',
    by: user ? { id: user.id, username: user.username } : null,
    started_at: isoNow(),
    killed_at: null,
    detected_at: null,
    recovered_at: null,
    finished_at: null,
    detection_seconds: null,
    recovery_seconds: null,
    health_url: healthUrl,
    image_before: readText(path.join(base, 'active_image.txt')),
    image_after: null,
    rolled_back: false,
    restored_by_sentinel: false,
    autopsy_id: null, // filled in by the Flight Recorder when it records this crash
  };
  writeDrill(repoName, drill);

  try {
    docker(['kill', container]);
  } catch (e) {
    drill.status = 'abandoned';
    drill.error = 'Could not kill the container';
    drill.finished_at = isoNow();
    writeDrill(repoName, drill);
    throw new ChaosError('NO_CONTAINER', 'Could not kill the container');
  }
  drill.killed_at = isoNow();
  writeDrill(repoName, drill);
  auditLogService.log(user, 'app.chaos_drill', 'app', repoName, { drill_id: drill.drill_id });

  const p = watch(repoName, drill, container, healthUrl, startedAtOfContainer).finally(() => watchers.delete(drill.drill_id));
  watchers.set(drill.drill_id, p);
  return { drill_id: drill.drill_id, killed_at: drill.killed_at, status: drill.status };
}

/** The drill currently in progress for an app (killed or down), or null. The Flight Recorder uses this to label autopsies drill: true. */
function activeDrill(repoName) {
  try {
    const d = listDrillRecords(repoName)[0];
    return d && RUNNING_STATUSES.has(d.status) && watchers.has(d.drill_id) ? d : null;
  } catch { return null; }
}

/** Timeline of a drill, or null. A record left "running" by a restarted server is reported as abandoned. */
function getDrill(repoName, drillId) {
  repoDir(repoName);
  const d = readDrill(repoName, drillId);
  if (!d) return null;
  if (RUNNING_STATUSES.has(d.status) && !watchers.has(d.drill_id) && Date.now() - new Date(d.started_at).getTime() > settings().recoveryTimeoutMs + 60000) {
    d.status = 'abandoned';
  }
  if (RUNNING_STATUSES.has(d.status)) d.elapsed_seconds = secondsBetween(d.killed_at, isoNow());
  return d;
}

/** Called by the Flight Recorder: remember which autopsy recorded this drill's crash. Returns true when linked. */
function linkAutopsy(repoName, drillId, autopsyId) {
  const d = readDrill(repoName, drillId);
  if (!d || !/^aut_[A-Za-z0-9]+$/.test(String(autopsyId))) return false;
  if (!d.autopsy_id) { d.autopsy_id = autopsyId; writeDrill(repoName, d); }
  return true;
}

/** Wait for a drill's watcher to finish (used by tests and graceful shutdown). */
function waitForDrill(drillId) {
  return watchers.get(drillId) || Promise.resolve();
}

module.exports = { ChaosError, canRunDrill, runDrill, getDrill, activeDrill, linkAutopsy, waitForDrill };
