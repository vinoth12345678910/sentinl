// Splits an app's traffic between its stable container and a canary, by changing the weights of an nginx
// `upstream` block (docs/ROADMAP_ROUND2.md, canary deployment).
//
// scripts/nginx-config.sh writes the upstream block between two marker comments and remembers the config file in
// repos/<app>/nginx_conf.txt. This service rewrites ONLY the text between the markers:
//
//   # sentinel-upstream-begin
//   upstream sentinel_myapp { server 127.0.0.1:8080 weight=90; server 127.0.0.1:20011 weight=10; }
//   # sentinel-upstream-end
//
// Every change is tested with `nginx -t` before it is applied. If the test or the reload fails, the file is put back
// exactly as it was, so a bad change can never leave nginx with a broken configuration.

const fs = require('fs');
const { execFile } = require('child_process');

const BEGIN = '# sentinel-upstream-begin';
const END = '# sentinel-upstream-end';

class TrafficError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TrafficError';
    this.code = code; // NO_CONFIG | NO_UPSTREAM | INVALID | NGINX_TEST | NGINX_RELOAD
  }
}

// ---- running nginx (replaceable in tests) ---------------------------------------------------------------------

function defaultRunner(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code === undefined ? 1 : err.code) : 0, output: `${stdout || ''}${stderr || ''}`.trim() });
    });
  });
}
let runner = defaultRunner;
function setRunner(fn) { runner = fn || defaultRunner; }

function commandFromEnv(name, fallback) {
  const raw = process.env[name];
  const parts = raw ? raw.trim().split(/\s+/) : fallback;
  return { cmd: parts[0], args: parts.slice(1) };
}

async function testConfig() {
  const { cmd, args } = commandFromEnv('NGINX_TEST_CMD', ['nginx', '-t']);
  return runner(cmd, args);
}

async function reload() {
  const first = commandFromEnv('NGINX_RELOAD_CMD', ['nginx', '-s', 'reload']);
  let r = await runner(first.cmd, first.args);
  if (!r.ok && !process.env.NGINX_RELOAD_CMD) r = await runner('systemctl', ['reload', 'nginx']); // same fallback as nginx-config.sh
  return r;
}

// ---- the upstream block -----------------------------------------------------------------------------------------

/** Where the apps' ports are reachable from nginx: this machine, or the host when Sentinel runs in a container. */
function upstreamHost() { return process.env.APP_UPSTREAM_HOST || '127.0.0.1'; }

function validPort(p) {
  return Number.isInteger(p) && p >= 1 && p <= 65535;
}

/**
 * The text between the markers for a split. canaryPercent 0 = stable only, 100 = canary only, otherwise both with
 * weights (100 - p) and p (nginx weighted round robin).
 */
function renderUpstream({ name, stablePort, canaryPort, canaryPercent }) {
  if (!/^[A-Za-z0-9_]+$/.test(name || '')) throw new TrafficError('INVALID', 'Invalid upstream name');
  if (!validPort(stablePort)) throw new TrafficError('INVALID', 'Invalid stable port');
  const p = Number(canaryPercent);
  if (!Number.isInteger(p) || p < 0 || p > 100) throw new TrafficError('INVALID', 'canaryPercent must be a whole number from 0 to 100');
  const servers = [];
  const host = upstreamHost();
  if (p === 0) {
    servers.push(`    server ${host}:${stablePort};`);
  } else if (p === 100) {
    if (!validPort(canaryPort)) throw new TrafficError('INVALID', 'Invalid canary port');
    servers.push(`    server ${host}:${canaryPort};`);
  } else {
    if (!validPort(canaryPort)) throw new TrafficError('INVALID', 'Invalid canary port');
    servers.push(`    server ${host}:${stablePort} weight=${100 - p};`);
    servers.push(`    server ${host}:${canaryPort} weight=${p};`);
  }
  return `${BEGIN}\nupstream ${name} {\n${servers.join('\n')}\n}\n${END}`;
}

/** Does this nginx config have the Sentinel upstream block? Returns { upstream, text } or null. */
function inspectConfig(confPath) {
  let text;
  try { text = fs.readFileSync(confPath, 'utf8'); } catch { return null; }
  const b = text.indexOf(BEGIN);
  const e = text.indexOf(END);
  if (b === -1 || e === -1 || e < b) return null;
  const m = /upstream\s+([A-Za-z0-9_]+)\s*\{/.exec(text.slice(b, e));
  return m ? { upstream: m[1], text } : null;
}

/**
 * Apply a split. Throws TrafficError and leaves the file exactly as it was when anything goes wrong.
 */
async function applySplit({ confPath, stablePort, canaryPort, canaryPercent }) {
  if (!confPath) throw new TrafficError('NO_CONFIG', 'This app has no nginx configuration yet (deploy it once first)');
  const info = inspectConfig(confPath);
  if (!info) throw new TrafficError('NO_UPSTREAM', 'The nginx configuration of this app has no Sentinel upstream block: redeploy once so it is regenerated');

  const block = renderUpstream({ name: info.upstream, stablePort, canaryPort, canaryPercent });
  const b = info.text.indexOf(BEGIN);
  const e = info.text.indexOf(END) + END.length;
  const next = info.text.slice(0, b) + block + info.text.slice(e);
  if (next === info.text) return { changed: false };

  const original = info.text;
  const restore = async (alsoReload) => {
    try { fs.writeFileSync(confPath, original); } catch { /* nothing more we can do */ }
    if (alsoReload) await reload();
  };

  fs.writeFileSync(confPath, next);
  const test = await testConfig();
  if (!test.ok) {
    await restore(false);
    throw new TrafficError('NGINX_TEST', `nginx rejected the new configuration: ${test.output.slice(0, 200)}`);
  }
  const rel = await reload();
  if (!rel.ok) {
    await restore(true);
    throw new TrafficError('NGINX_RELOAD', `nginx could not be reloaded: ${rel.output.slice(0, 200)}`);
  }
  return { changed: true };
}

module.exports = { TrafficError, BEGIN, END, renderUpstream, inspectConfig, applySplit, setRunner };
