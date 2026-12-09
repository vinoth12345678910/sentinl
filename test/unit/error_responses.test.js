// Run: node test/unit/error_responses.test.js
// Findings F2 and F3 of the security audit, plus two small UI findings (docs/SECURITY_AUDIT_RUN_2026-12-09.md,
// docs/SDE_TEST_RUN_2026-12-09.md):
//   F2  malformed JSON answered 500 instead of 400
//   F3  renaming a team or project to a taken name answered 500 with the raw SQLite error text
//   S1  /favicon.ico answered 404, which the browser logs as a console error on every first visit
//   --  the import error named an internal field ("repo_url")
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-errs-'));
const REPOS = path.join(TMP, 'repos'); fs.mkdirSync(REPOS);
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
Object.assign(process.env, {
  REPOS_BASE_PATH: REPOS, DATA_PATH: DATA, SCRIPTS_PATH: path.resolve(__dirname, '../../scripts'),
  GITHUB_WEBHOOK_SECRET: 'x', SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  API_RATE_LIMIT_MAX: '100000',
});

const { getDb } = require('../../src/db');
const authService = require('../../src/services/authService');
const app = require('../../src/app');

let base; let server; let owner;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const call = async (method, url, body, { raw = false } = {}) => {
  const r = await fetch(base + url, {
    method,
    headers: { Authorization: `Bearer ${owner.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : (raw ? body : JSON.stringify(body)),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
};

t('setup: an owner', async () => {
  const info = getDb().prepare("INSERT INTO users (username, email, password_hash, api_key, role) VALUES ('olivia', 'o@example.test', 'x', ?, 'owner')").run(authService.generateApiKey());
  owner = { id: Number(info.lastInsertRowid), username: 'olivia', role: 'owner' };
  owner.token = authService.generateAccessToken(owner);
});

t('F2: malformed JSON is a 400 with a plain message, not a 500', async () => {
  const r = await call('POST', '/teams', '{bad json', { raw: true });
  assert.strictEqual(r.status, 400, r.text);
  assert.match(r.json.message, /JSON/i);
});

t('F2: a valid body still works', async () => {
  assert.strictEqual((await call('POST', '/teams', { name: 'one' })).status, 201);
});

t('F3: renaming a team to a taken name is a 409 that does not show database text', async () => {
  const two = (await call('POST', '/teams', { name: 'two' })).json;
  const r = await call('PATCH', `/teams/${two.id}`, { name: 'one' });
  assert.strictEqual(r.status, 409, r.text);
  assert.ok(!/UNIQUE|constraint|teams\.name|SQLITE/i.test(r.text), r.text);
});

t('F3: renaming a project to a taken name is a 409 that does not show database text', async () => {
  await call('POST', '/projects', { name: 'p-one' });
  const two = (await call('POST', '/projects', { name: 'p-two' })).json;
  const r = await call('PATCH', `/projects/${two.id}`, { name: 'p-one' });
  assert.strictEqual(r.status, 409, r.text);
  assert.ok(!/UNIQUE|constraint|projects\.name|SQLITE/i.test(r.text), r.text);
});

t('F3: an ordinary rename still works', async () => {
  const x = (await call('POST', '/teams', { name: 'three' })).json;
  const r = await call('PATCH', `/teams/${x.id}`, { name: 'three-renamed' });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.json.name, 'three-renamed');
});

t('S1: /favicon.ico is answered quietly (204), not with a 404 the browser logs as an error', async () => {
  const r = await fetch(base + '/favicon.ico');
  assert.strictEqual(r.status, 204);
});

t('import: a bad repository URL is explained without internal field names', async () => {
  const r = await call('POST', '/apps/import', { repo_name: 'x', repo_url: 'not a url' });
  assert.strictEqual(r.status, 400, r.text);
  assert.ok(!/repo_url/.test(r.json.message), r.json.message);
  assert.match(r.json.message, /github\.com\/owner\/repo/);
});

(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n     ${String(e.message).split('\n')[0]}`); }
  }
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  if (failed) { console.error(`${failed} test(s) failed`); process.exit(1); }
  console.log('all error_responses tests passed');
  process.exit(0);
})();
