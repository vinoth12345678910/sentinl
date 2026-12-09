// OWNER: Vinoth (backend) | docs/ADDONS.md §2 — Quarantine / incident mode
//
// Freezes a compromised app WITHOUT destroying the evidence:
//   1. marker repos/<app>/quarantined.txt   -> monitor.sh idles, pipeline.sh and rollback.sh refuse
//   2. evidence -> repos/<app>/quarantine/<timestamp>/   (logs, docker diff, top, inspect, stats; secrets masked)
//   3. contain  -> restart policy off, docker pause, disconnect from every network
//   4. audit-log entry and (optional) alert
// Release reverses it. Every docker call uses an argument array (no shell) and validated names.

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const config = require('../config');
const { validateRepoName } = require('../middleware/validateInput');
const auditLogService = require('./auditLogService');
const { redactLine } = require('./logRedaction');

const MARKER = 'quarantined.txt';
const DOCKER_TIMEOUT_MS = 20000;
const MAX_BUFFER = 32 * 1024 * 1024;
const DOCKER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const MAX_REASON = 200;

class QuarantineError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'QuarantineError';
    this.code = code; // INVALID | ALREADY | NOT_QUARANTINED | NO_CONTAINER
  }
}

function repoDir(repoName) {
  if (!validateRepoName(repoName)) throw new QuarantineError('INVALID', 'Invalid repository name');
  return path.join(config.REPOS_BASE_PATH, repoName);
}

const firstLine = (e) => String((e && (e.stderr ? e.stderr.toString() : e.message)) || 'error').trim().split('\n')[0].slice(0, 200);

function docker(args) {
  return execFileSync('docker', args, { timeout: DOCKER_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_BUFFER }).toString();
}

// `docker logs` writes the app's stdout to stdout and its stderr to stderr; keep both.
function dockerLogs(container) {
  const r = spawnSync('docker', ['logs', '--tail', '2000', container], { timeout: DOCKER_TIMEOUT_MS, maxBuffer: MAX_BUFFER });
  if (r.error || r.status !== 0) throw new Error(firstLine(r.error || { stderr: r.stderr }));
  return `${r.stdout.toString()}${r.stderr.toString()}`;
}

function activeContainer(repoName) {
  let name = repoName;
  try {
    const v = fs.readFileSync(path.join(repoDir(repoName), 'active_container.txt'), 'utf8').trim();
    if (v) name = v;
  } catch { /* fall back to the repo name, which is what deploy.sh names the container */ }
  if (!DOCKER_NAME.test(name)) throw new QuarantineError('INVALID', 'Invalid container name');
  return name;
}

function readMarker(repoName) {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoDir(repoName), MARKER), 'utf8'));
  } catch {
    return null;
  }
}

function writeMarker(repoName, data) {
  fs.writeFileSync(path.join(repoDir(repoName), MARKER), JSON.stringify(data, null, 2), { mode: 0o600 });
}

const maskLines = (text) => String(text).split('\n').map((l) => redactLine(l)).join('\n');

// docker inspect lists every environment variable WITH its value: keep the names, mask the values.
function maskInspect(inspectArray) {
  const copy = JSON.parse(JSON.stringify(inspectArray));
  for (const c of copy) {
    if (c && c.Config && Array.isArray(c.Config.Env)) {
      c.Config.Env = c.Config.Env.map((e) => `${String(e).split('=')[0]}=[REDACTED]`);
    }
  }
  return maskLines(JSON.stringify(copy, null, 2));
}

/**
 * Save docker logs, docker diff, docker top, docker inspect and a stats snapshot into `dir`.
 * Best effort: one failing item never stops the others. Everything is secret-masked.
 * Returns { files: [...], errors: [{ item, error }] }.
 */
function saveEvidence(repoName, dir, container, inspectArray) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = [];
  const errors = [];
  const save = (name, producer) => {
    try {
      fs.writeFileSync(path.join(dir, name), producer(), { mode: 0o600 });
      files.push(name);
    } catch (e) {
      errors.push({ item: name, error: firstLine(e) });
    }
  };
  save('logs.txt', () => maskLines(dockerLogs(container)));
  save('diff.txt', () => docker(['diff', container]));
  save('top.txt', () => maskLines(docker(['top', container])));
  save('inspect.json', () => maskInspect(inspectArray));
  save('stats.txt', () => docker(['stats', '--no-stream', container]));
  return { files, errors };
}

/**
 * Quarantine an app. Returns { quarantined_at, evidence_dir, container, contained, evidence, steps }.
 * Throws QuarantineError (INVALID, ALREADY, NO_CONTAINER).
 */
function quarantine(repoName, { reason, user } = {}) {
  const base = repoDir(repoName);
  if (readMarker(repoName)) throw new QuarantineError('ALREADY', 'App is already quarantined');

  const container = activeContainer(repoName);
  let inspectArray;
  try {
    inspectArray = JSON.parse(docker(['inspect', container]));
  } catch {
    throw new QuarantineError('NO_CONTAINER', 'No running container found for this app');
  }
  const info = inspectArray[0] || {};
  const networks = Object.keys((info.NetworkSettings && info.NetworkSettings.Networks) || {}).filter((n) => DOCKER_NAME.test(n));
  const restartPolicy = (info.HostConfig && info.HostConfig.RestartPolicy && info.HostConfig.RestartPolicy.Name) || 'no';

  const quarantinedAt = new Date().toISOString();
  const evidenceRel = path.join('quarantine', quarantinedAt.replace(/[:.]/g, '-'));
  const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, MAX_REASON) : '';

  // 1. marker first: from this moment the monitor idles and deploy/rollback refuse
  const marker = {
    since: quarantinedAt,
    reason: cleanReason || null,
    by: user ? { id: user.id, username: user.username } : null,
    container,
    evidence_dir: evidenceRel,
    networks,
    restart_policy: restartPolicy,
  };
  writeMarker(repoName, marker);

  // 2. evidence, before anything changes
  const evidence = saveEvidence(repoName, path.join(base, evidenceRel), container, inspectArray);

  // 3. containment: restart policy off, freeze processes, cut every network
  const steps = [];
  const step = (name, fn) => {
    try { fn(); steps.push({ step: name, ok: true }); } catch (e) { steps.push({ step: name, ok: false, error: firstLine(e) }); }
  };
  step('restart_policy_off', () => docker(['update', '--restart=no', container]));
  step('pause', () => docker(['pause', container]));
  for (const n of networks) step(`network_disconnect:${n}`, () => docker(['network', 'disconnect', n, container]));
  // Also contain any active canary or preview containers for this app so no traffic or compute escapes quarantine.
  try {
    const extra = docker(['ps', '-q', '--filter', `name=^/${repoName}-`]).split(/\r?\n/).filter(Boolean);
    for (const cid of extra) {
      try {
        const cname = docker(['inspect', '-f', '{{.Name}}', cid]).replace(/^\//, '').trim();
        if (cname && (cname === `${repoName}-canary` || cname.startsWith(`${repoName}-pv-`))) {
          step(`pause:${cname}`, () => docker(['pause', cname]));
          const cInfo = JSON.parse(docker(['inspect', cname]))[0] || {};
          for (const n of Object.keys((cInfo.NetworkSettings && cInfo.NetworkSettings.Networks) || {}).filter((x) => DOCKER_NAME.test(x))) {
            step(`network_disconnect:${cname}:${n}`, () => docker(['network', 'disconnect', n, cname]));
          }
        }
      } catch { /* best effort */ }
    }
  } catch { /* no extra containers */ }
  const contained = steps.some((s) => s.ok && (s.step === 'pause' || s.step.startsWith('network_disconnect')));

  writeMarker(repoName, { ...marker, evidence_files: evidence.files, evidence_errors: evidence.errors, steps, contained });

  // 4. audit trail (never throws) and an optional alert hook (Anand's alertService)
  auditLogService.log(user, 'app.quarantine', 'app', repoName, { reason: cleanReason || null, evidence_dir: evidenceRel, contained });
  try {
    const alertService = require('./alertService');
    if (typeof alertService.sendQuarantineAlert === 'function') alertService.sendQuarantineAlert({ repoName, reason: cleanReason, evidence_dir: evidenceRel });
  } catch { /* alerts are best effort */ }
  // A quarantined app must not stay reachable from the internet through a public tunnel.
  try { require('./tunnelService').stop(repoName, { reason: 'App quarantined' }).catch(() => {}); } catch { /* no tunnel */ }

  return { quarantined_at: quarantinedAt, evidence_dir: evidenceRel, container, contained, evidence, steps };
}

/**
 * Release a quarantine: reconnect the networks, unpause, restore the restart policy and restart the
 * container (so its published ports are bound again), then remove the marker.
 * The marker is kept if the container could not be brought back. Returns { released, steps }.
 */
function release(repoName, { user } = {}) {
  repoDir(repoName);
  const marker = readMarker(repoName);
  if (!marker) throw new QuarantineError('NOT_QUARANTINED', 'App is not quarantined');
  const container = DOCKER_NAME.test(marker.container || '') ? marker.container : activeContainer(repoName);

  const steps = [];
  const step = (name, fn) => {
    try { fn(); steps.push({ step: name, ok: true }); } catch (e) { steps.push({ step: name, ok: false, error: firstLine(e) }); }
  };
  for (const n of (marker.networks || []).filter((x) => DOCKER_NAME.test(x))) step(`network_connect:${n}`, () => docker(['network', 'connect', n, container]));
  // "not paused" is fine when pause had failed during quarantine
  try { docker(['unpause', container]); steps.push({ step: 'unpause', ok: true }); } catch { steps.push({ step: 'unpause', ok: true, note: 'was not paused' }); }
  const policy = ['no', 'always', 'unless-stopped', 'on-failure'].includes(marker.restart_policy) ? marker.restart_policy : 'unless-stopped';
  step('restart_policy_restore', () => docker(['update', `--restart=${policy}`, container]));
  step('restart', () => docker(['restart', container]));

  const restartOk = steps.find((s) => s.step === 'restart').ok;
  const netsOk = steps.filter((s) => s.step.startsWith('network_connect:')).every((s) => s.ok);
  const released = restartOk && netsOk;
  if (released) fs.rmSync(path.join(repoDir(repoName), MARKER), { force: true });
  auditLogService.log(user, 'app.quarantine_release', 'app', repoName, { released });
  return { released, steps };
}

/** Returns { quarantined, since, reason, by, container, evidence_dir, contained } (or { quarantined: false }). */
function getStatus(repoName) {
  const m = readMarker(repoName);
  if (!m) return { quarantined: false };
  return {
    quarantined: true,
    since: m.since,
    reason: m.reason || null,
    by: m.by || null,
    container: m.container,
    evidence_dir: m.evidence_dir,
    contained: m.contained !== false,
  };
}

/** Absolute path of the evidence folder of the current quarantine, or null (path-checked). */
function evidencePath(repoName) {
  const m = readMarker(repoName);
  if (!m || typeof m.evidence_dir !== 'string') return null;
  const root = path.join(repoDir(repoName), 'quarantine');
  const full = path.resolve(repoDir(repoName), m.evidence_dir);
  if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) return null;
  return full;
}

function reapplyAll() {
  if (!fs.existsSync(config.REPOS_BASE_PATH)) return;
  for (const entry of fs.readdirSync(config.REPOS_BASE_PATH, { withFileTypes: true })) {
    if (!entry.isDirectory() || !validateRepoName(entry.name)) continue;
    const marker = readMarker(entry.name);
    if (!marker) continue;
    const container = DOCKER_NAME.test(marker.container || '') ? marker.container : activeContainer(entry.name);
    try { docker(['update', '--restart=no', container]); } catch { /* ignore */ }
    try { docker(['pause', container]); } catch { /* ignore */ }
    for (const n of (marker.networks || []).filter((x) => DOCKER_NAME.test(x))) {
      try { docker(['network', 'disconnect', n, container]); } catch { /* ignore */ }
    }
  }
}

module.exports = { QuarantineError, quarantine, release, getStatus, saveEvidence, evidencePath, reapplyAll };
