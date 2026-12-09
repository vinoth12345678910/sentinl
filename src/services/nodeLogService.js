// Node logs (docs/ROADMAP_ROUND2.md, step 8): the logs of the server Sentinel runs on, in one searchable view.
// "Node" = this one server. Admin only (node.view).
//
// Sources, collected every NODE_LOG_INTERVAL_SECONDS (default 15) and on demand:
//   sentinel    Sentinel's own events per app          repos/<app>/logs/sentinel.log
//   pipeline    clone / build / deploy output per app  repos/<app>/logs/pipeline.log
//   nginx       access and error logs                  NGINX_ACCESS_LOG, NGINX_ERROR_LOG (default /var/log/nginx/...)
//   docker      Docker events (start, die, oom, kill)  `docker events --since ... --until ...`
//   container   output of the apps' containers         `docker logs --since ... <container>`
//   process     Sentinel's own console log, if PM2 or systemd writes it to a file: SENTINEL_PROCESS_LOG
//
// Files are read from where the last collection stopped (offset and inode kept in node_log_cursors), so nothing is
// read twice and a rotated file starts again from the top. A file seen for the first time is read from its last
// 256 KB only. Every line goes through the same secret masking as app logs, plus link tokens in URLs.
// Kept for NODE_LOG_RETENTION_DAYS (default 7), at most NODE_LOG_MAX_ROWS (default 200,000).

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const config = require('../config');
const { getDb } = require('../db');
const { redactLine } = require('./logRedaction');
const { validateRepoName } = require('../middleware/validateInput');

const SOURCES = ['sentinel', 'pipeline', 'nginx', 'docker', 'container', 'process'];
const LEVELS = ['error', 'warn', 'info'];
const FIRST_READ_BYTES = 256 * 1024;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_LINE = 2000;

const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);
const retentionDays = () => Math.max(1, Number(env('NODE_LOG_RETENTION_DAYS', 7)) || 7);
const maxRows = () => Math.max(1000, Number(env('NODE_LOG_MAX_ROWS', 200000)) || 200000);
const dockerBin = () => env('DOCKER_BIN', 'docker');

// ---- small helpers -----------------------------------------------------------------------------------------------

function getCursor(name) {
  const r = getDb().prepare('SELECT value FROM node_log_cursors WHERE name = ?').get(name);
  if (!r) return null;
  try { return JSON.parse(r.value); } catch { return null; }
}
function setCursor(name, value) {
  getDb().prepare('INSERT INTO node_log_cursors (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value')
    .run(name, JSON.stringify(value));
}

// Link tokens travel in URL paths (rollback links, invites): never keep them.
const PATH_TOKENS = /(\/(?:rollback-links|rollback|invites?)\/)[^\s/?"']+/gi;
function clean(line, secretValues = []) {
  const s = String(line || '').replace(/\r$/, '').slice(0, MAX_LINE);
  return redactLine(s.replace(PATH_TOKENS, '$1[REDACTED]'), secretValues);
}

function guessLevel(line) {
  if (/\b(error|err|fatal|panic|exception|crit(ical)?|emerg|alert|oom|failed)\b/i.test(line)) return 'error';
  if (/\b(warn(ing)?|deprecated|retry(ing)?|timeout)\b/i.test(line)) return 'warn';
  return 'info';
}

function nginxAccessLevel(line) {
  const m = /"\s(\d{3})\s/.exec(line);
  if (!m) return 'info';
  const code = Number(m[1]);
  if (code >= 500) return 'error';
  if (code >= 400) return 'warn';
  return 'info';
}

function sentinelLine(line) {
  // [2026-12-04T10:00:00.000Z] [WARN] [deploy-x] message
  const m = /^\[([^\]]+)\]\s\[(\w+)\]\s/.exec(line);
  if (!m) return { at: null, level: guessLevel(line) };
  const lv = m[2].toLowerCase();
  return { at: m[1], level: lv.startsWith('err') ? 'error' : lv.startsWith('warn') ? 'warn' : 'info' };
}

function isoOr(at) {
  const t = at ? Date.parse(at) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : new Date().toISOString();
}

function run(cmd, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || (err && err.message) || '') });
    });
  });
}

/** New complete lines of a file since the last read. Handles rotation; reads at most MAX_READ_BYTES per call. */
function readNewLines(file, cursorName) {
  let st;
  try { st = fs.statSync(file); } catch { return { lines: [], missing: true }; }
  const cur = getCursor(cursorName);
  let offset;
  if (!cur) offset = Math.max(0, st.size - FIRST_READ_BYTES); // first sight: only the recent end of a big file
  else if (cur.ino !== st.ino || st.size < cur.offset) offset = 0; // rotated or truncated: a new file, from the top
  else offset = cur.offset;
  const len = Math.min(st.size - offset, MAX_READ_BYTES);
  if (len <= 0) { setCursor(cursorName, { ino: st.ino, offset }); return { lines: [] }; }
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, len, offset); } finally { fs.closeSync(fd); }
  const text = buf.toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  if (lastNl === -1) { setCursor(cursorName, { ino: st.ino, offset }); return { lines: [] }; } // half a line: wait
  let body = text.slice(0, lastNl);
  // Starting in the middle of a file (first read of a big file): drop the partial first line.
  if (!cur && offset > 0) body = body.slice(body.indexOf('\n') + 1);
  setCursor(cursorName, { ino: st.ino, offset: offset + Buffer.byteLength(text.slice(0, lastNl + 1)) });
  return { lines: body.split('\n').filter((l) => l.trim()) };
}

// ---- collectors ----------------------------------------------------------------------------------------------------

function appDirs() {
  try { return fs.readdirSync(config.REPOS_BASE_PATH).filter((d) => validateRepoName(d) && fs.existsSync(path.join(config.REPOS_BASE_PATH, d, 'logs'))); } catch { return []; }
}

function collectAppFiles(rows, status) {
  const { getAppSecretValues } = require('./runtimeLogService');
  for (const app of appDirs()) {
    const secrets = getAppSecretValues(app);
    for (const [source, file] of [['sentinel', 'sentinel.log'], ['pipeline', 'pipeline.log']]) {
      const { lines } = readNewLines(path.join(config.REPOS_BASE_PATH, app, 'logs', file), `${source}:${app}`);
      for (const l of lines) {
        const p = source === 'sentinel' ? sentinelLine(l) : { at: null, level: guessLevel(l) };
        rows.push({ at: isoOr(p.at), source, level: p.level, app, message: clean(l, secrets) });
      }
    }
  }
  status.sentinel = { ok: true }; status.pipeline = { ok: true };
}

function collectFile(rows, status, source, file, levelFn, label) {
  if (!file) return;
  const { lines, missing } = readNewLines(file, `${source}:${file}`);
  if (missing) { status[label || source] = { ok: false, reason: `${file} not found` }; return; }
  for (const l of lines) rows.push({ at: new Date().toISOString(), source, level: levelFn(l), app: null, message: clean(l) });
  status[label || source] = { ok: true };
}

async function collectDocker(rows, status) {
  const now = Math.floor(Date.now() / 1000);
  const cur = getCursor('docker:events');
  const since = cur && Number.isInteger(cur.until) ? cur.until : now - 3600;
  if (since >= now) return;
  const r = await run(dockerBin(), ['events', '--since', String(since), '--until', String(now), '--format', '{{json .}}']);
  if (!r.ok) { status.docker = { ok: false, reason: (r.err.split('\n')[0] || 'docker not available').slice(0, 200) }; return; }
  for (const l of r.out.split('\n').filter(Boolean)) {
    let e; try { e = JSON.parse(l); } catch { continue; }
    const action = String(e.Action || e.status || '');
    const name = (e.Actor && e.Actor.Attributes && e.Actor.Attributes.name) || e.from || e.id || '';
    const level = /^(die|oom|kill)$/.test(action) ? (action === 'kill' ? 'warn' : 'error') : (/^(stop|pause)$/.test(action) ? 'warn' : 'info');
    const exit = e.Actor && e.Actor.Attributes && e.Actor.Attributes.exitCode;
    const at = e.timeNano ? new Date(Number(BigInt(e.timeNano) / 1000000n)).toISOString() : isoOr(e.time ? e.time * 1000 : null);
    rows.push({ at, source: 'docker', level, app: appOfContainer(name), message: clean(`${e.Type || 'container'} ${action} ${name}${exit !== undefined ? ` (exit ${exit})` : ''}`) });
  }
  setCursor('docker:events', { until: now });
  status.docker = { ok: true };
}

function knownApps() {
  try { return new Set(getDb().prepare('SELECT repo_name FROM app_configs').all().map((r) => r.repo_name)); } catch { return new Set(); }
}
function appOfContainer(name) {
  const apps = knownApps();
  if (apps.has(name)) return name;
  const base = String(name).replace(/-(canary|preview-.+)$/, '');
  return apps.has(base) ? base : null;
}

async function collectContainers(rows, status) {
  const { getAppSecretValues } = require('./runtimeLogService');
  const r = await run(dockerBin(), ['ps', '--format', '{{.Names}}']);
  if (!r.ok) { status.container = { ok: false, reason: (r.err.split('\n')[0] || 'docker not available').slice(0, 200) }; return; }
  const now = Math.floor(Date.now() / 1000);
  const secretsCache = new Map();
  for (const name of r.out.split('\n').map((s) => s.trim()).filter(Boolean)) {
    const app = appOfContainer(name);
    if (!app || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) continue; // only Sentinel's apps
    if (!secretsCache.has(app)) secretsCache.set(app, getAppSecretValues(app));
    const secrets = secretsCache.get(app);
    const cur = getCursor(`container:${name}`);
    const since = cur && Number.isInteger(cur.until) ? cur.until : now - 300;
    const lr = await run(dockerBin(), ['logs', '--since', String(since), '--until', String(now), '--tail', '500', name]);
    const text = `${lr.out}${lr.err && lr.ok ? lr.err : ''}`;
    for (const l of text.split('\n').filter((x) => x.trim())) rows.push({ at: new Date().toISOString(), source: 'container', level: guessLevel(l), app, message: clean(l, secrets) });
    setCursor(`container:${name}`, { until: now });
  }
  status.container = { ok: true };
}

// ---- collect, store, prune ---------------------------------------------------------------------------------------

let lastRun = null; // { at, added, status }
let running = false;

async function collect() {
  if (running) return lastRun;
  running = true;
  const rows = [];
  const status = {};
  try {
    collectAppFiles(rows, status);
    collectFile(rows, status, 'nginx', env('NGINX_ACCESS_LOG', '/var/log/nginx/access.log'), nginxAccessLevel, 'nginx_access');
    collectFile(rows, status, 'nginx', env('NGINX_ERROR_LOG', '/var/log/nginx/error.log'), (l) => (/\[(warn|notice)\]/.test(l) ? 'warn' : /\[(error|crit|alert|emerg)\]/.test(l) ? 'error' : guessLevel(l)), 'nginx_error');
    if (process.env.SENTINEL_PROCESS_LOG) collectFile(rows, status, 'process', process.env.SENTINEL_PROCESS_LOG, guessLevel);
    if (env('NODE_LOG_DOCKER', '1') !== '0') {
      await collectDocker(rows, status);
      await collectContainers(rows, status);
    }
    const db = getDb();
    const insert = db.prepare('INSERT INTO node_logs (at, source, level, app, message) VALUES (?, ?, ?, ?, ?)');
    db.transaction(() => { for (const r of rows) insert.run(r.at, r.source, r.level, r.app, r.message); })();
    prune();
    lastRun = { at: new Date().toISOString(), added: rows.length, status };
  } catch (err) {
    lastRun = { at: new Date().toISOString(), added: rows.length, status, error: err.message };
  } finally {
    running = false;
  }
  return lastRun;
}

function prune() {
  const db = getDb();
  const cutoff = new Date(Date.now() - retentionDays() * 86400000).toISOString();
  db.prepare('DELETE FROM node_logs WHERE at < ?').run(cutoff);
  const count = db.prepare('SELECT COUNT(*) AS c FROM node_logs').get().c;
  if (count > maxRows()) {
    db.prepare('DELETE FROM node_logs WHERE id IN (SELECT id FROM node_logs ORDER BY id ASC LIMIT ?)').run(count - maxRows());
  }
}

// ---- reading --------------------------------------------------------------------------------------------------------

function whereFor(f = {}) {
  const where = []; const params = [];
  if (SOURCES.includes(f.source)) { where.push('source = ?'); params.push(f.source); }
  if (LEVELS.includes(f.level)) { where.push('level = ?'); params.push(f.level); }
  if (typeof f.app === 'string' && validateRepoName(f.app)) { where.push('app = ?'); params.push(f.app); }
  if (typeof f.q === 'string' && f.q.trim()) {
    where.push("message LIKE ? ESCAPE '\\'");
    params.push(`%${f.q.trim().slice(0, 200).replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  return { where, params };
}

/**
 * Newest first by default. after_id = only lines newer than that id, oldest first (live tail).
 * before_id = older page.
 */
function list(f = {}) {
  const db = getDb();
  const limit = Math.min(Math.max(parseInt(f.limit, 10) || 200, 1), 1000);
  const { where, params } = whereFor(f);
  const after = parseInt(f.after_id, 10);
  const before = parseInt(f.before_id, 10);
  let rows;
  if (Number.isInteger(after) && after >= 0) {
    rows = db.prepare(`SELECT * FROM node_logs WHERE ${[...where, 'id > ?'].join(' AND ')} ORDER BY id ASC LIMIT ?`).all(...params, after, limit);
  } else {
    const w = Number.isInteger(before) && before > 0 ? [...where, 'id < ?'] : where;
    const p = Number.isInteger(before) && before > 0 ? [...params, before] : params;
    rows = db.prepare(`SELECT * FROM node_logs ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...p, limit);
  }
  return { lines: rows, last_run: lastRun };
}

function summary() {
  const db = getDb();
  const since = new Date(Date.now() - 86400000).toISOString();
  const bySource = db.prepare('SELECT source, level, COUNT(*) AS c FROM node_logs WHERE at >= ? GROUP BY source, level').all(since);
  const sources = {};
  for (const s of SOURCES) sources[s] = { error: 0, warn: 0, info: 0 };
  for (const r of bySource) if (sources[r.source]) sources[r.source][r.level] = r.c;
  const apps = db.prepare('SELECT DISTINCT app FROM node_logs WHERE app IS NOT NULL ORDER BY app LIMIT 200').all().map((r) => r.app);
  const errors24h = bySource.filter((r) => r.level === 'error').reduce((a, r) => a + r.c, 0);
  return { sources, apps, errors_24h: errors24h, retention_days: retentionDays(), last_run: lastRun };
}

/** Plain text download of the filtered lines (newest last), at most 20,000. */
function download(f = {}) {
  const db = getDb();
  const { where, params } = whereFor(f);
  const rows = db.prepare(`SELECT * FROM node_logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT 20000`).all(...params).reverse();
  return rows.map((r) => `${r.at} ${r.level.toUpperCase().padEnd(5)} ${r.source}${r.app ? `/${r.app}` : ''} ${r.message}`).join('\n') + (rows.length ? '\n' : '');
}

let timer = null;
function startCollector() {
  if (timer) return;
  const every = Math.max(5, Number(env('NODE_LOG_INTERVAL_SECONDS', 15)) || 15) * 1000;
  collect().catch(() => {});
  timer = setInterval(() => { collect().catch(() => {}); }, every);
  timer.unref();
}
function stopCollector() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = { SOURCES, LEVELS, collect, list, summary, download, prune, startCollector, stopCollector, clean, guessLevel };
