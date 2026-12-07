// Run: node test/unit/versions_api.test.js
// Boots the real Express app on a random port with a temp data dir and a stub rollback.sh.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-api-'));
const REPOS = path.join(TMP, 'repos'); fs.mkdirSync(REPOS);
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
const SCRIPTS = path.join(TMP, 'scripts'); fs.mkdirSync(SCRIPTS);
const STUB_OUT = path.join(TMP, 'rollback-calls.log');
fs.writeFileSync(path.join(SCRIPTS, 'rollback.sh'), '#!/bin/bash\necho "target=[${ROLLBACK_TARGET_IMAGE:-}] args=$*" >> "$STUB_OUT"\n', { mode: 0o755 });
Object.assign(process.env, {
  REPOS_BASE_PATH: REPOS, DATA_PATH: DATA, SCRIPTS_PATH: SCRIPTS, STUB_OUT,
  GITHUB_WEBHOOK_SECRET: 'x', SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa',
});

const appConfigService = require('../../src/services/appConfigService');
const app = require('../../src/app');

const KEY = process.env.SENTINEL_API_KEY;
let base; let server; let failed = 0;
const results = [];
function t(name, fn) { results.push([name, fn]); }
const api = (method, url, { auth = true } = {}) =>
  fetch(base + url, { method, headers: auth ? { 'x-api-key': KEY } : {} }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitForCalls(n, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const lines = fs.existsSync(STUB_OUT) ? fs.readFileSync(STUB_OUT, 'utf8').split('\n').filter(Boolean) : [];
    if (lines.length >= n) return lines;
    await sleep(50);
  }
  return fs.existsSync(STUB_OUT) ? fs.readFileSync(STUB_OUT, 'utf8').split('\n').filter(Boolean) : [];
}
const deploymentFiles = () => fs.readdirSync(path.join(REPOS, 'myapp', 'deployments')).length;

function seed(id, state, branch = 'main') {
  const dir = path.join(REPOS, 'myapp', 'deployments'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    deployment_id: id, repo_name: 'myapp', branch, commit_hash: `sha-${id}`, state,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', failure_reason: null,
  }));
}
function seedOther(id) {
  const dir = path.join(REPOS, 'otherapp', 'deployments'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ deployment_id: id, repo_name: 'otherapp', state: 'SUCCESS', created_at: '2026-01-01T00:00:00Z' }));
}

let goodToken;

t('versions requires authentication', async () => {
  assert.strictEqual((await api('GET', '/apps/myapp/versions', { auth: false })).status, 401);
});
t('versions rejects a bad repo name', async () => {
  assert.strictEqual((await api('GET', '/apps/bad%20name/versions')).status, 400);
});
t('versions lists successful deployments', async () => {
  const r = await api('GET', '/apps/myapp/versions');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.map((v) => v.deployment_id), ['deploy-myapp-1']);
});
t('rollback-token: ok for a successful deployment', async () => {
  const r = await api('POST', '/apps/myapp/deployments/deploy-myapp-1/rollback-token');
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.token && r.body.expires_at && r.body.path === `/rollback/${r.body.token}`);
  goodToken = r.body.token;
});
t('rollback-token: refuses a failed, unknown or foreign deployment', async () => {
  assert.strictEqual((await api('POST', '/apps/myapp/deployments/deploy-myapp-2/rollback-token')).status, 400);
  assert.strictEqual((await api('POST', '/apps/myapp/deployments/deploy-myapp-999/rollback-token')).status, 404);
  assert.strictEqual((await api('POST', '/apps/myapp/deployments/deploy-other-1/rollback-token')).status, 400);
  assert.strictEqual((await api('POST', '/apps/myapp/deployments/deploy-myapp-1/rollback-token', { auth: false })).status, 401);
});
t('GET rollback link describes the target and has NO side effects', async () => {
  const before = deploymentFiles();
  const r = await api('GET', `/rollback-links/${goodToken}`, { auth: false });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.repo_name, 'myapp');
  assert.strictEqual(r.body.target_deployment, 'deploy-myapp-1');
  assert.strictEqual(r.body.commit_hash, 'sha-deploy-myapp-1');
  await sleep(300);
  assert.strictEqual(deploymentFiles(), before, 'GET must not create a deployment');
  assert.ok(!fs.existsSync(STUB_OUT), 'GET must not run rollback');
});
t('rollback link with a bad or tampered token is rejected and does nothing', async () => {
  const before = deploymentFiles();
  assert.strictEqual((await api('GET', '/rollback-links/not-a-token', { auth: false })).status, 404);
  assert.strictEqual((await api('POST', '/rollback-links/not-a-token', { auth: false })).status, 404);
  assert.strictEqual((await api('POST', `/rollback-links/${goodToken.slice(0, -3)}AAA`, { auth: false })).status, 404);
  assert.strictEqual(deploymentFiles(), before);
});
t('POST rollback link starts a rollback to exactly that version', async () => {
  const before = deploymentFiles();
  const r = await api('POST', `/rollback-links/${goodToken}`, { auth: false });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.target_deployment, 'deploy-myapp-1');
  assert.strictEqual(deploymentFiles(), before + 1, 'a rollback deployment record is created');
  const calls = await waitForCalls(1);
  assert.ok(calls[0].startsWith('target=[myapp:deploy-myapp-1]'), calls[0]);
  assert.ok(calls[0].includes('http://localhost:8080/health 8080 3000'), calls[0]);
});
t('a signed rollback link works ONCE: the second use is refused (410), a read-only GET still works', async () => {
  const again = await api('POST', `/rollback-links/${goodToken}`, { auth: false });
  assert.strictEqual(again.status, 410, 'a used link must not roll back again');
  assert.strictEqual((await api('GET', `/rollback-links/${goodToken}`, { auth: false })).status, 200, 'viewing the link stays harmless');
});
t('per-deployment rollback route now passes the chosen version to the script', async () => {
  const r = await api('POST', '/apps/myapp/deployments/deploy-myapp-1/rollback');
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const calls = await waitForCalls(2);
  assert.ok(calls[1].startsWith('target=[myapp:deploy-myapp-1]'), calls[1]);
});
t('plain rollback route has no target (uses the previous image)', async () => {
  const r = await api('POST', '/apps/myapp/rollback');
  assert.strictEqual(r.status, 200);
  const calls = await waitForCalls(3);
  assert.ok(calls[2].startsWith('target=[]'), calls[2]);
});
t('preflight report: 404 when none, 200 when present', async () => {
  assert.strictEqual((await api('GET', '/apps/myapp/preflight/deploy-myapp-1')).status, 404);
  fs.mkdirSync(path.join(REPOS, 'myapp', 'preflight'), { recursive: true });
  fs.writeFileSync(path.join(REPOS, 'myapp', 'preflight', 'deploy-myapp-1.json'), JSON.stringify({ passed: false, blocking: [{ rule: 'x' }], warnings: [] }));
  const r = await api('GET', '/apps/myapp/preflight/deploy-myapp-1');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.passed, false);
  assert.strictEqual((await api('GET', '/apps/myapp/preflight/..%2F..%2Fetc')).status, 400);
});
t('preflight dry-run: 404 without source, scans when present', async () => {
  assert.strictEqual((await api('POST', '/apps/myapp/preflight')).status, 404);
  const src = path.join(REPOS, 'myapp', 'source'); fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'Dockerfile'), 'FROM node:20\nUSER node\n');
  fs.writeFileSync(path.join(src, 'leak.js'), `const k = "${'AKIA' + 'ABCDEFGHIJKLMNOP'}";\n`);
  const r = await api('POST', '/apps/myapp/preflight');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.passed, false);
  assert.deepStrictEqual(r.body.blocking.map((f) => f.rule), ['aws-access-key']);
  assert.ok(!JSON.stringify(r.body).includes('AKIA' + 'ABCDEFGHIJKLMNOP'));
});
t('preflight dry-run with GUARD_CVE=1 includes dependency findings; an unreachable OSV still answers 200', async () => {
  const http = require('http');
  const osv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/querybatch') return res.end(JSON.stringify({ results: JSON.parse(body).queries.map((q) => (q.package.name === 'lodash' ? { vulns: [{ id: 'GHSA-x' }] } : {})) }));
      res.end(JSON.stringify({ database_specific: { severity: 'HIGH' }, affected: [{ package: { name: 'lodash', ecosystem: 'npm' }, ranges: [{ events: [{ fixed: '4.17.21' }] }] }] }));
    });
  });
  await new Promise((r) => osv.listen(0, '127.0.0.1', r));
  fs.writeFileSync(path.join(REPOS, 'myapp', 'source', 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'node_modules/lodash': { version: '4.17.15' } } }));
  try {
    process.env.GUARD_CVE = '1';
    process.env.OSV_API_URL = `http://127.0.0.1:${osv.address().port}`;
    const r = await api('POST', '/apps/myapp/preflight');
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.blocking.some((f) => f.rule === 'vulnerable-dependency' && f.package === 'lodash'), JSON.stringify(r.body.blocking));
    assert.deepStrictEqual(r.body.dependencies, { checked: 1, vulnerable: 1, skipped: null });

    process.env.OSV_API_URL = 'http://127.0.0.1:1';
    const down = await api('POST', '/apps/myapp/preflight');
    assert.strictEqual(down.status, 200);
    assert.ok(down.body.dependencies.skipped.includes('OSV unreachable'));
    assert.ok(!down.body.blocking.some((f) => f.rule === 'vulnerable-dependency'));
  } finally {
    delete process.env.GUARD_CVE;
    delete process.env.OSV_API_URL;
    osv.close();
  }
});
t('preflight dry-run with GUARD_ENV_DRIFT=1 flags only the variables the app does not have', async () => {
  fs.writeFileSync(path.join(REPOS, 'myapp', 'source', 'server.js'), 'const a = process.env.DATABASE_URL;\nconst b = process.env.SESSION_SECRET;\n');
  const { getDb } = require('../../src/db');
  getDb().prepare("INSERT OR REPLACE INTO app_env_vars (repo_name, key, value_encrypted) VALUES ('myapp', 'SESSION_SECRET', 'not-a-real-ciphertext')").run();
  try {
    process.env.GUARD_ENV_DRIFT = '0'; // the check is on by default now: switching it off must still work
    const off = await api('POST', '/apps/myapp/preflight');
    assert.strictEqual(off.body.env_drift, undefined, 'off when switched off');
    process.env.GUARD_ENV_DRIFT = '1';
    const r = await api('POST', '/apps/myapp/preflight');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.env_drift.missing, ['DATABASE_URL']);
    assert.ok(r.body.warnings.some((w) => w.rule === 'missing-env-var' && w.name === 'DATABASE_URL'));
    assert.ok(!JSON.stringify(r.body).includes('not-a-real-ciphertext'));
  } finally {
    delete process.env.GUARD_ENV_DRIFT;
  }
});
t('existing endpoints still work (health)', async () => {
  const r = await api('GET', '/health', { auth: false });
  assert.strictEqual(r.status, 200);
});

(async () => {
  appConfigService.createAppConfig('myapp', 'https://github.com/x/myapp');
  appConfigService.updateAppConfig('myapp', { host_port: 8080, container_port: 3000, health_path: '/health' });
  seed('deploy-myapp-1', 'SUCCESS'); seed('deploy-myapp-2', 'FAILED_AT_VERIFY'); seedOther('deploy-other-1');

  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  for (const [name, fn] of results) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n     ${e.message}`); }
  }
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  if (failed) { console.error(`${failed} test(s) failed`); process.exit(1); }
  console.log('all versions_api tests passed');
  process.exit(0);
})();
