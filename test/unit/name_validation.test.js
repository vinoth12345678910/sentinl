// Run: node test/unit/name_validation.test.js
// F5 and F6 of the full audit (docs/SECURITY_AUDIT_FULL_2026-12-09.md): team and project names and descriptions were not
// checked. A number was accepted as a team name and stored as "12345.0"; a 200,000-character name was accepted and made
// the Teams page 2 million pixels wide. Names must be text of 1 to 100 characters, descriptions text of up to 500.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-names-'));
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
const call = async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
};
const expect400 = async (method, url, body, why) => { const r = await call(method, url, body); assert.strictEqual(r.status, 400, `${why}: got ${r.status} ${r.text.slice(0, 100)}`); assert.ok(r.json && typeof r.json.message === 'string'); return r; };

t('setup: an owner', async () => {
  const info = getDb().prepare("INSERT INTO users (username, email, password_hash, api_key, role) VALUES ('olivia', 'o@example.test', 'x', ?, 'owner')").run(authService.generateApiKey());
  owner = { id: Number(info.lastInsertRowid), username: 'olivia', role: 'owner' };
  owner.token = authService.generateAccessToken(owner);
});

// ---- teams: create ------------------------------------------------------------------------------------------------
t('team create: a number is not a name (it used to be stored as "12345.0")', async () => { await expect400('POST', '/teams', { name: 12345 }, 'number'); });
t('team create: an object, an array and a boolean are not names either', async () => {
  for (const v of [{ x: 1 }, ['a'], true]) await expect400('POST', '/teams', { name: v }, JSON.stringify(v));
});
t('team create: empty and whitespace-only names are refused', async () => { for (const v of ['', '   ']) await expect400('POST', '/teams', { name: v }, JSON.stringify(v)); });
t('team create: 101 characters is too long; exactly 100 is fine', async () => {
  const long = await expect400('POST', '/teams', { name: 'a'.repeat(101) }, '101 chars'); assert.match(long.json.message, /100/);
  assert.strictEqual((await call('POST', '/teams', { name: 'b'.repeat(100) })).status, 201);
});
t('team create: the name is stored trimmed', async () => {
  const r = await call('POST', '/teams', { name: '  padded  ' }); assert.strictEqual(r.status, 201); assert.strictEqual(r.json.name, 'padded');
});
t('team create: the description must be text of up to 500 characters (or absent)', async () => {
  await expect400('POST', '/teams', { name: 'd1', description: 5 }, 'number description');
  await expect400('POST', '/teams', { name: 'd2', description: 'x'.repeat(501) }, '501 chars');
  assert.strictEqual((await call('POST', '/teams', { name: 'd3', description: 'x'.repeat(500) })).status, 201);
  assert.strictEqual((await call('POST', '/teams', { name: 'd4' })).status, 201);
});

// ---- teams: rename ------------------------------------------------------------------------------------------------
t('team rename: wrong type and too-long names are refused; a good rename still works', async () => {
  const id = (await call('POST', '/teams', { name: 'to-rename' })).json.id;
  await expect400('PATCH', `/teams/${id}`, { name: 12345 }, 'number');
  await expect400('PATCH', `/teams/${id}`, { name: 'a'.repeat(101) }, '101 chars');
  await expect400('PATCH', `/teams/${id}`, { name: '   ' }, 'blank');
  await expect400('PATCH', `/teams/${id}`, { description: 'x'.repeat(501) }, 'long description');
  const ok = await call('PATCH', `/teams/${id}`, { name: 'renamed', description: 'fine' });
  assert.strictEqual(ok.status, 200); assert.strictEqual(ok.json.name, 'renamed');
});

// ---- projects ------------------------------------------------------------------------------------------------------
t('project create: 101 characters is too long; a number and a long description are refused', async () => {
  await expect400('POST', '/projects', { name: 'p'.repeat(101) }, '101 chars');
  await expect400('POST', '/projects', { name: 12345 }, 'number');
  await expect400('POST', '/projects', { name: 'ok', description: 'x'.repeat(501) }, 'long description');
  assert.strictEqual((await call('POST', '/projects', { name: 'p'.repeat(100) })).status, 201);
});
t('project rename: wrong type and too-long names are refused; a good rename still works', async () => {
  const id = (await call('POST', '/projects', { name: 'proj-to-rename' })).json.id;
  await expect400('PATCH', `/projects/${id}`, { name: 12345 }, 'number');
  await expect400('PATCH', `/projects/${id}`, { name: 'a'.repeat(101) }, '101 chars');
  await expect400('PATCH', `/projects/${id}`, { description: ['x'] }, 'array description');
  const ok = await call('PATCH', `/projects/${id}`, { name: 'proj-renamed' });
  assert.strictEqual(ok.status, 200); assert.strictEqual(ok.json.name, 'proj-renamed');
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
  console.log('all name_validation tests passed');
  process.exit(0);
})();
