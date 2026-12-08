// Run: node test/unit/github_flow.test.js
// Connecting GitHub (device code and the checked redirect flow), listing repositories, importing, webhooks, and
// cloning private repositories. GitHub is a local mock; the clone tests use a real `git` against a tiny HTTP server
// that refuses requests without the right Authorization header.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
// Async on purpose: the mock servers run in THIS process, so a synchronous child process would block them (deadlock).
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => c.kill('SIGKILL'), 20000);
    c.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-gh-'));
const REPOS = path.join(TMP, 'repos'); fs.mkdirSync(REPOS);
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
const SCRIPTS = path.join(TMP, 'scripts'); fs.mkdirSync(SCRIPTS);
const LOG = path.join(TMP, 'runs.log');
fs.writeFileSync(path.join(SCRIPTS, 'pipeline.sh'), `#!/bin/bash
echo "RUN|$1|$3|$5|$8|$9|GCK=$GIT_CONFIG_KEY_0|GCV=$GIT_CONFIG_VALUE_0" >> "$STUB_LOG"
exit 0
`, { mode: 0o755 });

const SECRET = 'gh-test-secret';
Object.assign(process.env, {
  REPOS_BASE_PATH: REPOS, DATA_PATH: DATA, SCRIPTS_PATH: SCRIPTS, STUB_LOG: LOG,
  GITHUB_WEBHOOK_SECRET: SECRET, SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa', API_RATE_LIMIT_MAX: '100000',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
});
for (const k of ['GITHUB_OAUTH_CLIENT_ID', 'GITHUB_OAUTH_CLIENT_SECRET', 'PUBLIC_URL', 'BASE_DOMAIN']) delete process.env[k];

// ---- a mock of GitHub (web + API) --------------------------------------------------------------------------------
const gh = { calls: [], deviceScript: [], hooks: {}, nextHookId: 1, deviceError: null, tokens: { 'tok-olivia': { id: 1, login: 'olivia-gh' }, 'tok-dave': { id: 2, login: 'dave-gh' }, 'tok-eve': { id: 3, login: 'eve-gh' } } };
const mock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x'); const p = url.pathname;
    const body = raw ? JSON.parse(raw) : null;
    gh.calls.push({ method: req.method, path: p, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization });
    const json = (code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
    if (req.method === 'POST' && p === '/login/device/code') {
      if (gh.deviceError) return json(200, { error: gh.deviceError, error_description: 'Device Flow must be explicitly enabled for this App' });
      if (body.client_id !== 'Iv1.testclientid01') return json(200, { error: 'incorrect_client_credentials' });
      return json(200, { device_code: 'DEVICECODE-SECRET', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 });
    }
    if (req.method === 'POST' && p === '/login/oauth/access_token') {
      if (body.grant_type) { // device flow
        if (body.device_code !== 'DEVICECODE-SECRET') return json(200, { error: 'bad_device_code' });
        const step = gh.deviceScript.shift() || 'authorization_pending';
        if (step.startsWith('token:')) return json(200, { access_token: step.slice(6), token_type: 'bearer' });
        return json(200, step === 'slow_down' ? { error: 'slow_down', interval: 10 } : { error: step });
      }
      return body.code === 'GOODCODE' ? json(200, { access_token: 'tok-olivia' }) : json(200, { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' });
    }
    const auth = (req.headers.authorization || '').replace('Bearer ', '');
    if (p === '/user') return gh.tokens[auth] ? json(200, gh.tokens[auth]) : json(401, { message: 'Bad credentials' });
    if (p === '/user/repos') {
      if (!gh.tokens[auth]) return json(401, { message: 'Bad credentials' });
      const page = Number(url.searchParams.get('page') || 1);
      const all1 = [{ name: 'web', full_name: 'acme/web', clone_url: 'https://github.com/acme/web.git', private: true, fork: false, archived: false, default_branch: 'trunk', language: 'JS' },
        { name: 'old', full_name: 'acme/old', clone_url: 'https://github.com/acme/old.git', private: false, fork: false, archived: true, default_branch: 'main' }];
      const all2 = [{ name: 'web-fork', full_name: 'olivia-gh/web', clone_url: 'https://github.com/olivia-gh/web.git', private: false, fork: true, archived: false, default_branch: 'main' }];
      const port = mock.address().port;
      return json(200, page === 2 ? all2 : all1, page === 2 ? {} : { link: `<http://127.0.0.1:${port}/user/repos?page=2>; rel="next"` });
    }
    let m;
    if ((m = /^\/repos\/([^/]+)\/([^/]+)$/.exec(p))) {
      if (!gh.tokens[auth]) return json(401, { message: 'Bad credentials' });
      return m[2] === 'secret' ? json(404, { message: 'Not Found' }) : json(200, { default_branch: m[2] === 'web' ? 'trunk' : 'main', full_name: `${m[1]}/${m[2]}` });
    }
    if ((m = /^\/repos\/([^/]+)\/([^/]+)\/hooks$/.exec(p))) {
      const key = `${m[1]}/${m[2]}`;
      if (!gh.tokens[auth]) return json(401, { message: 'Bad credentials' });
      if (m[2] === 'nohooks') return json(404, { message: 'Not Found' });
      if (req.method === 'GET') return json(200, gh.hooks[key] || []);
      if (req.method === 'POST') { const hook = { id: gh.nextHookId++, ...body }; (gh.hooks[key] = gh.hooks[key] || []).push(hook); return json(201, hook); }
    }
    return json(404, { message: `mock: ${req.method} ${p}` });
  });
});

// ---- a tiny git server that refuses anyone without the right Authorization header --------------------------------
const gitSrv = { calls: [] };
const gitServer = http.createServer((req, res) => {
  gitSrv.calls.push({ url: req.url, auth: req.headers.authorization || null });
  const want = `basic ${Buffer.from('x-access-token:tok-private').toString('base64')}`;
  const ok = (req.headers.authorization || '').toLowerCase() === want.toLowerCase();
  if (!ok) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }); return res.end('no'); }
  if (/info\/refs\?service=git-upload-pack/.test(req.url)) {
    const pkt = (s) => (s.length + 4).toString(16).padStart(4, '0') + s;
    const sha = 'a'.repeat(40);
    res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
    return res.end(pkt('# service=git-upload-pack\n') + '0000' + pkt(`${sha} refs/heads/main\0multi_ack side-band-64k ofs-delta agent=test\n`) + '0000');
  }
  res.writeHead(404); res.end('nope');
});

const { getDb } = require('../../src/db');
const appConfigService = require('../../src/services/appConfigService');
const authService = require('../../src/services/authService');
const githubService = require('../../src/services/githubService');
const app = require('../../src/app');

let base; let server;
const people = {};
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

function call(method, url, { as = null, body, headers = {} } = {}) {
  const h = { ...headers };
  if (as) h.Authorization = `Bearer ${as.token}`;
  if (body !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
  return fetch(base + url, { method, headers: h, redirect: 'manual', body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
}
const j = async (r) => ({ status: r.status, body: await r.json().catch(() => null) });
const status = async (...a) => (await call(...a)).status;
function addUser(username, role) {
  const info = getDb().prepare("INSERT INTO users (username, email, password_hash, api_key, role) VALUES (?, ?, 'x', ?, ?)")
    .run(username, `${username}@example.test`, authService.generateApiKey(), role);
  const user = { id: Number(info.lastInsertRowid), username, role };
  user.token = authService.generateAccessToken(user);
  people[username] = user;
  return user;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logLines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : []);
async function waitRuns(n) { for (let i = 0; i < 60 && logLines().length < n; i++) await sleep(50); return logLines().map((l) => { const [, appName, url, port, envFile, branch, gck, gcv] = l.split('|'); return { app: appName, url, port: Number(port), envFile, branch, gck: gck.slice(4), gcv: gcv.slice(4) }; }); }
const countCalls = (pred) => gh.calls.filter(pred).length;
const basic = (tok) => `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${tok}`).toString('base64')}`;

// ------------------------------------------------------------------------------------------------------------------

t('set up: an owner, two developers, mock GitHub and a mock git server', async () => {
  addUser('olivia', 'owner'); addUser('dave', 'developer'); addUser('eve', 'developer');
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  await new Promise((r) => gitServer.listen(0, '127.0.0.1', r));
  process.env.GITHUB_WEB_BASE = `http://127.0.0.1:${mock.address().port}`;
  process.env.GITHUB_API_BASE = `http://127.0.0.1:${mock.address().port}`;
});

t('before anything is set up: nothing is available, and starting the device flow says what is missing', async () => {
  const s = (await j(await call('GET', '/github/status', { as: people.olivia }))).body;
  assert.deepStrictEqual([s.device_flow, s.web_flow, s.connected, s.webhook_ready, s.public_url], [false, false, false, false, null]);
  const r = await j(await call('POST', '/github/device/start', { as: people.olivia }));
  assert.strictEqual(r.status, 409);
  assert(/Client ID/.test(r.body.message));
  assert.strictEqual(await status('GET', '/github/status'), 401);
});

t('the OAuth Client ID can be saved by an owner only, and must look like one', async () => {
  assert.strictEqual(await status('PUT', '/settings/github', { as: people.dave, body: { client_id: 'Iv1.testclientid01' } }), 403);
  assert.strictEqual(await status('PUT', '/settings/github', { as: people.olivia, body: { client_id: 'x' } }), 400);
  assert.strictEqual(await status('PUT', '/settings/github', { as: people.olivia, body: { client_id: 'a b;c' } }), 400);
  assert.strictEqual(await status('PUT', '/settings/github', { as: people.olivia, body: { client_id: 'Iv1.testclientid01' } }), 200);
  const s = (await j(await call('GET', '/github/status', { as: people.dave }))).body;
  assert.deepStrictEqual([s.device_flow, s.client_id_set, s.web_flow], [true, true, false]);
  process.env.GITHUB_OAUTH_CLIENT_ID = 'from-env-0123456';
  assert.strictEqual(await status('PUT', '/settings/github', { as: people.olivia, body: { client_id: 'Iv1.testclientid01' } }), 409, 'the environment wins');
  delete process.env.GITHUB_OAUTH_CLIENT_ID;
});

t('device flow: the person gets a short code; the secret device code never leaves the server', async () => {
  gh.deviceError = 'device_flow_disabled';
  const off = await j(await call('POST', '/github/device/start', { as: people.olivia }));
  assert.strictEqual(off.status, 409);
  assert(/Enable Device Flow/.test(off.body.message), 'tells them which GitHub setting to turn on');
  gh.deviceError = null;
  const r = await j(await call('POST', '/github/device/start', { as: people.olivia }));
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.body.user_code, r.body.verification_uri, r.body.interval], ['ABCD-1234', 'https://github.com/login/device', 1]);
  assert(!JSON.stringify(r.body).includes('DEVICECODE-SECRET'), 'the device code must stay on the server');
  assert(/^[a-f0-9]{32}$/.test(r.body.session));
  people.olivia.session = r.body.session;
  assert.strictEqual(gh.calls.find((c) => c.path === '/login/device/code' && c.body.client_id).body.scope, 'repo admin:repo_hook');
});

t('polling too early does not call GitHub (its interval is respected); someone else cannot use the session', async () => {
  const before = countCalls((c) => c.path === '/login/oauth/access_token');
  const early = await j(await call('POST', '/github/device/poll', { as: people.olivia, body: { session: people.olivia.session } }));
  assert.strictEqual(early.body.status, 'pending');
  assert.strictEqual(countCalls((c) => c.path === '/login/oauth/access_token'), before);
  const other = await j(await call('POST', '/github/device/poll', { as: people.dave, body: { session: people.olivia.session } }));
  assert.strictEqual(other.body.status, 'expired', 'a session belongs to the person who started it');
  assert.strictEqual((await j(await call('POST', '/github/device/poll', { as: people.dave, body: { session: 'nope' } }))).body.status, 'expired');
});

t('device flow: pending, then connected: the token is stored encrypted and the session is used up', async () => {
  gh.deviceScript.push('authorization_pending', 'token:tok-olivia');
  await sleep(1100);
  assert.strictEqual((await j(await call('POST', '/github/device/poll', { as: people.olivia, body: { session: people.olivia.session } }))).body.status, 'pending');
  await sleep(1100);
  const done = await j(await call('POST', '/github/device/poll', { as: people.olivia, body: { session: people.olivia.session } }));
  assert.deepStrictEqual([done.status, done.body.status, done.body.username], [200, 'connected', 'olivia-gh']);
  const row = getDb().prepare('SELECT github_username, github_token_encrypted FROM users WHERE id = ?').get(people.olivia.id);
  assert.strictEqual(row.github_username, 'olivia-gh');
  assert(row.github_token_encrypted.startsWith('ek1:') && !row.github_token_encrypted.includes('tok-olivia'), 'encrypted at rest');
  assert.strictEqual((await j(await call('POST', '/github/device/poll', { as: people.olivia, body: { session: people.olivia.session } }))).body.status, 'expired');
  assert.strictEqual((await j(await call('GET', '/github/status', { as: people.olivia }))).body.connected, true);
  assert(!JSON.stringify(getDb().prepare('SELECT * FROM audit_log').all()).includes('tok-olivia'), 'no token in the audit log');
});

t('a saved token that GitHub has revoked is reported as NOT connected (needs_reconnect), and a valid one is connected', async () => {
  const { encrypt } = require('../../src/services/encryption');
  const set = (userId, tok) => getDb().prepare('UPDATE users SET github_id = ?, github_username = ?, github_token_encrypted = ? WHERE id = ?').run(99, 'eve-gh', encrypt(tok), userId);
  set(people.eve.id, 'tok-revoked'); // not in the mock's list of valid tokens: /user answers 401
  let s = (await j(await call('GET', '/github/status', { as: people.eve }))).body;
  assert.deepStrictEqual([s.connected, s.needs_reconnect], [false, true], 'a dead token is not a connection');
  assert(!JSON.stringify(s).includes('tok-revoked'), 'the token is never returned');
  set(people.eve.id, 'tok-eve');
  await githubService.tokenState(people.eve.id, { force: true });
  s = (await j(await call('GET', '/github/status', { as: people.eve }))).body;
  assert.deepStrictEqual([s.connected, s.needs_reconnect], [true, false]);
  getDb().prepare('UPDATE users SET github_id = NULL, github_username = NULL, github_token_encrypted = NULL WHERE id = ?').run(people.eve.id);
});

t('device flow: slow_down widens the interval; denied and expired end the session', async () => {
  const start = async (u) => (await j(await call('POST', '/github/device/start', { as: u }))).body.session;
  let s = await start(people.dave);
  gh.deviceScript.push('slow_down'); await sleep(1100);
  const slow = (await j(await call('POST', '/github/device/poll', { as: people.dave, body: { session: s } }))).body;
  assert.deepStrictEqual([slow.status, slow.interval], ['slow_down', 10]);
  s = await start(people.dave);
  gh.deviceScript.push('access_denied'); await sleep(1100);
  assert.strictEqual((await j(await call('POST', '/github/device/poll', { as: people.dave, body: { session: s } }))).body.status, 'denied');
  assert.strictEqual((await j(await call('POST', '/github/device/poll', { as: people.dave, body: { session: s } }))).body.status, 'expired');
  s = await start(people.dave);
  gh.deviceScript.push('expired_token'); await sleep(1100);
  assert.strictEqual((await j(await call('POST', '/github/device/poll', { as: people.dave, body: { session: s } }))).body.status, 'expired');
});

t('connect the other two people for the rest of the tests', async () => {
  for (const [u, tok] of [[people.dave, 'tok-dave'], [people.eve, 'tok-eve']]) {
    const s = (await j(await call('POST', '/github/device/start', { as: u }))).body.session;
    gh.deviceScript.push(`token:${tok}`); await sleep(1100);
    assert.strictEqual((await j(await call('POST', '/github/device/poll', { as: u, body: { session: s } }))).body.status, 'connected');
  }
});

t('repositories: own, shared and organization repos across pages, forks included, archived left out', async () => {
  const r = await j(await call('GET', '/github/repos', { as: people.olivia }));
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.map((x) => x.full_name), ['acme/web', 'olivia-gh/web'], 'two pages, archived repo hidden');
  assert.deepStrictEqual([r.body[0].private, r.body[0].default_branch, r.body[1].fork], [true, 'trunk', true]);
  assert.strictEqual(gh.calls.find((c) => c.path === '/user/repos' && c.query.affiliation).query.affiliation, 'owner,collaborator,organization_member');
  appConfigService.createAppConfig('web', 'https://github.com/acme/web.git', people.olivia.id);
  assert.strictEqual((await j(await call('GET', '/github/repos', { as: people.olivia }))).body[0].registered, true);
  appConfigService.deleteAppConfigFile('web');
});

t('a revoked GitHub token is a clear 409, never a 401 (that would sign the person out of Sentinel)', async () => {
  githubService.storeUserToken(people.dave.id, '2', 'tok-revoked', 'dave-gh');
  const r = await j(await call('GET', '/github/repos', { as: people.dave }));
  assert.strictEqual(r.status, 409);
  assert(/connect GitHub again/i.test(r.body.message));
  githubService.storeUserToken(people.dave.id, '2', 'tok-dave', 'dave-gh');
});

t('redirect flow: the state is bound to the browser, and a forged callback never reaches GitHub', async () => {
  process.env.GITHUB_OAUTH_CLIENT_ID = 'Iv1.testclientid01'; process.env.GITHUB_OAUTH_CLIENT_SECRET = 'shh';
  const start = await call('GET', '/auth/github');
  assert.strictEqual(start.status, 302);
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const cookie = /gh_oauth_state=([a-f0-9]+)/.exec(start.headers.get('set-cookie'))[1];
  assert.strictEqual(state, cookie, 'the cookie holds the state');
  assert(/HttpOnly/i.test(start.headers.get('set-cookie')) && /SameSite=Lax/i.test(start.headers.get('set-cookie')));
  const login = await call('POST', '/auth/login', { body: { username: 'olivia', password: 'x' } });
  // a real session cookie for the callback
  const rt = authService.generateRefreshToken(people.olivia);
  const before = countCalls((c) => c.body && c.body.code);
  const forged = await call('GET', `/auth/github/callback?code=GOODCODE&state=${'0'.repeat(32)}`, { headers: { Cookie: `gh_oauth_state=${cookie}; refreshToken=${rt}` } });
  assert.match(forged.headers.get('location'), /github_error=state_mismatch/);
  const noCookie = await call('GET', `/auth/github/callback?code=GOODCODE&state=${state}`, { headers: { Cookie: `refreshToken=${rt}` } });
  assert.match(noCookie.headers.get('location'), /github_error=state_mismatch/, 'no cookie = not the browser that started it');
  const noState = await call('GET', '/auth/github/callback?code=GOODCODE', { headers: { Cookie: `gh_oauth_state=${cookie}; refreshToken=${rt}` } });
  assert.match(noState.headers.get('location'), /github_error=state_mismatch/);
  assert.strictEqual(countCalls((c) => c.body && c.body.code), before, 'GitHub was never asked to exchange a forged code');
  const good = await call('GET', `/auth/github/callback?code=GOODCODE&state=${state}`, { headers: { Cookie: `gh_oauth_state=${cookie}; refreshToken=${rt}` } });
  assert.match(good.headers.get('location'), /github=connected/);
  assert.strictEqual(login.status >= 200, true);
  delete process.env.GITHUB_OAUTH_CLIENT_SECRET; delete process.env.GITHUB_OAUTH_CLIENT_ID;
});

t('import: bad input is refused with a clear message (and build/start commands are not silently dropped)', async () => {
  const imp = (body, as = people.olivia) => call('POST', '/apps/import', { as, body });
  assert.strictEqual((await imp({ repo_name: 'web' })).status, 400);
  assert.strictEqual((await imp({ repo_name: 'web', repo_url: 'https://gitlab.com/a/b.git' })).status, 400);
  assert.strictEqual((await imp({ repo_name: 'web', repo_url: 'http://github.com/a/b' })).status, 400);
  const cmds = await j(await imp({ repo_name: 'web', repo_url: 'https://github.com/acme/web.git', build_command: 'npm run build' }));
  assert.strictEqual(cmds.status, 400);
  assert(/Dockerfile/.test(cmds.body.message));
  assert.strictEqual((await imp({ repo_name: 'web', repo_url: 'https://github.com/acme/web.git', branch: '../x' })).status, 400);
  assert.strictEqual((await imp({ repo_name: 'web', repo_url: 'https://github.com/acme/web.git', container_port: 70000 })).status, 400);
  assert.strictEqual((await imp({ repo_name: 'web', repo_url: 'https://github.com/acme/web.git', env: { 'bad name': 'x' } })).status, 400);
  assert.strictEqual((await imp({ repo_name: 'web', repo_url: 'https://github.com/acme/web.git', env: { A: 5 } })).status, 400);
  assert.strictEqual(appConfigService.getAppConfig('web'), null, 'nothing was created by the refused requests');
});

t('import: uses the repo\'s default branch and the variables from the form, registers the app\'s repository, and says the webhook is not reachable yet', async () => {
  const r = await j(await call('POST', '/apps/import', { as: people.olivia, body: { repo_name: 'web', repo_url: 'https://github.com/acme/web.git', container_port: 8080, health_path: '/up', env: { DATABASE_URL: 'postgres://x', GREETING: 'hi' } } }));
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.deepStrictEqual([r.body.app.container_port, r.body.app.health_path], [8080, '/up']);
  assert.deepStrictEqual([r.body.webhook.registered, r.body.webhook.reason], [false, 'no_public_url']);
  const env = (await j(await call('GET', '/apps/web/env', { as: people.olivia }))).body.map((v) => v.key).sort();
  assert.deepStrictEqual(env, ['DATABASE_URL', 'GREETING'], 'variables entered at creation are no longer lost');
  const run = (await waitRuns(1))[0];
  assert.deepStrictEqual([run.branch, run.url], ['trunk', 'https://github.com/acme/web.git'], 'the default branch from GitHub, not a hardcoded main');
  assert(run.port >= 4000);
  assert.strictEqual(path.basename(run.envFile), '.env.deployment');
  const src = (await j(await call('GET', '/apps/web/sources', { as: people.olivia }))).body;
  assert.deepStrictEqual(src.map((s) => [s.full_name, s.kind]), [['acme/web', 'upstream']]);
});

t('private repositories: the importer\'s token reaches git through the environment, never in the URL', async () => {
  const run = (await waitRuns(1))[0];
  assert.strictEqual(run.gck, 'http.https://github.com/.extraheader');
  assert.strictEqual(run.gcv, basic('tok-olivia'));
  assert(!run.url.includes('tok-'), 'no token in the repository URL');
});

t('the same repository cannot be imported twice, under any name', async () => {
  assert.strictEqual(await status('POST', '/apps/import', { as: people.olivia, body: { repo_name: 'web', repo_url: 'https://github.com/acme/web.git' } }), 409);
  const dup = await j(await call('POST', '/apps/import', { as: people.olivia, body: { repo_name: 'web2', repo_url: 'https://github.com/ACME/Web.git' } }));
  assert.strictEqual(dup.status, 409);
  assert(/already connected to the app "web"/.test(dup.body.message));
});

t('webhook: with a public address GitHub gets a push hook with the secret; a repeat finds the existing one', async () => {
  process.env.PUBLIC_URL = 'https://sentinel.acme.test';
  const r = await j(await call('POST', '/apps/web/webhook', { as: people.olivia }));
  assert.deepStrictEqual([r.status, r.body.registered, r.body.url], [200, true, 'https://sentinel.acme.test/webhook']);
  const hook = gh.hooks['acme/web'][0];
  assert.deepStrictEqual([hook.events, hook.config.url, hook.config.content_type], [['push'], 'https://sentinel.acme.test/webhook', 'json']);
  assert.strictEqual(hook.config.secret, SECRET);
  const again = await j(await call('POST', '/apps/web/webhook', { as: people.olivia }));
  assert.strictEqual(again.body.registered, true);
  assert.strictEqual(gh.hooks['acme/web'].length, 1, 'no duplicate hook');
  assert.strictEqual((await j(await call('GET', '/github/status', { as: people.olivia }))).body.webhook_ready, true);
  process.env.PUBLIC_URL = 'http://localhost:3000';
  assert.strictEqual((await j(await call('POST', '/apps/web/webhook', { as: people.olivia }))).body.reason, 'no_public_url', 'localhost is never a public address');
  process.env.PUBLIC_URL = 'https://sentinel.acme.test';
});

t('webhook problems are reported with a reason, not swallowed', async () => {
  appConfigService.createAppConfig('nohooks', 'https://github.com/acme/nohooks.git', people.olivia.id);
  const r = await j(await call('POST', '/apps/nohooks/webhook', { as: people.olivia }));
  assert.deepStrictEqual([r.status, r.body.registered, r.body.reason], [409, false, 'github_error']);
  assert(/repository not found, or your GitHub account may not manage its webhooks/.test(r.body.message));
  assert.strictEqual(await status('POST', '/apps/web/webhook', { as: people.vic }), 401);
  getDb().prepare("UPDATE users SET github_token_encrypted = NULL WHERE id = ?").run(people.dave.id);
  appConfigService.createAppConfig('mine', 'https://github.com/dave/mine.git', people.dave.id);
  assert.strictEqual((await j(await call('POST', '/apps/mine/webhook', { as: people.dave }))).body.reason, 'no_github');
  githubService.storeUserToken(people.dave.id, '2', 'tok-dave', 'dave-gh');
});

t('forks: connecting a fork registers its webhook with THAT member\'s GitHub account; a fork push is cloned with their token', async () => {
  getDb().prepare('INSERT INTO app_access (repo_name, user_id) VALUES (?, ?)').run('web', people.eve.id);
  const r = await j(await call('POST', '/apps/web/sources', { as: people.eve, body: { full_name: 'eve-gh/web' } }));
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.body.webhook.registered, true);
  const hookCall = gh.calls.filter((c) => c.method === 'POST' && c.path === '/repos/eve-gh/web/hooks').pop();
  assert.strictEqual(hookCall.auth, 'Bearer tok-eve', 'registered with the member\'s own account, not the owner\'s');
  const n = logLines().length;
  const body = JSON.stringify({ ref: 'refs/heads/feature', after: crypto.randomBytes(20).toString('hex'), pusher: { name: 'eve' }, repository: { name: 'web', full_name: 'eve-gh/web', clone_url: 'https://github.com/eve-gh/web.git' } });
  const sig = `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
  assert.strictEqual((await call('POST', '/webhook', { body, headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig } })).status, 200);
  const run = (await waitRuns(n + 1))[n];
  assert.strictEqual(run.url, 'https://github.com/eve-gh/web.git');
  assert.strictEqual(run.gcv, basic('tok-eve'), 'the fork is read with its owner\'s token');
});

t('an app nobody has connected GitHub for still deploys public repos: no auth variables at all', () => {
  const env = githubService.gitAuthEnv(null, 'https://github.com/a/b.git');
  assert.deepStrictEqual(env, {});
  assert.deepStrictEqual(githubService.gitAuthEnv('t', 'not a url'), {});
  const withTok = githubService.gitAuthEnv('t', 'https://github.com/a/b.git');
  assert.strictEqual(withTok.GIT_CONFIG_COUNT, '1');
  assert.strictEqual(withTok.GIT_TERMINAL_PROMPT, '0', 'git must never stop to ask for a password');
});

t('team mode: a developer\'s imported app waits for an owner; the first deploy is a request, not a deploy', async () => {
  await call('POST', '/invites', { as: people.olivia, body: { role: 'developer' } });
  const n = logLines().length;
  const r = await j(await call('POST', '/apps/import', { as: people.dave, body: { repo_name: 'api', repo_url: 'https://github.com/acme/api.git', env: { KEY: 'v' } } }));
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.body.pending_approval, true);
  assert.strictEqual(r.body.app.host_port, null, 'nothing was started');
  await sleep(400);
  assert.strictEqual(logLines().length, n, 'no pipeline ran');
  const reqs = (await j(await call('GET', '/apps/api/requests', { as: people.olivia }))).body;
  assert.deepStrictEqual([reqs[0].state, reqs[0].requested_by], ['AWAITING_APPROVAL', 'dave']);
  const scope = getDb().prepare("SELECT scope FROM app_env_vars WHERE repo_name = 'api' AND key = 'KEY'").get().scope;
  assert.strictEqual(scope, 'preview', 'a developer\'s variables are preview-only');
});

t('REAL git: a private repository is readable only with the token, sent as a header and never in the URL', async () => {
  const url = `http://127.0.0.1:${gitServer.address().port}/acme/private.git`;
  const clean = { PATH: process.env.PATH, HOME: TMP, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  const noTok = await run('git', ['ls-remote', url], { env: clean });
  assert.notStrictEqual(noTok.status, 0, 'refused without the token');
  const env = { ...clean, ...githubService.gitAuthEnv('tok-private', url) };
  const ok = await run('git', ['ls-remote', url], { env });
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert(/refs\/heads\/main/.test(ok.stdout));
  const seen = gitSrv.calls.filter((c) => c.auth).pop();
  assert.strictEqual(seen.auth.toLowerCase(), `basic ${Buffer.from('x-access-token:tok-private').toString('base64')}`.toLowerCase());
  assert(!gitSrv.calls.some((c) => c.url.includes('tok-private')), 'the token is not in any URL');
  assert(!ok.stdout.includes('tok-private') && !ok.stderr.includes('tok-private'), 'and not in git\'s output');
});

t('clone_pull.sh turns git failures into reasons a person can act on', async () => {
  const bin = path.join(TMP, 'bin'); fs.mkdirSync(bin);
  const states = path.join(TMP, 'states.log');
  // update_state sends pretty-printed JSON: flatten it to one line per request
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/bash\nwhile [ $# -gt 0 ]; do if [ "$1" = "-d" ]; then printf '%s\\n' "$(printf '%s' "$2" | tr -d '\\n')" >> "${states}"; fi; shift; done\necho 200\n`, { mode: 0o755 });
  const port = gitServer.address().port;
  const cfg = path.join(TMP, 'gitconfig');
  fs.writeFileSync(cfg, `[url "http://127.0.0.1:${port}/"]\n  insteadOf = https://github.com/\n[safe]\n  directory = *\n`);
  const clone = async (repo, url, branch = 'main', extra = {}) => {
    fs.writeFileSync(states, '');
    const r = await run('bash', ['./clone_pull.sh', repo, url, 'HEAD', 'dep-1', branch], {
      cwd: path.resolve(__dirname, '../../scripts'),
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: TMP, REPOS_DIR: path.join(TMP, 'crepos'), BACKEND_URL: 'http://127.0.0.1:9', SENTINEL_API_KEY: 'k', DEPLOYMENT_ID: 'dep-1', GIT_CONFIG_GLOBAL: cfg, GIT_TERMINAL_PROMPT: '0', ...extra },
    });
    const reasons = fs.readFileSync(states, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((s) => s.state === 'FAILED_AT_CLONE').map((s) => s.failure_reason);
    return { rc: r.status, reasons, out: r.stderr + r.stdout };
  };
  const priv = await clone('p1', 'https://github.com/acme/private.git');
  assert.strictEqual(priv.rc, 1);
  assert(/or it is private: connect GitHub/.test(priv.reasons[0] || ''), `got: ${JSON.stringify(priv.reasons)} ${priv.out.slice(-200)}`);
  const withTok = await clone('p2', 'https://github.com/acme/private.git', 'main', githubService.gitAuthEnv('tok-private', `http://127.0.0.1:${port}/acme/private.git`)); // the header is matched against the address git really uses (the test rewrites github.com)
  assert.strictEqual(withTok.rc, 1, 'the fake server cannot serve a clone');
  assert(!/or it is private: connect GitHub/.test(withTok.reasons[0] || ''), 'with the token it gets past the permission check');
  assert(!withTok.out.includes('tok-private') && !withTok.reasons.join('').includes('tok-private'), 'the token never appears in output or in the reported reason');
  const down = await clone('p3', 'https://github.com/acme/private.git', 'main', { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.http://127.0.0.1:1/.insteadOf', GIT_CONFIG_VALUE_0: 'https://github.com/' });
  assert(/Could not reach GitHub/.test(down.reasons[0] || ''), JSON.stringify(down.reasons));
  assert(!fs.existsSync(path.join(TMP, 'crepos', 'p1', 'source')), 'a failed clone leaves no half-made folder behind');
  const gone = await clone('p4', 'https://github.com/acme/private.git', 'main', { GIT_CONFIG_GLOBAL: path.join(TMP, 'gitconfig-missing') });
  assert(!/and the repository exists/.test(gone.reasons[0] || ''), 'the reason is the fatal line, not the last line of git\'s advice');
});

(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n     ${e.message}`); }
  }
  server.close(); mock.close(); gitServer.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  if (failed) { console.error(`${failed} test(s) failed`); process.exit(1); }
  console.log('all github_flow tests passed');
  process.exit(0);
})();
