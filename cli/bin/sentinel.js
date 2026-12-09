#!/usr/bin/env node
// Sentinel CLI (sentinel-cloud) — zero-dependency Node 18+ CLI.
// Controls the local Sentinel Docker container (`up`/`down`) and talks to any Sentinel server over HTTP/SSE.
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const CONFIG_DIR = process.env.SENTINEL_CONFIG_DIR || path.join(os.homedir(), '.sentinel');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const DEFAULT_URL = 'http://localhost:3000';
const PKG = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')); } catch { return {}; } })();
const VERSION = PKG.version || '0.0.0';
// The image is built from the source that ships inside this package, so installing the package is all it takes (no
// registry). SENTINEL_IMAGE / --image points at a ready-made image instead.
const DEFAULT_IMAGE = process.env.SENTINEL_IMAGE || `sentinel:${VERSION}`;
const VOLUME = 'sentinel-data';

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}

function saveConfig(patch) {
  const prev = loadConfig();
  const next = Object.assign({}, prev, patch);
  if (patch.url && prev.url && prev.url.replace(/\/+$/, '') !== String(patch.url).replace(/\/+$/, '') && patch.token === undefined) {
    const targetSess = (prev.sessions && prev.sessions[String(patch.url).replace(/\/+$/, '')]) || {};
    next.token = targetSess.token || null;
    next.refreshToken = targetSess.refreshToken || null;
    next.username = targetSess.username || null;
  }
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch {}
  return next;
}

function getSession(cfg, url) {
  if (cfg.url && cfg.url.replace(/\/+$/, '') === url && (cfg.token !== undefined || cfg.refreshToken !== undefined)) {
    return { token: cfg.token, refreshToken: cfg.refreshToken, username: cfg.username };
  }
  const sessions = cfg.sessions && typeof cfg.sessions === 'object' ? cfg.sessions : {};
  return sessions[url] || {};
}

function saveSession(url, patch) {
  const cfg = loadConfig();
  const sessions = cfg.sessions && typeof cfg.sessions === 'object' ? { ...cfg.sessions } : {};
  const merged = Object.assign({}, getSession(cfg, url), patch);
  sessions[url] = merged;
  return saveConfig({ url, token: merged.token ?? null, refreshToken: merged.refreshToken ?? null, username: merged.username ?? null, sessions });
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (argv[i + 1] && !argv[i + 1].startsWith('--') && argv[i + 1] !== '-f' && argv[i + 1] !== '-h') {
        // A value may start with a single "-" (invite tokens are base64url, so some do): only another flag ends it.
        flags[a.slice(2)] = argv[++i];
      } else {
        flags[a.slice(2)] = true;
      }
    } else if (a === '-f') {
      flags.follow = true;
    } else if (a === '-h') {
      flags.help = true;
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if (hidden && process.stdin.isTTY) {
      const orig = rl._writeToOutput;
      rl._writeToOutput = (s) => { if (s.includes(question) || s === '\r\n' || s === '\n') orig.call(rl, s); };
    }
    rl.question(question, (ans) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(hidden ? ans : ans.trim()); });
  });
}

function serverUrl(flags) {
  const raw = flags.url || process.env.SENTINEL_URL || loadConfig().url || DEFAULT_URL;
  return raw.replace(/\/+$/, '');
}

// The server sends the long-lived session in an httpOnly `refreshToken` cookie. The CLI keeps it (mode 600 file)
// and uses it to get a new 15-minute access token, so a login lasts days instead of 15 minutes.
function refreshTokenFrom(headers) {
  const all = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [headers.get('set-cookie') || ''];
  for (const c of all) {
    const m = /(?:^|[,;\s])refreshToken=([^;,\s]+)/.exec(c || '');
    if (m) return m[1];
  }
  return null;
}

async function renewSession(flags) {
  const url = serverUrl(flags);
  const sess = getSession(loadConfig(), url);
  if (!sess.refreshToken) return false;
  try {
    const res = await fetch(`${url}/auth/refresh`, { method: 'POST', headers: { Cookie: `refreshToken=${sess.refreshToken}` } });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    if (!data || !data.accessToken) return false;
    // The server rotates the refresh token on every use: keep the new one.
    saveSession(url, { token: data.accessToken, refreshToken: refreshTokenFrom(res.headers) || sess.refreshToken });
    return true;
  } catch { return false; }
}

async function api(method, endpoint, { body, flags = {}, auth = true, capture, retried = false } = {}) {
  const url = serverUrl(flags);
  const sess = getSession(loadConfig(), url);
  const headers = {};
  let usingToken = false;
  if (auth) {
    const key = process.env.SENTINEL_API_KEY || flags['api-key'];
    if (key) headers['x-api-key'] = key;
    else if (sess.token) { headers.Authorization = `Bearer ${sess.token}`; usingToken = true; }
    else throw new Error('Not logged in. Run `sentinel login` or `sentinel signup` first.');
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${url}${endpoint}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (capture) capture.refreshToken = refreshTokenFrom(res.headers);
  if (res.status === 401 && usingToken && !retried && await renewSession(flags)) {
    return api(method, endpoint, { body, flags, auth, capture, retried: true });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.message || `HTTP ${res.status} on ${method} ${endpoint}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function die(msg) {
  console.error(`Error: ${msg}`);
  process.exit(1);
}

// ---- Docker lifecycle commands ------------------------------------------------

// Where the server's source and Dockerfile are: inside this package (app/), or the repository when run from a checkout.
function findContext() {
  for (const dir of [path.join(__dirname, '..', 'app'), path.join(__dirname, '..', '..')]) {
    if (fs.existsSync(path.join(dir, 'Dockerfile')) && fs.existsSync(path.join(dir, 'server.js'))) return dir;
  }
  return null;
}

function docker(args, opts = {}) { return cp.spawnSync('docker', args, { encoding: 'utf8', ...opts }); }

function requireDocker() {
  const info = docker(['info', '--format', '{{.ServerVersion}}']);
  if (info.error || info.status !== 0) {
    die('Docker is not running. Install or start Docker Desktop / Docker Engine first, then run `sentinel up` again.');
  }
}

/** Build the image from the bundled source. The npm package ships the dashboard already built, so only that is used. */
function buildImage(image) {
  const ctx = findContext();
  if (!ctx) die('This install has no server source to build from. Use a ready-made image: `sentinel up --image <name>`.');
  const prebuilt = fs.existsSync(path.join(ctx, '.sentinel-package')) && fs.existsSync(path.join(ctx, 'frontend', 'out', 'index.html'));
  console.log(`Building ${image} from ${ctx} (a few minutes the first time)...`);
  const args = ['build', '-t', image, ...(prebuilt ? ['--build-arg', 'FRONTEND=prebuilt'] : []), ctx];
  if (docker(args, { stdio: 'inherit' }).status !== 0) die('The image build failed. See the output above.');
}

function ensureImage(image, flags) {
  if (docker(['image', 'inspect', image], { stdio: 'ignore' }).status === 0 && !flags.rebuild) return;
  if (flags.image || process.env.SENTINEL_IMAGE) {
    console.log(`Pulling ${image}...`);
    if (docker(['pull', image], { stdio: 'inherit' }).status !== 0) die(`Image "${image}" was not found locally or on its registry.`);
    return;
  }
  buildImage(image);
}

/** The `docker run` arguments: everything in one /data volume, no secrets on the command line (the server makes its own). */
function upArgs({ name, image, port, bind, flags }) {
  const args = [
    'run', '-d', '--name', name, '--restart', 'unless-stopped',
    '-p', `${bind}:${port}:3000`,
    '-v', '/var/run/docker.sock:/var/run/docker.sock',
    '-v', `${flags.volume || VOLUME}:/data`,
    '--add-host=host.docker.internal:host-gateway',
  ];
  // Without a Cloudflare tunnel, publish the nginx inside the container (apps are served by hostname from there)
  if (flags['http-port']) args.push('-p', `${bind}:${Number(flags['http-port'])}:8080`);
  if (flags['public-url']) args.push('-e', `PUBLIC_URL=${flags['public-url']}`);
  if (flags['allowed-hosts']) args.push('-e', `ALLOWED_HOSTS=${flags['allowed-hosts']}`);
  if (flags['admin-user'] && flags['admin-pass']) args.push('-e', `ADMIN_USERNAME=${flags['admin-user']}`, '-e', `ADMIN_PASSWORD=${flags['admin-pass']}`);
  args.push(image);
  return args;
}

async function cmdUp(flags) {
  requireDocker();
  const port = Number(flags.port) || 3000;
  const name = flags.name || 'sentinel';
  const image = flags.image || DEFAULT_IMAGE;
  const bind = flags.bind || '0.0.0.0';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) die('Invalid --name');
  if (flags.volume && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(flags.volume)) die('Invalid --volume');
  if (flags['http-port'] !== undefined && !(Number(flags['http-port']) >= 1 && Number(flags['http-port']) <= 65535)) die('Invalid --http-port');
  if (!/^[0-9a-fA-F:.]+$/.test(bind)) die('Invalid --bind: use an IP address such as 127.0.0.1');

  ensureImage(image, flags);
  docker(['rm', '-f', name], { stdio: 'ignore' });
  const run = docker(upArgs({ name, image, port, bind, flags }));
  if (run.status !== 0) die((run.stderr || run.stdout || 'docker run failed').trim());

  const url = `http://localhost:${port}`;
  saveConfig({ url, containerName: name, volume: flags.volume || VOLUME });

  process.stdout.write(`Starting Sentinel (${name}) on ${url}`);
  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    try { up = (await fetch(`${url}/health`)).ok; } catch { /* not yet */ }
    if (!up) { process.stdout.write('.'); await sleep(500); }
  }
  if (!up) die(`\nIt did not become healthy in a minute. See: docker logs ${name}`);
  console.log(' ready!\n');
  console.log(`  Dashboard:  ${url}/sentinel`);

  // The first account becomes the Owner. Offer to create it now (only when someone is at the keyboard).
  let first = false;
  try { first = (await (await fetch(`${url}/auth/signup-status`)).json()).first_user === true; } catch { /* ignore */ }
  if (first && !flags['no-signup'] && process.stdin.isTTY && !(flags['admin-user'] && flags['admin-pass'])) {
    console.log('\nCreate the Owner account (the first account is the Owner; add people later with invite links):');
    await cmdSignup([url], flags);
  } else if (first) {
    console.log('  Next:       sentinel signup        (the first account becomes the Owner)');
  }
  console.log('\n  Next steps: sentinel github client-id <id>, then sentinel github login');
  console.log('              sentinel domain cloudflare yourdomain.com   (a public address per app, with HTTPS)');
  console.log('              sentinel deploy https://github.com/you/repo');
}

function cmdBuild(flags) {
  requireDocker();
  if (flags.where) { console.log(findContext() || '(no server source in this install)'); return; }
  buildImage(flags.image || DEFAULT_IMAGE);
  console.log('Done. Start it with: sentinel up');
}

function cmdDown(flags) {
  const name = flags.name || loadConfig().containerName || 'sentinel';
  const r = docker(['rm', '-f', name]);
  if (r.status !== 0) die(`Could not stop container "${name}": ${(r.stderr || '').trim()}`);
  console.log(`Stopped "${name}". Your data is kept in the "${loadConfig().volume || VOLUME}" volume: \`sentinel up\` brings everything back.`);
}

async function cmdStatus(flags) {
  const cfg = loadConfig();
  const url = serverUrl(flags);
  let health = 'unreachable';
  try {
    const r = await fetch(`${url}/health`);
    health = r.ok ? 'healthy (200)' : `HTTP ${r.status}`;
  } catch {}
  console.log(`Server:    ${url} (${health})`);
  console.log(`Dashboard: ${url}/sentinel`);
  console.log(`User:      ${getSession(cfg, url).username || '(not logged in)'}`);
}

// ---- Auth commands ------------------------------------------------------------

async function cmdLogin(pos, flags) {
  const url = (pos[0] || flags.url || process.env.SENTINEL_URL || loadConfig().url || DEFAULT_URL).replace(/\/+$/, '');
  const username = flags.username || await ask('Username: ');
  const password = flags.password || await ask('Password: ', true);
  const capture = {};
  const res = await api('POST', '/auth/login', { body: { username, password }, flags: { ...flags, url }, auth: false, capture });
  const token = res.accessToken || res.token;
  if (!token) die('Server did not return an access token');
  saveSession(url, { token, refreshToken: capture.refreshToken || null, username: res.user?.username || username });
  console.log(`Logged in as ${res.user?.username || username} (${res.user?.role || 'member'}) at ${url}`);
}

async function cmdSignup(pos, flags) {
  const url = (pos[0] || flags.url || process.env.SENTINEL_URL || loadConfig().url || DEFAULT_URL).replace(/\/+$/, '');
  const username = flags.username || await ask('Username: ');
  const email = flags.email || await ask('Email: ');
  const password = flags.password || await ask('Password (8+ chars): ', true);
  const body = { username, email, password };
  if (flags.invite) body.invite = flags.invite; // the API reads `invite` (routes/auth.js)
  const capture = {};
  const res = await api('POST', '/auth/register', { body, flags: { ...flags, url }, auth: false, capture });
  const token = res.accessToken || res.token;
  if (token) saveSession(url, { token, refreshToken: capture.refreshToken || null, username: res.user?.username || username });
  console.log(`Signed up as ${res.user?.username || username} (${res.user?.role || 'owner'}) at ${url}`);
}

// ---- App & Deploy commands ----------------------------------------------------

function parseRepoTarget(target, customName) {
  try {
    const u = new URL(target);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && /^(?:www\.)?github\.com$/i.test(u.hostname)) {
      const segs = u.pathname.replace(/\/+$/, '').replace(/\.git$/i, '').split('/').filter(Boolean);
      if (segs.length >= 2) {
        const clean = `https://github.com/${segs[0]}/${segs[1]}`;
        return { isUrl: true, repoUrl: `${clean}.git`, repoName: customName || segs[1] };
      }
    }
  } catch { /* not a URL */ }
  return { isUrl: false, repoUrl: null, repoName: customName || target };
}

async function cmdApps(flags) {
  const apps = await api('GET', '/apps', { flags });
  if (!Array.isArray(apps) || apps.length === 0) {
    console.log('No apps yet. Run `sentinel deploy https://github.com/owner/repo --public`');
    return;
  }
  console.log('NAME'.padEnd(22) + 'STATUS'.padEnd(18) + 'PORT'.padEnd(8) + 'REPO');
  for (const a of apps) {
    console.log(
      String(a.repo_name || '').padEnd(22)
      + String(a.status || 'inactive').padEnd(18)
      + String(a.host_port || '-').padEnd(8)
      + (a.repo_url || '-')
    );
  }
}

async function cmdDeploy(pos, flags) {
  const target = pos[0];
  if (!target) die('Usage: sentinel deploy <github-url|app-name> [--name app] [--branch main] [--port 3000] [--public]');
  const { isUrl, repoUrl, repoName } = parseRepoTarget(target, flags.name);
  const branch = flags.branch || 'main';
  const containerPort = Number(flags.port) || 3000;

  let deploymentId = null;
  let exists = false;
  try {
    await api('GET', `/apps/${encodeURIComponent(repoName)}`, { flags });
    exists = true;
  } catch (e) {
    if (e.status !== 404) throw e;
  }

  if (!exists) {
    if (!isUrl) die(`App "${repoName}" not found. Pass a GitHub URL to import and deploy it.`);
    console.log(`Importing ${repoName} from ${repoUrl}...`);
    const created = await api('POST', '/apps/import', {
      // No --branch: the repository's own default branch is used.
      body: { repo_name: repoName, repo_url: repoUrl, container_port: containerPort, health_path: flags.health || '/health', ...(flags.branch ? { branch: flags.branch } : {}) },
      flags,
    });
    // The import already starts the first deployment (its id is inside `app`): starting another here deployed twice.
    deploymentId = (created.app && created.app.deployment_id) || null;
    if (created.webhook && !created.webhook.registered && created.webhook.message) console.log(`Note: ${created.webhook.message}`);
    if (created.pending_approval) { console.log('Imported. The first production deploy is waiting for an owner to approve it (Dashboard, the app, Overview).'); return; }
    if (!deploymentId) {
      const trig = await api('POST', `/apps/${encodeURIComponent(repoName)}/deploy`, { body: { branch }, flags });
      deploymentId = trig.deployment_id;
    }
  } else {
    console.log(`Triggering deploy for ${repoName} (branch: ${branch})...`);
    const trig = await api('POST', `/apps/${encodeURIComponent(repoName)}/deploy`, { body: { branch }, flags });
    if (trig.state === 'AWAITING_APPROVAL') { console.log(trig.message); return; }
    deploymentId = trig.deployment_id;
  }

  console.log(`Deployment: ${deploymentId}`);
  let seenLines = 0;
  let finalDep = null;
  const terminal = new Set(['SUCCESS', 'FAILED', 'FAILED_AT_CLONE', 'FAILED_AT_PREFLIGHT', 'FAILED_AT_BUILD', 'FAILED_AT_DEPLOY', 'FAILED_AT_VERIFY', 'FAILED_AT_SPAWN', 'FAILED_AT_CANARY', 'ROLLED_BACK', 'REJECTED', 'AWAITING_APPROVAL', 'CANCELLED']);

  if (!flags['no-wait'] && deploymentId) {
    for (let i = 0; i < 300; i++) {
      const logRes = await api('GET', `/deployments/${encodeURIComponent(deploymentId)}/logs`, { flags }).catch(() => null);
      if (logRes && Array.isArray(logRes.logs) && logRes.logs.length > seenLines) {
        for (const l of logRes.logs.slice(seenLines)) console.log(`  ${l}`);
        seenLines = logRes.logs.length;
      }
      try {
        finalDep = await api('GET', `/deployments/${encodeURIComponent(deploymentId)}`, { flags });
      } catch (e) {
        if (e.status === 429) { await sleep(5000); continue; }
        throw e;
      }
      if (terminal.has(finalDep.state)) break;
      await sleep(2500);
    }
    const sha = finalDep?.commit_hash ? ` (${finalDep.commit_hash.slice(0, 7)})` : '';
    console.log(`\nState: ${finalDep?.state || 'UNKNOWN'}${sha}`);
    if (finalDep?.failure_reason) console.log(`Reason: ${finalDep.failure_reason}`);
    if (finalDep?.state !== 'SUCCESS') process.exit(1);
  }

  const appCfg = await api('GET', `/apps/${encodeURIComponent(repoName)}`, { flags }).catch(() => null);
  if (appCfg?.host_port) console.log(`Local URL: http://localhost:${appCfg.host_port}`);
  console.log(`Dashboard: ${serverUrl(flags)}/sentinel/dashboard/apps/${encodeURIComponent(repoName)}`);

  if (flags.public) {
    console.log('Opening Cloudflare public tunnel...');
    const t = await api('POST', `/apps/${encodeURIComponent(repoName)}/tunnel`, {
      body: { enabled: true, mode: 'quick', hours: Number(flags.hours) || 24 },
      flags,
    });
    if (t.url) console.log(`Public URL: ${t.url}`);
  }
}

async function cmdTunnel(pos, flags) {
  const [repoName, action = 'status'] = pos;
  if (!repoName) die('Usage: sentinel tunnel <app> [status|on|off] [--hours 24] [--token <eyJ...> --public-url https://...]');
  if (action === 'status') {
    const s = await api('GET', `/apps/${encodeURIComponent(repoName)}/tunnel`, { flags });
    console.log(JSON.stringify({ status: s.status, mode: s.mode, url: s.url, expires_at: s.expires_at, has_token: s.has_token }, null, 2));
    return;
  }
  if (action === 'off') {
    await api('POST', `/apps/${encodeURIComponent(repoName)}/tunnel`, { body: { enabled: false, clear_token: Boolean(flags.forget) }, flags });
    console.log(`Tunnel switched off for ${repoName}.`);
    return;
  }
  if (action === 'on') {
    const body = flags.token || flags.named
      ? { enabled: true, mode: 'named', ...(flags.token ? { token: flags.token } : {}), ...(flags['public-url'] ? { public_url: flags['public-url'] } : {}) }
      : { enabled: true, mode: 'quick', hours: Number(flags.hours) || 24 };
    const s = await api('POST', `/apps/${encodeURIComponent(repoName)}/tunnel`, { body, flags });
    console.log(`Tunnel ${s.status} (${s.mode})${s.url ? `: ${s.url}` : ''}`);
    return;
  }
  die(`Unknown tunnel action "${action}". Use status, on, or off.`);
}

// sentinel github                      status: is GitHub set up, are you connected, can GitHub reach this server
// sentinel github login                connect your GitHub account with a device code (works behind NAT)
// sentinel github client-id <id>       (owner) save the GitHub OAuth app's Client ID once
// sentinel github webhook <app>        (re)register the push webhook for an app
// The central account service runs from the same image: `sentinel central up|down`
async function cmdCentral(pos, flags) {
  const [action = 'up'] = pos;
  const name = flags.name || 'sentinel-central';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) die('Invalid --name');
  requireDocker();
  if (action === 'down') {
    const r = docker(['rm', '-f', name]);
    if (r.status !== 0) die(`Could not stop "${name}": ${(r.stderr || '').trim()}`);
    return console.log(`Stopped "${name}". Accounts are kept in the "${flags.volume || 'sentinel-central-data'}" volume.`);
  }
  if (action !== 'up') die('Usage: sentinel central up [--port 4100] [--bind 0.0.0.0] [--public-url https://..] [--no-signup]   |   sentinel central down');
  const port = Number(flags.port) || 4100;
  const bind = flags.bind || '0.0.0.0';
  const image = flags.image || DEFAULT_IMAGE;
  const volume = flags.volume || 'sentinel-central-data';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(volume)) die('Invalid --volume');
  if (!/^[0-9a-fA-F:.]+$/.test(bind)) die('Invalid --bind: use an IP address such as 127.0.0.1');
  ensureImage(image, flags);
  docker(['rm', '-f', name], { stdio: 'ignore' });
  const args = ['run', '-d', '--name', name, '--restart', 'unless-stopped', '-p', `${bind}:${port}:4100`, '-v', `${volume}:/data`,
    '-e', 'CP_PORT=4100', '-e', 'CP_DATA=/data/control-plane'];
  if (flags['public-url']) args.push('-e', `CP_PUBLIC_URL=${flags['public-url']}`);
  if (flags['no-signup']) args.push('-e', 'CP_OPEN_SIGNUP=0');
  args.push(image, 'node', 'control-plane/server.js');
  const run = docker(args);
  if (run.status !== 0) die((run.stderr || run.stdout || 'docker run failed').trim());
  const url = `http://localhost:${port}`;
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(`${url}/health`)).ok; } catch { /* not yet */ } if (!up) await sleep(500); }
  if (!up) die(`It did not become healthy. See: docker logs ${name}`);
  console.log(`Central account service is running on ${url}`);
  console.log('Put it behind HTTPS (a Cloudflare tunnel or a reverse proxy), then on each Sentinel server run:');
  console.log(`  sentinel link --central https://your-account-address`);
}

function cmdDesktop(flags) {
  const dir = ['desktop', path.join('..', 'desktop')].map((d) => path.join(__dirname, '..', d)).concat(path.join(__dirname, '..', '..', 'desktop'))
    .find((d) => fs.existsSync(path.join(d, 'main.js')));
  if (!dir) die('This install has no desktop app folder.');
  if (flags.where) return console.log(dir);
  console.log(`The desktop app is in ${dir}\nStart it with:\n  cd "${dir}" && npm install && npm start`);
  return undefined;
}

async function cmdLink(pos, flags) {
  const [action = 'link'] = pos;
  if (action === 'status') {
    const s = await api('GET', '/central/status', { flags });
    console.log(s.linked ? `Linked as "${s.name}" (${s.url || 'no public address'}), ${s.connected_accounts} connected account(s)` : `Not linked${s.pending ? ' (a link code is waiting for approval)' : ''}.`);
    if (s.central_url) console.log(`Central service: ${s.central_url}`);
    return;
  }
  if (action === 'unlink') {
    await api('DELETE', '/central', { flags });
    return console.log('Unlinked. Local logins are unchanged.');
  }
  const f = await api('POST', '/central/link/start', { body: { central: flags.central, name: flags.name, url: flags['public-url'] }, flags });
  console.log(`\nOpen ${f.verification_url}\nand confirm the code:\n\n    ${f.user_code}\n\nWaiting for approval...`);
  const until = Date.now() + f.expires_in * 1000;
  while (Date.now() < until) {
    await sleep((f.interval + 0.3) * 1000);
    const r = await api('POST', '/central/link/poll', { flags });
    if (r.state === 'linked') return console.log('Linked. People can now use "Sign in with your Sentinel account" (connect it under Admin, Central account).');
    if (r.state === 'expired') break;
  }
  die('The code expired. Run `sentinel link` again.');
}

async function cmdGithub(pos, flags) {
  const [action = 'status', a] = pos;
  if (action === 'status') {
    const s = await api('GET', '/github/status', { flags });
    console.log(`GitHub sign-in set up: ${s.device_flow ? 'yes (device code)' : s.web_flow ? 'yes (redirect)' : 'no  (an owner runs: sentinel github client-id <id>)'}`);
    console.log(`You are connected:     ${s.connected ? `yes (${s.username})` : s.needs_reconnect ? `NO: GitHub rejected the saved token for ${s.username}. Run: sentinel github login` : 'no  (run: sentinel github login)'}`);
    console.log(`GitHub can reach us:   ${s.webhook_ready ? `yes (${s.public_url})` : 'no  (connect a domain: sentinel domain cloudflare <domain>)'}`);
    return;
  }
  if (action === 'client-id') {
    if (!a) die('Usage: sentinel github client-id <GitHub OAuth app Client ID>   (enable "Device Flow" on that app)');
    await api('PUT', '/settings/github', { body: { client_id: a }, flags });
    console.log('Saved. Everyone can now run: sentinel github login');
    return;
  }
  if (action === 'login') {
    const f = await api('POST', '/github/device/start', { flags });
    console.log(`\nOpen ${f.verification_uri} and enter the code:\n\n    ${f.user_code}\n`);
    console.log('Waiting for you to approve it...');
    let wait = f.interval;
    const until = Date.now() + f.expires_in * 1000;
    while (Date.now() < until) {
      await sleep((wait + 0.3) * 1000);
      const r = await api('POST', '/github/device/poll', { body: { session: f.session }, flags });
      if (r.status === 'connected') return console.log(`Connected to GitHub as ${r.username}.`);
      if (r.status === 'denied') die('You declined the request on GitHub.');
      if (r.status === 'expired') die('The code expired. Run `sentinel github login` again.');
      wait = r.interval || wait;
    }
    die('The code expired. Run `sentinel github login` again.');
  }
  if (action === 'webhook') {
    if (!a) die('Usage: sentinel github webhook <app>');
    const r = await api('POST', `/apps/${encodeURIComponent(a)}/webhook`, { flags }).catch((e) => { throw new Error(e.message); });
    return console.log(`Webhook registered: ${r.url}`);
  }
  die(`Unknown github action "${action}". Use status, login, client-id or webhook.`);
}

// sentinel domain                               show the base domain and how apps are routed
// sentinel domain set <domain>                  use a domain (nginx routing on this server)
// sentinel domain cloudflare <domain> [--token]  connect Cloudflare: one tunnel, wildcard DNS, automatic subdomains
// sentinel domain disconnect [--cleanup]        disconnect Cloudflare (--cleanup also removes the DNS record and tunnel)
// sentinel domain add <app> <domain>            give an app its own domain (prints the DNS record that proves it is yours)
// sentinel domain verify <app> <domain>         check that record
async function cmdDomain(pos, flags) {
  const [action = 'status', a, b] = pos;
  const show = (s) => {
    console.log(`Base domain: ${s.base_domain || '(not set)'}   Routing: ${s.routing}`);
    const c = s.cloudflare || {};
    if (c.connected) {
      console.log(`Cloudflare:  connected (zone ${c.zone}, tunnel ${c.node_tunnel ? c.node_tunnel.status : '?'})`);
      if (c.dashboard_url) console.log(`Dashboard:   ${c.dashboard_url}`);
      if (c.last_sync_error) console.log(`Last route update failed: ${c.last_sync_error}`);
    }
    if (s.example) console.log(`Each app gets an address like ${s.example}`);
  };
  if (action === 'status') return show(await api('GET', '/settings/domain', { flags }));
  if (action === 'set') {
    if (!a) die('Usage: sentinel domain set <domain>');
    return show(await api('PUT', '/settings/domain', { body: { base_domain: a }, flags }));
  }
  if (action === 'cloudflare') {
    if (!a) die('Usage: sentinel domain cloudflare <domain> [--token <cloudflare api token>]   (or CLOUDFLARE_API_TOKEN)');
    const token = flags.token || process.env.CLOUDFLARE_API_TOKEN || await ask('Cloudflare API token (Tunnel: Edit, DNS: Edit): ', true);
    console.log('Connecting to Cloudflare...');
    return show(await api('POST', '/settings/cloudflare', { body: { api_token: token, base_domain: a }, flags }));
  }
  if (action === 'disconnect') {
    return show(await api('DELETE', `/settings/cloudflare${flags.cleanup ? '?cleanup=1' : ''}`, { flags }));
  }
  if (action === 'add') {
    if (!a || !b) die('Usage: sentinel domain add <app> <domain>');
    const d = await api('POST', `/apps/${encodeURIComponent(a)}/domains`, { body: { domain: b }, flags });
    if (d.verified) return console.log(`${d.domain} added and routed.`);
    console.log(`${d.domain} added. Prove it is yours by publishing this DNS record, then run: sentinel domain verify ${a} ${d.domain}`);
    console.log(`  ${d.challenge.type}  ${d.challenge.name}  ${d.challenge.value}`);
    if (d.points_to) console.log(`  and point the domain at it:  ${d.points_to.type}  ${d.domain}  ${d.points_to.value}`);
    return;
  }
  if (action === 'verify') {
    if (!a || !b) die('Usage: sentinel domain verify <app> <domain>');
    const d = await api('POST', `/apps/${encodeURIComponent(a)}/domains/${encodeURIComponent(b)}/verify`, { flags });
    return console.log(`${d.domain} is verified and routed.`);
  }
  die(`Unknown domain action "${action}". Use status, set, cloudflare, disconnect, add or verify.`);
}

async function cmdLogs(pos, flags) {
  const repoName = pos[0];
  if (!repoName) die('Usage: sentinel logs <app> [--tail 100] [-f]');
  const tail = Number(flags.tail) || 100;
  const r = await api('GET', `/apps/${encodeURIComponent(repoName)}/logs?tail=${tail}`, { flags });
  for (const line of r.logs || []) console.log(line);
  if (!flags.follow) return;

  const url = serverUrl(flags);
  const streamHeaders = () => {
    const h = {};
    const key = process.env.SENTINEL_API_KEY || flags['api-key'];
    if (key) h['x-api-key'] = key;
    else {
      const sess = getSession(loadConfig(), url);
      if (sess.token) h.Authorization = `Bearer ${sess.token}`;
    }
    return h;
  };

  let res = await fetch(`${url}/apps/${encodeURIComponent(repoName)}/logs/stream?tail=0`, { headers: streamHeaders() });
  if (res.status === 401 && await renewSession(flags)) {
    res = await fetch(`${url}/apps/${encodeURIComponent(repoName)}/logs/stream?tail=0`, { headers: streamHeaders() });
  }
  if (!res.ok || !res.body) die(`Log stream failed (HTTP ${res.status})`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const events = buf.split('\n\n');
    buf = events.pop();
    for (const ev of events) {
      const m = /^data:\s*(.+)$/m.exec(ev);
      if (!m) continue;
      try {
        const parsed = JSON.parse(m[1]);
        if (typeof parsed.line === 'string') console.log(parsed.line);
      } catch {}
    }
  }
}

async function cmdEnv(pos, flags) {
  const [repoName, action = 'list', arg] = pos;
  if (!repoName) die('Usage: sentinel env <app> [list | set KEY=VALUE | del KEY]');
  if (action === 'list') {
    const list = await api('GET', `/apps/${encodeURIComponent(repoName)}/env`, { flags });
    if (!list.length) { console.log('No environment variables set.'); return; }
    for (const v of list) console.log(`${v.key}=${v.value || '••••••••'}`);
  } else if (action === 'set') {
    const eq = (arg || '').indexOf('=');
    if (eq <= 0) die('Usage: sentinel env <app> set KEY=VALUE');
    await api('POST', `/apps/${encodeURIComponent(repoName)}/env`, { body: { key: arg.slice(0, eq), value: arg.slice(eq + 1) }, flags });
    console.log(`Saved ${arg.slice(0, eq)} on ${repoName}.`);
  } else if (action === 'del' || action === 'delete') {
    if (!arg) die('Usage: sentinel env <app> del KEY');
    await api('DELETE', `/apps/${encodeURIComponent(repoName)}/env/${encodeURIComponent(arg)}`, { flags });
    console.log(`Deleted ${arg} from ${repoName}.`);
  } else {
    die(`Unknown env action "${action}". Use list, set, or del.`);
  }
}

async function cmdAutopsies(pos, flags) {
  const repoName = pos[0];
  if (!repoName) die('Usage: sentinel autopsies <app>');
  const list = await api('GET', `/apps/${encodeURIComponent(repoName)}/autopsies`, { flags });
  if (!list.length) { console.log('No crash autopsies recorded.'); return; }
  for (const a of list) {
    console.log(`${a.id}  ${a.reason} (exit=${a.exit_code ?? '-'}${a.oom_killed ? ' OOM' : ''})  rollback=${a.rollback_status}  ${a.detected_at}`);
    for (const s of a.suggestions || []) console.log(`  -> [likely] ${s.title}: ${s.explanation}`);
  }
}

async function cmdRollback(pos, flags) {
  const [repoName, depId] = pos;
  if (!repoName) die('Usage: sentinel rollback <app> [deploymentId]');
  const endpoint = depId
    ? `/apps/${encodeURIComponent(repoName)}/deployments/${encodeURIComponent(depId)}/rollback`
    : `/apps/${encodeURIComponent(repoName)}/rollback`;
  const r = await api('POST', endpoint, { flags });
  console.log(`Rollback initiated (${r.deployment_id})${r.target_deployment ? ` -> ${r.target_deployment}` : ''}`);
}

function showHelp() {
  console.log(`sentinel-cloud — Self-hosted mini-cloud CLI

Usage:
  sentinel up [--port 3000] [--bind 127.0.0.1] [--volume name] [--public-url https://..] [--http-port 80] [--no-signup]
                                                       Start Sentinel in Docker (builds the image the first time)
  sentinel link [--central https://..] [--name n] [--url https://..]   Link this server to your Sentinel account (status: sentinel link status)
  sentinel central up|down [--port 4100] [--public-url https://..] [--no-signup]   Run the central account service (same image)
  sentinel desktop [--where]                           Where the desktop app is and how to start it
  sentinel unlink                                      Remove that link
  sentinel build [--rebuild]                           Build the Docker image from the source in this package
  sentinel down                                        Stop Sentinel (your data is kept)
  sentinel status                                      Show server health and login status

  sentinel signup [url] [--invite <token>]             Create owner (first user) or invited account
  sentinel login  [url]                                Log in and save session token

  sentinel apps                                        List your apps
  sentinel deploy <github-url|app> [--branch main] [--port 3000] [--public]
  sentinel logs <app> [--tail 100] [-f]                Show or stream redacted runtime logs
  sentinel tunnel <app> [status|on|off] [--token <eyJ...> --public-url https://...]
  sentinel github [login | client-id <id> | webhook <app>]   Connect your GitHub account (device code) and webhooks
  sentinel domain [set <domain> | cloudflare <domain> | disconnect | add <app> <domain> | verify <app> <domain>]
                                                       Base domain, Cloudflare tunnel and per-app domains
  sentinel env <app> [list | set KEY=VAL | del KEY]    Manage encrypted env vars
  sentinel autopsies <app>                             List crash autopsies + Failure Playbooks
  sentinel rollback <app> [deploymentId]               Roll back to previous or specific version
`);
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  const rest = pos.slice(1);
  if (cmd === 'version' || flags.version) { console.log(VERSION); return; }
  if (!cmd || cmd === 'help' || flags.help) { showHelp(); return; }

  switch (cmd) {
    case 'up': return await cmdUp(flags);
    case 'down': return cmdDown(flags);
    case 'build': return cmdBuild(flags);
    case 'status': return await cmdStatus(flags);
    case 'login': return await cmdLogin(rest, flags);
    case 'signup': return await cmdSignup(rest, flags);
    case 'apps': return await cmdApps(flags);
    case 'deploy': return await cmdDeploy(rest, flags);
    case 'tunnel': return await cmdTunnel(rest, flags);
    case 'domain': return await cmdDomain(rest, flags);
    case 'github': return await cmdGithub(rest, flags);
    case 'central': return await cmdCentral(rest, flags);
    case 'desktop': return cmdDesktop(flags);
    case 'link': return await cmdLink(['link', ...rest], flags);
    case 'unlink': return await cmdLink(['unlink'], flags);
    case 'logs': return await cmdLogs(rest, flags);
    case 'env': return await cmdEnv(rest, flags);
    case 'autopsies': return await cmdAutopsies(rest, flags);
    case 'rollback': return await cmdRollback(rest, flags);
    default: die(`Unknown command "${cmd}". Run \`sentinel --help\`.`);
  }
}

if (require.main === module) {
  main().catch((err) => die(err.message));
}

module.exports = { parseArgs, parseRepoTarget };
