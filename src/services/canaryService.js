// Canary deployment (docs/ROADMAP_ROUND2.md).
//
// A canary rollout sends a small share of traffic to the NEW version while the stable version keeps serving the
// rest, widens that share step by step (default 10% -> 50% -> 100%), and aborts by itself if the new version
// misbehaves. Only when every step is healthy is the new version promoted.
//
// How it fits together
//   scripts/deploy.sh   starts the new image as <app>-canary on a spare port, checks it is healthy, tells this
//                       service (POST /apps/:repo/canary/begin) and stops. The stable container is untouched.
//   trafficService      changes the nginx upstream weights (stable vs canary).
//   this service        runs the steps, probes both versions, and promotes or aborts.
//
// Promotion has no downtime: all traffic first moves to the canary, then the stable container is replaced with the
// new image (scripts/deploy.sh, same as a normal deploy), then traffic moves back and the canary is removed.
//
// What it judges (honest): health probes of the canary (and the stable version, for comparison) and whether the canary
// container is still running. It does NOT analyse real user requests: nginx access logs are not read. With little or no
// traffic that is a limit, not a feature: the report says so.
//
// Blue-green (strategy "bluegreen") uses the same machinery with one difference: the new version ("green", on the
// spare port) gets ALL traffic as soon as it is healthy, while the old version ("blue", the stable container) keeps
// running, warm. switchTraffic() moves traffic between them instantly, in either direction. After the hold time
// (bluegreen_hold_seconds) with green healthy and serving, green is promoted exactly like a canary (no downtime) and
// blue is retired. If green fails its health checks while serving, traffic goes back to blue at once (abort).
//
// State lives in repos/<app>/canary/state.json (the current or last rollout) and history.json (the last 20).

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFile, spawn } = require('child_process');
const config = require('../config');
const trafficService = require('./trafficService');
const deploymentService = require('./deploymentService');
const auditLogService = require('./auditLogService');
const logger = require('./loggerService');
const { validateRepoName, validateDeploymentId } = require('../middleware/validateInput');

class CanaryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CanaryError';
    this.code = code; // INVALID | NOT_RUNNING | BUSY | NO_CANARY
  }
}

const DEFAULT_STRATEGY = {
  strategy: 'standard',          // 'standard' | 'canary' | 'bluegreen'
  steps: [10, 50, 100],          // percent of traffic sent to the new version at each step
  step_seconds: 120,             // how long each step must stay healthy before widening
  max_error_rate: 0.05,          // abort when more than 5% of the canary's probes fail (needs at least MIN_PROBES)
  max_consecutive_failures: 3,   // abort after this many failed probes in a row
  bluegreen_hold_seconds: 300,   // blue-green: how long blue stays warm (instant switch back) before green is final
};
const STRATEGIES = ['standard', 'canary', 'bluegreen'];
const MIN_PROBES = 3;
const MAX_EVENTS = 60;
const MAX_HISTORY = 20;
const PROBE_TIMEOUT_MS = 3000;
const PROMOTE_VERIFY_ATTEMPTS = 10;

// ---- files ------------------------------------------------------------------------------------------------------

const repoDir = (repo) => path.join(config.REPOS_BASE_PATH, repo);
const strategyFile = (repo) => path.join(repoDir(repo), 'strategy.json');
const strategyMirror = (repo) => path.join(repoDir(repo), 'strategy.txt'); // read by scripts/deploy.sh
const stateFile = (repo) => path.join(repoDir(repo), 'canary', 'state.json');
const historyFile = (repo) => path.join(repoDir(repo), 'canary', 'history.json');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file); // atomic: a crash never leaves half a file
}
function checkRepo(repo) {
  if (!validateRepoName(repo)) throw new CanaryError('INVALID', 'Invalid repository name');
}

// ---- strategy ---------------------------------------------------------------------------------------------------

function getStrategy(repo) {
  checkRepo(repo);
  return { ...DEFAULT_STRATEGY, ...readJson(strategyFile(repo), {}) };
}

function validateStrategy(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CanaryError('INVALID', 'Body must be an object');
  const out = {};
  if (input.strategy !== undefined) {
    if (!STRATEGIES.includes(input.strategy)) throw new CanaryError('INVALID', 'strategy must be "standard", "canary" or "bluegreen"');
    out.strategy = input.strategy;
  }
  if (input.steps !== undefined) {
    const s = input.steps;
    if (!Array.isArray(s) || s.length < 1 || s.length > 6 || s.some((n) => !Number.isInteger(n) || n < 1 || n > 100)) {
      throw new CanaryError('INVALID', 'steps must be 1 to 6 whole numbers between 1 and 100');
    }
    if (s.some((n, i) => i > 0 && n <= s[i - 1])) throw new CanaryError('INVALID', 'steps must increase');
    if (s[s.length - 1] !== 100) throw new CanaryError('INVALID', 'the last step must be 100');
    out.steps = s;
  }
  if (input.step_seconds !== undefined) {
    const n = input.step_seconds;
    if (!Number.isInteger(n) || n < 10 || n > 3600) throw new CanaryError('INVALID', 'step_seconds must be between 10 and 3600');
    out.step_seconds = n;
  }
  if (input.max_error_rate !== undefined) {
    const n = input.max_error_rate;
    if (typeof n !== 'number' || !(n >= 0.001 && n <= 0.5)) throw new CanaryError('INVALID', 'max_error_rate must be between 0.001 and 0.5');
    out.max_error_rate = n;
  }
  if (input.max_consecutive_failures !== undefined) {
    const n = input.max_consecutive_failures;
    if (!Number.isInteger(n) || n < 1 || n > 20) throw new CanaryError('INVALID', 'max_consecutive_failures must be between 1 and 20');
    out.max_consecutive_failures = n;
  }
  if (input.bluegreen_hold_seconds !== undefined) {
    const n = input.bluegreen_hold_seconds;
    if (!Number.isInteger(n) || n < 30 || n > 86400) throw new CanaryError('INVALID', 'bluegreen_hold_seconds must be between 30 and 86400');
    out.bluegreen_hold_seconds = n;
  }
  return out;
}

function setStrategy(repo, input) {
  checkRepo(repo);
  const patch = validateStrategy(input);
  const next = { ...getStrategy(repo), ...patch };
  fs.mkdirSync(repoDir(repo), { recursive: true });
  writeJson(strategyFile(repo), next);
  fs.writeFileSync(strategyMirror(repo), `${next.strategy}\n`); // one word, so scripts/deploy.sh can read it without JSON
  return next;
}

// ---- state --------------------------------------------------------------------------------------------------------

function readState(repo) { return readJson(stateFile(repo), null); }
function saveState(repo, state) { writeJson(stateFile(repo), state); }

function addEvent(state, type, message) {
  state.events.push({ at: new Date().toISOString(), type, message });
  if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
}

function pushHistory(repo, state) {
  const hist = readJson(historyFile(repo), []);
  hist.unshift({
    id: state.id, deployment_id: state.deployment_id, status: state.status, abort_reason: state.abort_reason || null,
    started_at: state.started_at, finished_at: state.finished_at, steps: state.steps, final_weight: state.weight,
    started_by: state.started_by || null,
  });
  writeJson(historyFile(repo), hist.slice(0, MAX_HISTORY));
}

function windowStats(w) {
  const n = w.ok + w.fail;
  return { probes: n, failed: w.fail, error_rate: n ? w.fail / n : 0 };
}

function publicState(state) {
  if (!state) return null;
  const now = Date.now();
  const stepEnds = state.status === 'running' && state.step_started_at
    ? new Date(state.step_started_at).getTime() + state.step_seconds * 1000 : null;
  const mode = state.mode || 'canary';
  return {
    id: state.id, mode, deployment_id: state.deployment_id, status: state.status, abort_reason: state.abort_reason || null,
    serving: mode === 'bluegreen' ? (state.weight >= 100 ? 'green' : 'blue') : null,
    steps: state.steps, step_index: state.step_index, weight: state.weight, step_seconds: state.step_seconds,
    seconds_to_next_step: stepEnds ? Math.max(0, Math.round((stepEnds - now) / 1000)) : null,
    max_error_rate: state.max_error_rate, max_consecutive_failures: state.max_consecutive_failures,
    started_at: state.started_at, finished_at: state.finished_at || null,
    canary: { port: state.canary_port, container: state.canary_container, window: windowStats(state.window.canary), total: windowStats(state.total.canary), consecutive_failures: state.consecutive_failures },
    stable: { port: state.stable_port, window: windowStats(state.window.stable), total: windowStats(state.total.stable) },
    events: state.events.slice(-30),
    note: mode === 'bluegreen'
      ? 'Blue is the version that was running; green is the new one. Switching is instant (one nginx reload). Judged by health probes, not by real user requests.'
      : 'Judged by health probes of each version and whether the canary is still running, not by real user requests.',
  };
}

// ---- operations on the outside world (replaceable in tests) --------------------------------------------------------

function defaultProbe(port, healthPath) {
  return new Promise((resolve) => {
    const req = http.get({ host: process.env.APP_UPSTREAM_HOST || '127.0.0.1', port, path: healthPath || '/health', timeout: PROBE_TIMEOUT_MS }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function dockerRun(args) {
  return new Promise((resolve) => {
    execFile('docker', args, { timeout: 30000 }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '').trim() }));
  });
}

function confInfo(repo) {
  let confPath = '';
  try { confPath = fs.readFileSync(path.join(repoDir(repo), 'nginx_conf.txt'), 'utf8').trim(); } catch { /* none */ }
  return confPath;
}

function envFileFor(repo) {
  const candidate = path.join(repoDir(repo), '.env.deployment');
  return fs.existsSync(candidate) ? candidate : '';
}

const defaultOps = {
  probe: defaultProbe,
  async containerRunning(name) {
    const r = await dockerRun(['inspect', '-f', '{{.State.Running}}', name]);
    return r.ok && r.out === 'true';
  },
  async removeContainer(name) {
    await dockerRun(['rm', '-f', name]);
  },
  // Weights of the nginx upstream: canaryPercent of the traffic goes to the canary.
  async applyWeights(state, canaryPercent) {
    return trafficService.applySplit({
      confPath: confInfo(state.repo_name), stablePort: state.stable_port, canaryPort: state.canary_port, canaryPercent,
    });
  },
  // Replace the stable container with the new image, exactly like a normal deploy (scripts/deploy.sh), without
  // starting another canary or safe-rollout. Resolves true when deploy.sh exits 0.
  replaceStable(state) {
    return new Promise((resolve) => {
      if (fs.existsSync(path.join(repoDir(state.repo_name), 'quarantined.txt'))) {
        resolve(false);
        return;
      }
      const logDir = path.join(repoDir(state.repo_name), 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const lockFile = path.join(repoDir(state.repo_name), '.deploy.lock');
      let wroteLock = false;
      try {
        fs.writeFileSync(lockFile, `${Math.floor(Date.now() / 1000)}\n${process.pid}\n${state.deployment_id}\n`, { flag: 'wx' });
        wroteLock = true;
      } catch { /* another lock exists */ }
      const out = fs.openSync(path.join(logDir, 'pipeline.log'), 'a');
      const env = Object.assign({}, process.env, {
        BACKEND_URL: config.BACKEND_URL, SENTINEL_API_KEY: config.SENTINEL_API_KEY, REPOS_DIR: config.REPOS_BASE_PATH,
        CANARY_PROMOTE: '1', PROMOTE_IMAGE: state.image, SAFE_ROLLOUT: '0',
      });
      const bashBin = process.platform === 'win32' ? (process.env.BASH_BIN || 'bash') : 'bash';
      let child;
      const cleanup = () => {
        try { fs.closeSync(out); } catch {}
        if (wroteLock) try { fs.rmSync(lockFile, { force: true }); } catch {}
      };
      try {
        child = spawn(bashBin, [path.join(config.SCRIPTS_PATH, 'deploy.sh'), state.repo_name, state.deployment_id,
          String(state.stable_port), String(state.container_port), state.health_path, envFileFor(state.repo_name)],
        { cwd: config.SCRIPTS_PATH, env, stdio: ['ignore', out, out] });
      } catch { cleanup(); resolve(false); return; }
      child.on('error', () => { cleanup(); resolve(false); });
      child.on('exit', (code) => { cleanup(); resolve(code === 0); });
    });
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};
let ops = { ...defaultOps };
function setOps(partial) { ops = { ...defaultOps, ...(partial || {}) }; }

// ---- lifecycle ----------------------------------------------------------------------------------------------------

const busy = new Set(); // repos with a tick or an action in progress

function audit(user, action, repo, details) {
  try { auditLogService.log(user || null, action, 'app', repo, details); } catch { /* never break a rollout for the audit log */ }
}

/**
 * Called by scripts/deploy.sh once the canary container is running and healthy.
 * info: { deployment_id, image, canary_port, canary_container, stable_port, container_port, health_path }
 */
async function begin(repo, info, user) {
  checkRepo(repo);
  const i = info || {};
  if (!validateDeploymentId(i.deployment_id)) throw new CanaryError('INVALID', 'Invalid deployment id');
  const ports = ['canary_port', 'stable_port', 'container_port'];
  for (const k of ports) if (!Number.isInteger(i[k]) || i[k] < 1 || i[k] > 65535) throw new CanaryError('INVALID', `Invalid ${k}`);
  if (typeof i.image !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,200}$/.test(i.image)) throw new CanaryError('INVALID', 'Invalid image');
  if (typeof i.canary_container !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(i.canary_container)) throw new CanaryError('INVALID', 'Invalid canary container name');
  const healthPath = typeof i.health_path === 'string' && i.health_path.startsWith('/') && i.health_path.length < 200 ? i.health_path : '/health';

  if (busy.has(repo)) throw new CanaryError('BUSY', 'A canary action is in progress for this app');
  busy.add(repo);
  try {
    const existing = readState(repo);
    if (existing && existing.status === 'promoting') throw new CanaryError('BUSY', 'The previous canary is being promoted: wait for it to finish');
    if (existing && existing.status === 'running') {
      // A newer deployment replaces an unfinished canary.
      await finish(repo, existing, 'aborted', 'Replaced by a newer deployment', { user, silent: true, keepContainer: existing.canary_container === i.canary_container });
    }

    const strategy = getStrategy(repo);
    const blueGreen = strategy.strategy === 'bluegreen';
    const steps = blueGreen ? [100] : strategy.steps;
    const stepSeconds = blueGreen ? strategy.bluegreen_hold_seconds : strategy.step_seconds;
    const now = new Date().toISOString();
    const state = {
      id: `${blueGreen ? 'bg' : 'can'}_${Date.now().toString(36)}`, mode: blueGreen ? 'bluegreen' : 'canary',
      repo_name: repo, deployment_id: i.deployment_id, image: i.image,
      canary_container: i.canary_container, canary_port: i.canary_port, stable_port: i.stable_port,
      container_port: i.container_port, health_path: healthPath,
      steps, step_seconds: stepSeconds, max_error_rate: strategy.max_error_rate,
      max_consecutive_failures: strategy.max_consecutive_failures,
      status: 'running', step_index: 0, weight: steps[0],
      started_at: now, step_started_at: now, last_tick_at: now, finished_at: null, abort_reason: null,
      consecutive_failures: 0,
      window: { canary: { ok: 0, fail: 0 }, stable: { ok: 0, fail: 0 } },
      total: { canary: { ok: 0, fail: 0 }, stable: { ok: 0, fail: 0 } },
      started_by: user && user.username ? user.username : null,
      events: [],
    };
    addEvent(state, 'started', blueGreen
      ? `Blue-green started for ${i.deployment_id}: green (new) is healthy; blue (old) stays warm for ${stepSeconds}s`
      : `Canary started for ${i.deployment_id}: ${steps.join('% → ')}%, ${stepSeconds}s per step`);
    saveState(repo, state);

    try {
      await ops.applyWeights(state, state.weight);
    } catch (err) {
      await finish(repo, state, 'aborted', `Could not send traffic to the canary: ${err.message}`, { user });
      throw new CanaryError('NO_CANARY', `Could not send traffic to the canary: ${err.message}`);
    }
    addEvent(state, 'weight', blueGreen ? 'All traffic switched to green (new). Blue (old) is still running for an instant switch back.' : `${state.weight}% of traffic now goes to the new version`);
    saveState(repo, state);
    audit(user, blueGreen ? 'bluegreen.start' : 'canary.start', repo, { deployment_id: i.deployment_id, steps: state.steps });
    logger.log(repo, 'INFO', i.deployment_id, `Canary started: ${state.steps.join('% → ')}%`);
    return publicState(state);
  } finally {
    busy.delete(repo);
  }
}

/** End a rollout without promoting. Puts all traffic back on the stable version and removes the canary. */
async function finish(repo, state, outcome, reason, { user = null, silent = false, keepContainer = false } = {}) {
  try { await ops.applyWeights(state, 0); } catch (err) { addEvent(state, 'warn', `Could not restore traffic: ${err.message}`); }
  if (!keepContainer) { try { await ops.removeContainer(state.canary_container); } catch { /* already gone */ } }
  state.status = outcome;
  state.abort_reason = reason;
  state.weight = 0;
  state.finished_at = new Date().toISOString();
  addEvent(state, outcome, reason);
  saveState(repo, state);
  pushHistory(repo, state);
  audit(user, `canary.${outcome === 'aborted' ? 'abort' : outcome}`, repo, { deployment_id: state.deployment_id, reason });
  if (!silent) {
    // A FAILED_* state also sends the "deployment failed" alert (Slack/Discord) through deploymentService.
    try { deploymentService.updateState(state.deployment_id, 'FAILED_AT_CANARY', reason); } catch { /* the deployment record may be gone */ }
  }
  logger.log(repo, 'WARN', state.deployment_id, `Canary ${outcome}: ${reason}`);
}

async function abort(repo, reason, user) {
  checkRepo(repo);
  if (busy.has(repo)) throw new CanaryError('BUSY', 'A canary action is in progress for this app');
  busy.add(repo);
  try {
    const state = readState(repo);
    if (state && state.status === 'promoting') {
      state.status = 'promote_failed';
      saveState(repo, state);
    }
    if (!state || !['running', 'promote_failed'].includes(state.status)) throw new CanaryError('NOT_RUNNING', 'There is no canary rollout running for this app');
    const by = user && user.username ? ` by ${user.username}` : '';
    await finish(repo, state, 'aborted', `${reason || 'Aborted'}${reason ? '' : by}`, { user });
    return publicState(state);
  } finally {
    busy.delete(repo);
  }
}

/** Replace the stable version with the new one, with no downtime. Allowed from "running" and after a failed attempt. */
async function promote(repo, user) {
  checkRepo(repo);
  if (fs.existsSync(path.join(repoDir(repo), 'quarantined.txt'))) {
    throw new CanaryError('QUARANTINED', 'App is quarantined');
  }
  if (busy.has(repo)) throw new CanaryError('BUSY', 'A canary action is in progress for this app');
  busy.add(repo);
  try {
    const state = readState(repo);
    if (state && state.status === 'promoting') {
      state.status = 'promote_failed';
      saveState(repo, state);
    }
    if (!state || !['running', 'promote_failed'].includes(state.status)) throw new CanaryError('NOT_RUNNING', 'There is no canary rollout to promote for this app');
    return await promoteLocked(repo, state, user);
  } finally {
    busy.delete(repo);
  }
}

async function promoteLocked(repo, state, user) {
  state.status = 'promoting';
  addEvent(state, 'promoting', 'Promoting: moving all traffic to the new version, then replacing the stable one');
  saveState(repo, state);
  try {
    await ops.applyWeights(state, 100);                              // 1. everyone is on the canary
    state.weight = 100;
    const replaced = await ops.replaceStable(state);                 // 2. stable container becomes the new image
    if (!replaced) throw new Error('replacing the stable container failed (see the pipeline log)');
    let healthy = false;
    for (let n = 0; n < PROMOTE_VERIFY_ATTEMPTS && !healthy; n++) { // 3. it must be healthy before traffic returns
      healthy = await ops.probe(state.stable_port, state.health_path);
      if (!healthy) await ops.sleep(2000);
    }
    if (!healthy) throw new Error('the new stable container did not become healthy');
    await ops.applyWeights(state, 0);                                // 4. traffic back to the stable port
    state.weight = 0;
    await ops.removeContainer(state.canary_container);               // 5. the canary is no longer needed
    state.status = 'promoted';
    state.finished_at = new Date().toISOString();
    addEvent(state, 'promoted', 'Promoted: the new version is now the stable version');
    saveState(repo, state);
    pushHistory(repo, state);
    try { deploymentService.updateState(state.deployment_id, 'SUCCESS'); } catch { /* record may be gone */ }
    audit(user, 'canary.promote', repo, { deployment_id: state.deployment_id });
    logger.log(repo, 'INFO', state.deployment_id, 'Canary promoted');
  } catch (err) {
    // The canary is healthy and serving all traffic, so users are fine. Keep it that way and let a person retry.
    state.status = 'promote_failed';
    state.abort_reason = `Promotion failed: ${err.message}. The new version is still serving all traffic from the canary; try Promote again.`;
    addEvent(state, 'promote_failed', state.abort_reason);
    saveState(repo, state);
    audit(user, 'canary.promote_failed', repo, { deployment_id: state.deployment_id, reason: err.message });
    logger.log(repo, 'ERROR', state.deployment_id, `Canary promotion failed: ${err.message}`);
  }
  return publicState(state);
}

/**
 * Blue-green: send all traffic to `to` ('blue' = the old version, 'green' = the new one). Instant: one nginx reload.
 * Switching to green starts the hold time again.
 */
async function switchTraffic(repo, to, user) {
  checkRepo(repo);
  if (!['blue', 'green'].includes(to)) throw new CanaryError('INVALID', 'to must be "blue" or "green"');
  if (busy.has(repo)) throw new CanaryError('BUSY', 'A rollout action is in progress for this app');
  busy.add(repo);
  try {
    const state = readState(repo);
    if (!state || state.status !== 'running' || state.mode !== 'bluegreen') throw new CanaryError('NOT_RUNNING', 'There is no blue-green rollout running for this app');
    const weight = to === 'green' ? 100 : 0;
    if (state.weight === weight) return publicState(state);
    await ops.applyWeights(state, weight);
    state.weight = weight;
    const nowIso = new Date().toISOString();
    if (to === 'green') { state.step_started_at = nowIso; state.window = { canary: { ok: 0, fail: 0 }, stable: { ok: 0, fail: 0 } }; }
    const by = user && user.username ? ` by ${user.username}` : '';
    addEvent(state, 'switch', to === 'blue'
      ? `Switched back to blue (old)${by}. Green keeps running so you can switch again.`
      : `Switched to green (new)${by}. Blue stays warm for ${state.step_seconds}s.`);
    saveState(repo, state);
    audit(user, 'bluegreen.switch', repo, { deployment_id: state.deployment_id, to });
    logger.log(repo, 'INFO', state.deployment_id, `Blue-green: traffic on ${to}`);
    return publicState(state);
  } finally {
    busy.delete(repo);
  }
}

// ---- the control loop -------------------------------------------------------------------------------------------

function bump(window, ok) { if (ok) window.ok++; else window.fail++; }

/** One look at a running canary: probe both versions, then abort, widen, promote, or keep waiting. */
async function tick(repo, nowMs = Date.now()) {
  if (busy.has(repo)) return null;
  const state = readState(repo);
  if (state && state.status === 'promoting') {
    state.status = 'promote_failed';
    saveState(repo, state);
    return publicState(state);
  }
  if (!state || state.status !== 'running') return state ? publicState(state) : null;
  if (fs.existsSync(path.join(repoDir(repo), 'quarantined.txt'))) return publicState(state);
  busy.add(repo);
  try {
    // If Sentinel itself was down, do not count the silence as healthy time: restart the step's clock.
    const gap = nowMs - new Date(state.last_tick_at).getTime();
    if (gap > Math.max(30000, state.step_seconds * 250)) {
      state.step_started_at = new Date(nowMs).toISOString();
      addEvent(state, 'resumed', 'Sentinel was not watching for a while: the current step starts again');
    }
    state.last_tick_at = new Date(nowMs).toISOString();

    const running = await ops.containerRunning(state.canary_container);
    if (!running) return await abortFromTick(repo, state, 'The canary container stopped running');

    const [canaryOk, stableOk] = await Promise.all([
      ops.probe(state.canary_port, state.health_path),
      ops.probe(state.stable_port, state.health_path),
    ]);
    bump(state.window.canary, canaryOk); bump(state.total.canary, canaryOk);
    bump(state.window.stable, stableOk); bump(state.total.stable, stableOk);
    state.consecutive_failures = canaryOk ? 0 : state.consecutive_failures + 1;

    if (state.consecutive_failures >= state.max_consecutive_failures) {
      return await abortFromTick(repo, state, `The new version failed ${state.consecutive_failures} health checks in a row`);
    }
    const w = windowStats(state.window.canary);
    if (w.probes >= MIN_PROBES && w.error_rate > state.max_error_rate) {
      return await abortFromTick(repo, state, `${Math.round(w.error_rate * 100)}% of the new version's health checks failed (limit ${Math.round(state.max_error_rate * 1000) / 10}%)`);
    }

    // Blue-green, traffic switched back to blue: keep watching green, but never make it final from here.
    if (state.mode === 'bluegreen' && state.weight < 100) {
      saveState(repo, state);
      return publicState(state);
    }
    const stepAge = nowMs - new Date(state.step_started_at).getTime();
    if (stepAge < state.step_seconds * 1000 || w.probes < MIN_PROBES) {
      saveState(repo, state);
      return publicState(state);
    }

    if (state.step_index >= state.steps.length - 1) {
      return await promoteLocked(repo, state, null);          // the last step held: promote
    }
    state.step_index += 1;
    state.weight = state.steps[state.step_index];
    try {
      await ops.applyWeights(state, state.weight);
    } catch (err) {
      return await abortFromTick(repo, state, `Could not widen the canary: ${err.message}`);
    }
    state.step_started_at = new Date(nowMs).toISOString();
    state.window = { canary: { ok: 0, fail: 0 }, stable: { ok: 0, fail: 0 } };
    addEvent(state, 'step', `Step ${state.step_index + 1} of ${state.steps.length}: ${state.weight}% of traffic goes to the new version`);
    saveState(repo, state);
    audit(null, 'canary.step', repo, { deployment_id: state.deployment_id, weight: state.weight });
    return publicState(state);
  } finally {
    busy.delete(repo);
  }
}

async function abortFromTick(repo, state, reason) {
  await finish(repo, state, 'aborted', reason, {});
  return publicState(state);
}

function reposWithCanary() {
  try {
    return fs.readdirSync(config.REPOS_BASE_PATH).filter((r) => {
      try { return fs.existsSync(stateFile(r)); } catch { return false; }
    });
  } catch { return []; }
}

async function tickAll() {
  for (const repo of reposWithCanary()) {
    try { await tick(repo); } catch (err) { logger.log(repo, 'ERROR', '-', `Canary tick failed: ${err.message}`); }
  }
}

let timer = null;
function startWatcher(intervalMs) {
  if (timer) return;
  const every = Number(intervalMs || process.env.CANARY_PROBE_SECONDS * 1000) || 5000;
  timer = setInterval(() => { tickAll().catch(() => {}); }, every);
  timer.unref();
}
function stopWatcher() { if (timer) { clearInterval(timer); timer = null; } }

// ---- read side ------------------------------------------------------------------------------------------------------

function getStatus(repo) {
  checkRepo(repo);
  return {
    strategy: getStrategy(repo),
    current: publicState(readState(repo)),
    history: readJson(historyFile(repo), []),
  };
}

module.exports = {
  CanaryError, DEFAULT_STRATEGY, MIN_PROBES,
  getStrategy, setStrategy, validateStrategy, getStatus,
  begin, abort, promote, switchTraffic, tick, tickAll, startWatcher, stopWatcher, STRATEGIES,
  setOps, publicState, readState,
};
