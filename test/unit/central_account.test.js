// Run: node test/unit/central_account.test.js
// Central account: a real control plane (control-plane/server.js) and a real Sentinel server talk over HTTP.
// Linking by code, connecting an account, signing in with it, and every way that sign-in must be refused.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-central-'));
const REPOS = path.join(TMP, 'repos'); fs.mkdirSync(REPOS);
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
Object.assign(process.env, {
  REPOS_BASE_PATH: REPOS, DATA_PATH: DATA, SCRIPTS_PATH: path.join(__dirname, '../../scripts'),
  GITHUB_WEBHOOK_SECRET: 'x', SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa', API_RATE_LIMIT_MAX: '100000', CP_RATE_LIMIT: '100000',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
});
delete process.env.SENTINEL_CENTRAL_URL;

const { getDb } = require('../../src/db');
const authService = require('../../src/services/authService');
const central = require('../../src/services/centralService');
const { createApp } = require('../../control-plane/server');
const app = require('../../src/app');

const tests = [];
const t = (name, fn) => tests.push([name, fn]);
let ghMock; const ghCalls = []; let cp; let cpServer; let cpBase; let server; let base; let owner; let dev;

const addUser = (username, role) => {
  const info = getDb().prepare("INSERT INTO users (username, email, password_hash, api_key, role) VALUES (?, ?, 'x', ?, ?)").run(username, `${username}@example.test`, authService.generateApiKey(), role);
  const u = { id: Number(info.lastInsertRowid), username, role };
  u.token = authService.generateAccessToken(u);
  return u;
};
const sentinel = (method, url, { as, body, headers = {} } = {}) => fetch(base + url, {
  method, redirect: 'manual', headers: { ...(as ? { Authorization: `Bearer ${as.token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const plane = (method, url, { cookie, body, bearer } = {}) => fetch(cpBase + url, {
  method, redirect: 'manual', headers: { ...(cookie ? { Cookie: cookie } : {}), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const cookieOf = (res, name) => { const c = res.headers.getSetCookie().find((x) => x.startsWith(`${name}=`)); return c ? c.split(';')[0] : null; };
async function signup(email) {
  const r = await plane('POST', '/api/signup', { body: { email, name: email.split('@')[0], password: 'correct-horse-battery' } });
  assert.strictEqual(r.status, 201);
  return { cookie: cookieOf(r, 'cp_session'), token: (await r.json()).token };
}
const refused = (res) => /^\/login\?central=/.test(res.headers.get('location') || '') && !cookieOf(res, 'refreshToken');

// The browser leg: instance -> control plane (with the person's central session) -> instance callback.
async function browserLeg(startUrl, { account, stateCookie, tamper } = {}) {
  const auth = await fetch(startUrl, { redirect: 'manual', headers: account ? { Cookie: account.cookie } : {} });
  if (auth.status !== 302) return { auth };
  let loc = auth.headers.get('location');
  if (tamper) loc = tamper(loc);
  const cb = await fetch(loc, { redirect: 'manual', headers: stateCookie ? { Cookie: stateCookie } : {} });
  return { auth, cb, loc };
}

t('set up: a control plane, a Sentinel server, an owner and a developer', async () => {
  // a mock GitHub for the owner view
  await new Promise((r) => { ghMock = require('http').createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); const send = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    ghCalls.push(u.pathname);
    if (u.pathname === '/repos/me/sentinl') return send(200, { stargazers_count: 2, forks_count: 1, subscribers_count: 1, open_issues_count: 3 });
    if (u.pathname === '/repos/me/sentinl/stargazers') return send(200, [{ starred_at: '2026-12-01T10:00:00Z', user: { login: 'star-one', html_url: 'https://github.com/star-one' } }, { starred_at: '2026-12-05T10:00:00Z', user: { login: 'star-two', html_url: 'https://github.com/star-two' } }]);
    if (u.pathname === '/repos/me/sentinl/forks') return send(200, [{ owner: { login: 'forker' }, html_url: 'https://github.com/forker/sentinl', created_at: '2026-12-02T00:00:00Z', pushed_at: '2026-12-06T00:00:00Z' }]);
    if (u.pathname === '/repos/me/limited') return send(403, { message: 'API rate limit exceeded' });
    return send(404, { message: 'mock: ' + u.pathname });
  }).listen(0, '127.0.0.1', r); });
  process.env.GITHUB_API_BASE = `http://127.0.0.1:${ghMock.address().port}`;
  cp = createApp({ dataDir: path.join(TMP, 'cp'), adminEmails: ['olivia@example.test'], githubRepo: 'me/sentinl' });
  await new Promise((r) => { cpServer = cp.listen(0, '127.0.0.1', r); });
  cpBase = `http://127.0.0.1:${cpServer.address().port}`;
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
  owner = addUser('olivia', 'owner'); dev = addUser('dave', 'developer');
});

let olivia; let eve;
t('before linking: nothing to sign in with, and link needs an owner and an address', async () => {
  assert.deepStrictEqual(await (await sentinel('GET', '/central/public')).json(), { linked: false });
  assert.strictEqual((await sentinel('POST', '/central/link/start', { as: dev, body: { central: cpBase, url: base } })).status, 403);
  assert.strictEqual((await sentinel('POST', '/central/link/start', { as: owner, body: { central: cpBase } })).status, 400, 'a server with no public address cannot be reached by the control plane');
  assert.strictEqual((await sentinel('POST', '/central/link/start', { as: owner, body: { central: 'not a url', url: base } })).status, 400);
  assert.strictEqual((await sentinel('GET', '/central/start')).status, 302, 'not linked: back to the login page with a message');
});

t('link: code on the server, approval by a signed-in central account, credentials handed over once', async () => {
  olivia = await signup('olivia@example.test'); eve = await signup('eve@example.test');
  const start = await (await sentinel('POST', '/central/link/start', { as: owner, body: { central: cpBase, url: base, name: 'prod-1' } })).json();
  assert(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(start.user_code));
  assert.strictEqual((await (await sentinel('POST', '/central/link/poll', { as: owner })).json()).state, 'pending');
  assert.strictEqual((await plane('POST', '/api/link/approve', { body: { user_code: start.user_code } })).status, 401, 'approval needs a signed-in account');
  assert.strictEqual((await plane('POST', '/api/link/approve', { cookie: olivia.cookie, body: { user_code: 'ZZZZ-ZZZZ' } })).status, 404);
  const prev = await (await plane('GET', `/api/link/preview?code=${start.user_code}`, { cookie: olivia.cookie })).json();
  assert.deepStrictEqual([prev.name, prev.url], ['prod-1', base]);
  assert.strictEqual((await plane('POST', '/api/link/approve', { cookie: olivia.cookie, body: { user_code: start.user_code } })).status, 200);
  assert.strictEqual((await plane('POST', '/api/link/approve', { cookie: eve.cookie, body: { user_code: start.user_code } })).status, 409, 'a code works once');
  const done = await (await sentinel('POST', '/central/link/poll', { as: owner })).json();
  assert.strictEqual(done.state, 'linked');
  assert.strictEqual(JSON.stringify(done).includes('secret'), false, 'the instance secret is never returned to the browser');
  assert.strictEqual((await sentinel('POST', '/central/link/start', { as: owner, body: { central: cpBase, url: base } })).status, 409, 'already linked');
  assert.deepStrictEqual(await (await sentinel('GET', '/central/public')).json(), { linked: true });
  const stored = getDb().prepare("SELECT value FROM settings WHERE key = 'central_secret'").get().value;
  assert(stored.length > 60 && !/^[A-Za-z0-9_-]{43}$/.test(stored), 'the secret is stored encrypted');
});

t('the control plane lists the server, and a heartbeat marks it online', async () => {
  const before = (await (await plane('GET', '/api/instances', { cookie: olivia.cookie })).json()).instances;
  assert.strictEqual(before.length, 1); assert.strictEqual(before[0].name, 'prod-1');
  assert.deepStrictEqual((await (await plane('GET', '/api/instances', { cookie: eve.cookie })).json()).instances, [], 'another account sees nothing');
  await central.heartbeat();
  const after = (await (await plane('GET', '/api/instances', { cookie: olivia.cookie })).json()).instances[0];
  assert.strictEqual(after.online, true);
  assert.strictEqual((await plane('POST', '/api/instances/heartbeat', { bearer: `${after.id}.wrong`, body: {} })).status, 401);
});

t('before connecting: signing in with an unconnected central account is refused', async () => {
  const start = await sentinel('GET', '/central/start');
  const stateCookie = cookieOf(start, 'central_state');
  assert(stateCookie);
  const leg = await browserLeg(start.headers.get('location'), { account: olivia, stateCookie });
  assert(refused(leg.cb), 'sent to the login page with an explanation, and no session was created');
});

t('connect: a signed-in local user connects their central account; nobody else can use it', async () => {
  assert.strictEqual((await sentinel('POST', '/central/connect')).status, 401);
  const c = await (await sentinel('POST', '/central/connect', { as: owner })).json();
  const leg = await browserLeg(c.url, { account: olivia });
  assert(/\/admin\/central\?connected=1/.test(leg.cb.headers.get('location')));
  const st = await (await sentinel('GET', '/central/status', { as: owner })).json();
  assert(st.my_account && st.my_account.email === 'olivia@example.test');
  // eve owns no server here: the control plane refuses to issue a token for this server to her
  const c2 = await (await sentinel('POST', '/central/connect', { as: dev })).json();
  assert.strictEqual((await browserLeg(c2.url, { account: eve })).auth.status, 403);
});

let goodCallback;
t('sign in with the central account: a session for the connected local user', async () => {
  const start = await sentinel('GET', '/central/start');
  const leg = await browserLeg(start.headers.get('location'), { account: olivia, stateCookie: cookieOf(start, 'central_state') });
  assert.strictEqual(leg.cb.headers.get('location'), '/dashboard');
  const refresh = cookieOf(leg.cb, 'refreshToken');
  assert(refresh);
  assert.strictEqual((await sentinel('POST', '/auth/refresh', { headers: { Cookie: refresh } })).status, 200, 'the session works like a normal login');
  goodCallback = leg.loc;
});

t('sign-in is refused when: replayed, started in another browser, token tampered, state made up, redirect not the server\'s own, wrong purpose', async () => {
  assert(refused(await fetch(goodCallback, { redirect: 'manual' })), 'replay');
  const s2 = await sentinel('GET', '/central/start');
  assert(refused((await browserLeg(s2.headers.get('location'), { account: olivia, stateCookie: null })).cb), 'another browser (no state cookie)');
  const s3 = await sentinel('GET', '/central/start');
  const tam = await browserLeg(s3.headers.get('location'), { account: olivia, stateCookie: cookieOf(s3, 'central_state'), tamper: (l) => l.replace(/([?&]token=)([^&]{10})/, '$1AAAAAAAAAA') });
  assert(refused(tam.cb), 'tampered token');
  assert(refused(await fetch(`${base}/central/callback?state=nope&token=x`, { redirect: 'manual' })), 'unknown state');
  const s4 = new URL((await sentinel('GET', '/central/start')).headers.get('location'));
  s4.searchParams.set('redirect', 'https://evil.example/central/callback');
  assert.strictEqual((await fetch(s4, { redirect: 'manual', headers: { Cookie: olivia.cookie } })).status, 400, 'the control plane only redirects to the registered callback');
  const s5 = await sentinel('GET', '/central/start');
  const auth5 = await fetch(s5.headers.get('location'), { redirect: 'manual', headers: { Cookie: olivia.cookie } });
  const u = new URL(auth5.headers.get('location'));
  u.searchParams.set('token', u.searchParams.get('link_token'));
  assert(refused(await fetch(u, { redirect: 'manual', headers: { Cookie: cookieOf(s5, 'central_state') } })), 'a link-purpose token cannot sign in');
});

t('a central account connected to one user cannot be connected to another', async () => {
  const c = await (await sentinel('POST', '/central/connect', { as: dev })).json();
  await browserLeg(c.url, { account: olivia });
  assert.strictEqual((await (await sentinel('GET', '/central/status', { as: dev })).json()).my_account, null);
});

t('disconnect, then unlink: the connection and every connected account go, local logins stay', async () => {
  assert.strictEqual((await sentinel('DELETE', '/central/connect', { as: owner })).status, 200);
  assert.strictEqual((await (await sentinel('GET', '/central/status', { as: owner })).json()).my_account, null);
  assert.strictEqual((await sentinel('DELETE', '/central', { as: dev })).status, 403);
  assert.strictEqual((await sentinel('DELETE', '/central', { as: owner })).status, 200);
  assert.deepStrictEqual(await (await sentinel('GET', '/central/public')).json(), { linked: false });
  assert.strictEqual((await (await plane('GET', '/api/instances', { cookie: olivia.cookie })).json()).instances.length, 0, 'the control plane forgot it too');
  assert.strictEqual(getDb().prepare('SELECT COUNT(*) AS n FROM central_users').get().n, 0);
  assert.strictEqual((await sentinel('GET', '/health')).status, 200);
});

t('owner view: only the configured owner can open it; it counts linked servers and accounts, and shows GitHub stars and forks', async () => {
  // set up: olivia links a server again (it was unlinked above), so there is something to count
  const start = await (await sentinel('POST', '/central/link/start', { as: owner, body: { central: cpBase, url: base, name: 'prod-9' } })).json();
  assert.strictEqual((await plane('POST', '/api/link/approve', { cookie: olivia.cookie, body: { user_code: start.user_code } })).status, 200);
  assert.strictEqual((await (await sentinel('POST', '/central/link/poll', { as: owner })).json()).state, 'linked');
  await central.heartbeat();
  assert.strictEqual((await plane('GET', '/api/admin/overview')).status, 401, 'not signed in');
  assert.strictEqual((await plane('GET', '/api/admin/overview', { cookie: eve.cookie })).status, 403, 'a normal account cannot see the owner view');
  assert.strictEqual((await plane('GET', '/api/admin/github', { cookie: eve.cookie })).status, 403);
  assert.strictEqual((await (await plane('GET', '/api/me', { cookie: eve.cookie })).json()).is_admin, false);
  assert.strictEqual((await (await plane('GET', '/api/me', { cookie: olivia.cookie })).json()).is_admin, true);
  const o = await (await plane('GET', '/api/admin/overview', { cookie: olivia.cookie })).json();
  assert.deepStrictEqual([o.totals.accounts, o.totals.servers, o.totals.online_now], [2, 1, 1]);
  assert.strictEqual(o.servers[0].name, 'prod-9'); assert.strictEqual(o.servers[0].account_email, 'olivia@example.test');
  assert(o.versions && Object.values(o.versions).reduce((a, b) => a + b, 0) === 1);
  assert(!JSON.stringify(o).includes('secret_hash') && !JSON.stringify(o).includes('password'), 'no secrets in the owner view');
  const g = await (await plane('GET', '/api/admin/github', { cookie: olivia.cookie })).json();
  assert.deepStrictEqual([g.configured, g.stars, g.forks], [true, 2, 1]);
  assert.deepStrictEqual(g.stargazers.map((x) => x.login), ['star-two', 'star-one'], 'newest star first');
  assert.strictEqual(g.forked_by[0].owner, 'forker');
  const n = ghCalls.length; await plane('GET', '/api/admin/github', { cookie: olivia.cookie });
  assert.strictEqual(ghCalls.length, n, 'cached: GitHub is not asked again within 10 minutes');
});

t('owner view: without a configured repository it says so, and a GitHub failure does not break the page', async () => {
  const cp2 = createApp({ dataDir: path.join(TMP, 'cp2'), adminEmails: ['a@example.test'] });
  let srv2; await new Promise((r) => { srv2 = cp2.listen(0, '127.0.0.1', r); });
  const b2 = `http://127.0.0.1:${srv2.address().port}`;
  const su = await fetch(`${b2}/api/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@example.test', name: 'a', password: 'correct-horse-battery' }) });
  const ck = cookieOf(su, 'cp_session');
  const g = await (await fetch(`${b2}/api/admin/github`, { headers: { Cookie: ck } })).json();
  assert.strictEqual(g.configured, false);
  srv2.close(); cp2.close();
  const prevBase = process.env.GITHUB_API_BASE; process.env.GITHUB_API_BASE = 'http://127.0.0.1:1';
  const cp3 = createApp({ dataDir: path.join(TMP, 'cp3'), adminEmails: ['b@example.test'], githubRepo: 'me/none' });
  let srv3; await new Promise((r) => { srv3 = cp3.listen(0, '127.0.0.1', r); });
  const b3 = `http://127.0.0.1:${srv3.address().port}`;
  const su3 = await fetch(`${b3}/api/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'b@example.test', name: 'b', password: 'correct-horse-battery' }) });
  const g3 = await (await fetch(`${b3}/api/admin/github`, { headers: { Cookie: cookieOf(su3, 'cp_session') } })).json();
  assert.strictEqual(g3.configured, true); assert(g3.error, 'the failure is reported, not thrown');
  process.env.GITHUB_API_BASE = prevBase; srv3.close(); cp3.close();
  // 403 (rate limit / no access) and 404 (private repository): the message tells the owner what to do
  for (const [repoName, expect] of [['me/limited', /CP_GITHUB_TOKEN/], ['me/hidden', /private or misspelled/]]) {
    const cp4 = createApp({ dataDir: path.join(TMP, 'cp-' + repoName.replace('/', '-')), adminEmails: ['c@example.test'], githubRepo: repoName });
    let srv4; await new Promise((r) => { srv4 = cp4.listen(0, '127.0.0.1', r); });
    const b4 = `http://127.0.0.1:${srv4.address().port}`;
    const su4 = await fetch(`${b4}/api/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'c@example.test', name: 'c', password: 'correct-horse-battery' }) });
    const g5 = await (await fetch(`${b4}/api/admin/github`, { headers: { Cookie: cookieOf(su4, 'cp_session') } })).json();
    assert(expect.test(g5.error || ''), `${repoName}: ${g5.error}`);
    srv4.close(); cp4.close();
  }
});

t('control plane: wrong password, short password, duplicate email, no session, bearer token for apps', async () => {
  assert.strictEqual((await plane('POST', '/api/login', { body: { email: 'olivia@example.test', password: 'nope-nope-nope' } })).status, 401);
  assert.strictEqual((await plane('POST', '/api/login', { body: { email: 'ghost@example.test', password: 'nope-nope-nope' } })).status, 401);
  assert.strictEqual((await plane('POST', '/api/signup', { body: { email: 'x@example.test', name: 'x', password: 'short' } })).status, 400);
  assert.strictEqual((await plane('POST', '/api/signup', { body: { email: 'OLIVIA@example.test', name: 'x', password: 'correct-horse-battery' } })).status, 409);
  assert.strictEqual((await plane('GET', '/api/instances')).status, 401);
  const r = await plane('POST', '/api/login', { body: { email: 'olivia@example.test', password: 'correct-horse-battery' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await plane('GET', '/api/me', { bearer: (await r.json()).token })).status, 200, 'the desktop app signs in with the bearer token');
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n  ${e.stack.split('\n').slice(0, 3).join('\n  ')}`); }
  }
  central.stopHeartbeat();
  fs.rmSync(TMP, { recursive: true, force: true });
  if (failed) { console.log(`\n${failed} central_account test(s) FAILED`); process.exit(1); }
  console.log('\nall central_account tests passed');
  process.exit(0);
})();
