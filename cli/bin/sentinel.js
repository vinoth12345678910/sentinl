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
const DEFAULT_IMAGE = process.env.SENTINEL_IMAGE || 'sentinel:local';

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}

function saveConfig(patch) {
  const next = Object.assign(loadConfig(), patch);
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return next;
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
    rl.question(question, (ans) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(ans.trim()); });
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
  const cfg = loadConfig();
  if (!cfg.refreshToken) return false;
  try {
    const res = await fetch(`${serverUrl(flags)}/auth/refresh`, { method: 'POST', headers: { Cookie: `refreshToken=${cfg.refreshToken}` } });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    if (!data || !data.accessToken) return false;
    // The server rotates the refresh token on every use: keep the new one.
    saveConfig({ token: data.accessToken, refreshToken: refreshTokenFrom(res.headers) || cfg.refreshToken });
    return true;
  } catch { return false; }
}

async function api(method, endpoint, { body, flags = {}, auth = true, capture, retried = false } = {}) {
  const cfg = loadConfig();
  const headers = {};
  let usingToken = false;
  if (auth) {
    const key = process.env.SENTINEL_API_KEY || flags['api-key'];
    if (key) headers['x-api-key'] = key;
    else if (cfg.token) { headers.Authorization = `Bearer ${cfg.token}`; usingToken = true; }
    else throw new Error('Not logged in. Run `sentinel login` or `sentinel signup` first.');
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${serverUrl(flags)}${endpoint}`, {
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

async function cmdUp(flags) {
  const info = cp.spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8' });
  if (info.error || info.status !== 0) {
    die('Docker is not running. Install or start Docker Desktop / Docker Engine first, then re-run `sentinel up`.');
  }

  const port = Number(flags.port) || 3000;
  const name = flags.name || 'sentinel';
  const image = flags.image || DEFAULT_IMAGE;
  const cfg = loadConfig();
  const apiKey = cfg.localApiKey || crypto.randomBytes(24).toString('hex');
  const webhookSecret = cfg.localWebhookSecret || crypto.randomBytes(24).toString('hex');

  const checkImg = cp.spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' });
  if (checkImg.status !== 0) {
    console.log(`Pulling ${image}...`);
    const pull = cp.spawnSync('docker', ['pull', image], { stdio: 'inherit' });
    if (pull.status !== 0) {
      die(`Image "${image}" not found locally or on registry. If building from source, run \`docker build -t sentinel:local .\` in the repo first.`);
    }
  }

  cp.spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
  const args = [
    'run', '-d', '--name', name, '--restart', 'unless-stopped',
    '-p', `${port}:3000`,
    '-v', '/var/run/docker.sock:/var/run/docker.sock',
    '-v', 'sentinel_data:/app/data',
    '-v', 'sentinel_repos:/app/repos',
    '-v', 'sentinel_logs:/app/logs',
    '--add-host=host.docker.internal:host-gateway',
    '-e', 'NODE_ENV=development',
    '-e', 'PORT=3000',
    '-e', 'BACKEND_URL=http://localhost:3000',
    '-e', 'HEALTH_HOST=host.docker.internal',
    '-e', 'REPOS_BASE_PATH=/app/repos',
    '-e', 'SCRIPTS_PATH=/app/scripts',
    '-e', 'DATA_PATH=/app/data',
    '-e', `GITHUB_WEBHOOK_SECRET=${webhookSecret}`,
    '-e', `SENTINEL_API_KEY=${apiKey}`,
  ];
  if (flags['admin-user'] && flags['admin-pass']) {
    args.push('-e', `ADMIN_USERNAME=${flags['admin-user']}`, '-e', `ADMIN_PASSWORD=${flags['admin-pass']}`);
  }
  args.push(image);

  const run = cp.spawnSync('docker', args, { encoding: 'utf8' });
  if (run.status !== 0) die((run.stderr || run.stdout || 'docker run failed').trim());

  const url = `http://localhost:${port}`;
  saveConfig({ url, localApiKey: apiKey, localWebhookSecret: webhookSecret, containerName: name });

  process.stdout.write(`Starting Sentinel (${name}) on ${url}`);
  for (let i = 0; i < 20; i++) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) {
        console.log(' ready!\n');
        console.log(`  Dashboard: ${url}/sentinel`);
        console.log(`  Next step: sentinel signup   (or \`sentinel login\`)`);
        console.log(`  Deploy:    sentinel deploy https://github.com/user/repo --public`);
        return;
      }
    } catch {}
    process.stdout.write('.');
    await sleep(500);
  }
  console.log('\nContainer started, check logs with `docker logs ' + name + '`.');
}

function cmdDown(flags) {
  const name = flags.name || loadConfig().containerName || 'sentinel';
  const r = cp.spawnSync('docker', ['rm', '-f', name], { encoding: 'utf8' });
  if (r.status !== 0) die(`Could not stop container "${name}": ${(r.stderr || '').trim()}`);
  console.log(`Stopped "${name}". Persistent volumes (sentinel_data, sentinel_repos, sentinel_logs) were kept.`);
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
  console.log(`User:      ${cfg.username || '(not logged in)'}`);
}

// ---- Auth commands ------------------------------------------------------------

async function cmdLogin(pos, flags) {
  const url = (pos[0] || flags.url || loadConfig().url || DEFAULT_URL).replace(/\/+$/, '');
  const username = flags.username || await ask('Username: ');
  const password = flags.password || await ask('Password: ', true);
  const capture = {};
  const res = await api('POST', '/auth/login', { body: { username, password }, flags: { ...flags, url }, auth: false, capture });
  const token = res.accessToken || res.token;
  if (!token) die('Server did not return an access token');
  saveConfig({ url, token, refreshToken: capture.refreshToken || null, username: res.user?.username || username });
  console.log(`Logged in as ${res.user?.username || username} (${res.user?.role || 'member'}) at ${url}`);
}

async function cmdSignup(pos, flags) {
  const url = (pos[0] || flags.url || loadConfig().url || DEFAULT_URL).replace(/\/+$/, '');
  const username = flags.username || await ask('Username: ');
  const email = flags.email || await ask('Email: ');
  const password = flags.password || await ask('Password (8+ chars): ', true);
  const body = { username, email, password };
  if (flags.invite) body.invite = flags.invite; // the API reads `invite` (routes/auth.js)
  const capture = {};
  const res = await api('POST', '/auth/register', { body, flags: { ...flags, url }, auth: false, capture });
  const token = res.accessToken || res.token;
  if (token) saveConfig({ url, token, refreshToken: capture.refreshToken || null, username: res.user?.username || username });
  console.log(`Signed up as ${res.user?.username || username} (${res.user?.role || 'owner'}) at ${url}`);
}

// ---- App & Deploy commands ----------------------------------------------------

function parseRepoTarget(target, customName) {
  if (/^https?:\/\/github\.com\//i.test(target)) {
    const clean = target.replace(/\/+$/, '').replace(/\.git$/i, '');
    const parts = clean.split('/');
    const derived = parts[parts.length - 1];
    return { isUrl: true, repoUrl: `${clean}.git`, repoName: customName || derived };
  }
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
  const terminal = new Set(['SUCCESS', 'FAILED', 'FAILED_AT_CLONE', 'FAILED_AT_PREFLIGHT', 'FAILED_AT_BUILD', 'FAILED_AT_DEPLOY', 'FAILED_AT_VERIFY', 'FAILED_AT_SPAWN', 'ROLLED_BACK']);

  if (!flags['no-wait'] && deploymentId) {
    for (let i = 0; i < 300; i++) {
      const logRes = await api('GET', `/deployments/${encodeURIComponent(deploymentId)}/logs`, { flags }).catch(() => null);
      if (logRes && Array.isArray(logRes.logs) && logRes.logs.length > seenLines) {
        for (const l of logRes.logs.slice(seenLines)) console.log(`  ${l}`);
        seenLines = logRes.logs.length;
      }
      finalDep = await api('GET', `/deployments/${encodeURIComponent(deploymentId)}`, { flags });
      if (terminal.has(finalDep.state)) break;
      await sleep(1500);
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
async function cmdGithub(pos, flags) {
  const [action = 'status', a] = pos;
  if (action === 'status') {
    const s = await api('GET', '/github/status', { flags });
    console.log(`GitHub sign-in set up: ${s.device_flow ? 'yes (device code)' : s.web_flow ? 'yes (redirect)' : 'no  (an owner runs: sentinel github client-id <id>)'}`);
    console.log(`You are connected:     ${s.connected ? `yes (${s.username})` : 'no  (run: sentinel github login)'}`);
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

  const cfg = loadConfig();
  const headers = {};
  const key = process.env.SENTINEL_API_KEY || flags['api-key'];
  if (key) headers['x-api-key'] = key;
  else if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;

  const res = await fetch(`${serverUrl(flags)}/apps/${encodeURIComponent(repoName)}/logs/stream?tail=0`, { headers });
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
  sentinel up [--port 3000] [--image sentinel:local]   Start Sentinel in Docker with persistent volumes
  sentinel down                                        Stop Sentinel (keeps volumes)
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
  if (!cmd || cmd === 'help' || flags.help) { showHelp(); return; }

  switch (cmd) {
    case 'up': return await cmdUp(flags);
    case 'down': return cmdDown(flags);
    case 'status': return await cmdStatus(flags);
    case 'login': return await cmdLogin(rest, flags);
    case 'signup': return await cmdSignup(rest, flags);
    case 'apps': return await cmdApps(flags);
    case 'deploy': return await cmdDeploy(rest, flags);
    case 'tunnel': return await cmdTunnel(rest, flags);
    case 'domain': return await cmdDomain(rest, flags);
    case 'github': return await cmdGithub(rest, flags);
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
