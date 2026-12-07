// Run: node test/unit/canary_api.test.js
// Canary over real HTTP: who may do what, validation, and the readiness check. The real app on a random port,
// a temp database, and fakes for docker/nginx (no Docker, no nginx needed).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-canapi-'));
const REPOS = path.join(TMP, 'repos'); fs.mkdirSync(REPOS);
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
Object.assign(process.env, {
  REPOS_BASE_PATH: REPOS, DATA_PATH: DATA, SCRIPTS_PATH: path.resolve(__dirname, '../../scripts'),
  GITHUB_WEBHOOK_SECRET: 'x', SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa', API_RATE_LIMIT_MAX: '100000',
});
delete process.env.ALERT_WEBHOOK_URL;

const { getDb } = require('../../src/db');
const appConfigService = require('../../src/services/appConfigService');
const authService = require('../../src/services/authService');
const canary = require('../../src/services/canaryService');
const traffic = require('../../src/services/trafficService');
const app = require('../../src/app');

const ADMIN_KEY = process.env.SENTINEL_API_KEY;
let base; let server;
const people = {};
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

function call(method, url, { as = null, body } = {}) {
  const h = {};
  if (as === 'adminkey') h['x-api-key'] = ADMIN_KEY; else if (as) h.Authorization = `Bearer ${as.token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  return fetch(base + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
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

let calls; let nginxFails;
function installFakes() {
  calls = []; nginxFails = false;
  canary.setOps({
    probe: async () => true, containerRunning: async () => true,
    removeContainer: async (n) => { calls.push(['rm', n]); },
    applyWeights: async (st, p) => { calls.push(['weights', p]); if (nginxFails) throw new Error('nginx boom'); },
    replaceStable: async () => true, sleep: async () => {},
  });
}
const begin = (over = {}) => ({
  deployment_id: 'deploy-web-1', image: 'web:deploy-web-1', canary_port: 20111, canary_container: 'web-canary',
  stable_port: 8080, container_port: 3000, health_path: '/health', ...over,
});

t('set up: an owner, a developer who created "web", a viewer who was given it, and a stranger', () => {
  const olivia = addUser('olivia', 'owner');
  const dave = addUser('dave', 'developer');
  const vic = addUser('vic', 'viewer');
  addUser('sam', 'developer');
  appConfigService.createAppConfig('web', 'https://github.com/x/web', dave.id);
  getDb().prepare('INSERT INTO app_access (repo_name, user_id) VALUES (?, ?)').run('web', vic.id);
  fs.mkdirSync(path.join(REPOS, 'web', 'deployments'), { recursive: true });
  fs.writeFileSync(path.join(REPOS, 'web', 'deployments', 'deploy-web-1.json'), JSON.stringify({ deployment_id: 'deploy-web-1', repo_name: 'web', state: 'CANARY', created_at: new Date().toISOString() }));
  assert.ok(olivia.id);
});

t('strategy: anyone who can see the app can read it; strangers get 404; anonymous 401', async () => {
  installFakes();
  assert.strictEqual(await status('GET', '/apps/web/strategy'), 401);
  const r = await j(await call('GET', '/apps/web/strategy', { as: people.vic }));
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.body.strategy, r.body.steps], ['standard', [10, 50, 100]]);
  assert.strictEqual(await status('GET', '/apps/web/strategy', { as: people.sam }), 404);
  assert.strictEqual(await status('GET', '/apps/bad%20name/strategy', { as: people.olivia }), 400);
});

t('strategy: a developer can change it, a viewer cannot; invalid settings are 400; the change is audited', async () => {
  assert.strictEqual(await status('PUT', '/apps/web/strategy', { as: people.vic, body: { strategy: 'canary' } }), 403);
  assert.strictEqual(await status('PUT', '/apps/web/strategy', { as: people.sam, body: { strategy: 'canary' } }), 404);
  for (const b of [{ strategy: 'blue' }, { steps: [10, 50] }, { step_seconds: 1 }, [], {}]) {
    const s = await status('PUT', '/apps/web/strategy', { as: people.dave, body: b });
    if (JSON.stringify(b) === '{}') assert.strictEqual(s, 200, 'an empty update is harmless');
    else assert.strictEqual(s, 400, JSON.stringify(b));
  }
  const ok = await j(await call('PUT', '/apps/web/strategy', { as: people.dave, body: { strategy: 'canary', steps: [20, 100], step_seconds: 30 } }));
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual([ok.body.strategy, ok.body.steps, ok.body.step_seconds], ['canary', [20, 100], 30]);
  assert.strictEqual(fs.readFileSync(path.join(REPOS, 'web', 'strategy.txt'), 'utf8').trim(), 'canary');
  const row = getDb().prepare("SELECT username FROM audit_log WHERE action = 'canary.strategy' ORDER BY id DESC LIMIT 1").get();
  assert.strictEqual(row.username, 'dave');
});

t('status says whether canary can run: it needs an nginx config with the Sentinel upstream block', async () => {
  let r = await j(await call('GET', '/apps/web/canary', { as: people.vic }));
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.ready.ok, false);
  assert.ok(/no domain yet/.test(r.body.ready.reason));
  assert.strictEqual(r.body.current, null);
  assert.deepStrictEqual(r.body.history, []);

  const conf = path.join(TMP, 'web.conf');
  fs.writeFileSync(conf, 'server { proxy_pass http://localhost:8080; }\n');
  fs.writeFileSync(path.join(REPOS, 'web', 'nginx_conf.txt'), conf);
  r = await j(await call('GET', '/apps/web/canary', { as: people.vic }));
  assert.ok(/older version of Sentinel/.test(r.body.ready.reason), 'a config without the upstream block');

  fs.writeFileSync(conf, `${traffic.BEGIN}\nupstream sentinel_web {\n  server 127.0.0.1:8080;\n}\n${traffic.END}\nserver { proxy_pass http://sentinel_web; }\n`);
  r = await j(await call('GET', '/apps/web/canary', { as: people.vic }));
  assert.deepStrictEqual(r.body.ready, { ok: true, reason: null });
  assert.strictEqual(await status('GET', '/apps/web/canary', { as: people.sam }), 404);
});

t('begin is for the pipeline only: not even the app creator or a developer can start a canary by hand', async () => {
  for (const who of [people.dave, people.vic, people.olivia]) {
    const s = await status('POST', '/apps/web/canary/begin', { as: who, body: begin() });
    assert.ok(s === 403, `${who.username} got ${s}`);
  }
  assert.strictEqual(await status('POST', '/apps/web/canary/begin', { body: begin() }), 401);
  assert.strictEqual(calls.length, 0, 'nothing happened');
});

t('begin with the pipeline key starts the rollout; bad bodies are 400; an nginx failure is 502 and cleans up', async () => {
  for (const bad of [begin({ canary_port: 0 }), begin({ image: 'a b' }), begin({ deployment_id: '../x' }), {}]) {
    assert.strictEqual(await status('POST', '/apps/web/canary/begin', { as: 'adminkey', body: bad }), 400);
  }
  nginxFails = true;
  const bad = await j(await call('POST', '/apps/web/canary/begin', { as: 'adminkey', body: begin() }));
  assert.strictEqual(bad.status, 502);
  assert.ok(/nginx boom/.test(bad.body.message));
  assert.ok(calls.some((c) => c[0] === 'rm'), 'the canary container is removed when traffic cannot be sent to it');

  nginxFails = false; calls.length = 0;
  const ok = await j(await call('POST', '/apps/web/canary/begin', { as: 'adminkey', body: begin() }));
  assert.strictEqual(ok.status, 201);
  assert.deepStrictEqual([ok.body.status, ok.body.weight, ok.body.steps], ['running', 20, [20, 100]]);
  assert.deepStrictEqual(calls, [['weights', 20]]);
  const st = await j(await call('GET', '/apps/web/canary', { as: people.vic }));
  assert.strictEqual(st.body.current.status, 'running');
  assert.strictEqual(st.body.current.canary.port, 20111);
});

t('promote and abort need the production permission: viewers and developers cannot, strangers see nothing, owners can', async () => {
  assert.strictEqual(await status('POST', '/apps/web/canary/abort', { as: people.dave, body: {} }), 403, 'a developer may not touch production traffic');
  assert.strictEqual(await status('POST', '/apps/web/canary/promote', { as: people.dave }), 403);
  assert.strictEqual(await status('POST', '/apps/web/canary/abort', { as: people.vic, body: {} }), 403);
  assert.strictEqual(await status('POST', '/apps/web/canary/promote', { as: people.vic }), 403);
  assert.strictEqual(await status('POST', '/apps/web/canary/abort', { as: people.sam, body: {} }), 404);
  assert.strictEqual(await status('POST', '/apps/web/canary/promote', { as: people.sam }), 404);
  assert.strictEqual(await status('POST', '/apps/web/canary/abort', { body: {} }), 401);
  const st = await j(await call('GET', '/apps/web/canary', { as: people.vic }));
  assert.strictEqual(st.body.current.status, 'running', 'still running after all those refusals');
});

t('an owner can abort: the stable version keeps serving, the reason and the person are recorded', async () => {
  calls.length = 0;
  const r = await j(await call('POST', '/apps/web/canary/abort', { as: people.olivia, body: { reason: 'error spike in my logs' } }));
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.body.status, r.body.abort_reason, r.body.weight], ['aborted', 'error spike in my logs', 0]);
  assert.deepStrictEqual(calls, [['weights', 0], ['rm', 'web-canary']]);
  assert.strictEqual(await status('POST', '/apps/web/canary/abort', { as: people.olivia, body: {} }), 409, 'nothing left to abort');
  assert.strictEqual(await status('POST', '/apps/web/canary/promote', { as: people.olivia }), 409, 'nothing left to promote');
  const hist = (await j(await call('GET', '/apps/web/canary', { as: people.vic }))).body.history;
  assert.strictEqual(hist[0].status, 'aborted');
  const dep = JSON.parse(fs.readFileSync(path.join(REPOS, 'web', 'deployments', 'deploy-web-1.json'), 'utf8'));
  assert.strictEqual(dep.state, 'FAILED_AT_CANARY');
});

t('an owner can promote a running canary: zero-downtime order, and the deployment succeeds', async () => {
  fs.writeFileSync(path.join(REPOS, 'web', 'deployments', 'deploy-web-2.json'), JSON.stringify({ deployment_id: 'deploy-web-2', repo_name: 'web', state: 'CANARY', created_at: new Date().toISOString() }));
  await call('POST', '/apps/web/canary/begin', { as: 'adminkey', body: begin({ deployment_id: 'deploy-web-2', image: 'web:deploy-web-2' }) });
  calls.length = 0;
  const r = await j(await call('POST', '/apps/web/canary/promote', { as: people.olivia }));
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.status, 'promoted');
  assert.deepStrictEqual(calls, [['weights', 100], ['weights', 0], ['rm', 'web-canary']]);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(REPOS, 'web', 'deployments', 'deploy-web-2.json'), 'utf8')).state, 'SUCCESS');
});

t('an app that does not exist or has no canary answers clearly', async () => {
  assert.strictEqual(await status('GET', '/apps/ghost/canary', { as: people.olivia }), 404);
  assert.strictEqual(await status('POST', '/apps/ghost/canary/promote', { as: people.olivia }), 404);
  appConfigService.createAppConfig('plain', 'https://github.com/x/plain', people.dave.id);
  fs.mkdirSync(path.join(REPOS, 'plain'), { recursive: true });
  const r = await j(await call('GET', '/apps/plain/canary', { as: people.dave }));
  assert.deepStrictEqual([r.status, r.body.current, r.body.strategy.strategy], [200, null, 'standard']);
  assert.strictEqual(await status('POST', '/apps/plain/canary/promote', { as: people.olivia }), 409);
});

(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n     ${e.message}`); }
  }
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  if (failed) { console.error(`${failed} test(s) failed`); process.exit(1); }
  console.log('all canary_api tests passed');
  process.exit(0);
})();
