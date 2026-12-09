// Run: node test/unit/teams_scope.test.js
// F1 of the security audit (docs/SECURITY_AUDIT_RUN_2026-12-09.md): GET /teams and GET /teams/:id answered every
// signed-in user, even a viewer, with every team, its members' emails and its projects' rows.
// Owners see everything; anyone else sees only the teams they belong to, and only their own projects inside them.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-teams-'));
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

let base; let server;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const people = {};
const call = (method, url, as, body) => fetch(base + url, {
  method,
  headers: { Authorization: `Bearer ${as.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const j = async (r) => ({ status: r.status, body: await r.json().catch(() => null) });

function addUser(username, role) {
  const info = getDb().prepare("INSERT INTO users (username, email, password_hash, api_key, role) VALUES (?, ?, 'x', ?, ?)")
    .run(username, `${username}@example.test`, authService.generateApiKey(), role);
  const user = { id: Number(info.lastInsertRowid), username, role };
  user.token = authService.generateAccessToken(user);
  people[username] = user;
}

let teamA; let teamB; let ownerProject; let devProject;
t('setup: owner makes two teams, a project each, and puts the developer in team A only', async () => {
  addUser('olivia', 'owner'); addUser('dave', 'developer'); addUser('vic', 'viewer'); addUser('erin', 'developer');
  teamA = (await j(await call('POST', '/teams', people.olivia, { name: 'team-a' }))).body.id;
  teamB = (await j(await call('POST', '/teams', people.olivia, { name: 'team-b' }))).body.id;
  ownerProject = (await j(await call('POST', '/projects', people.olivia, { name: 'owner-project', description: 'OWNER-ONLY' }))).body.id;
  devProject = (await j(await call('POST', '/projects', people.dave, { name: 'dave-project' }))).body.id;
  assert.ok(teamA && teamB && ownerProject && devProject);
  for (const [team, user] of [[teamA, 'dave'], [teamA, 'erin'], [teamB, 'erin']]) {
    assert.strictEqual((await call('POST', `/teams/${team}/members`, people.olivia, { user_id: people[user].id })).status, 201);
  }
  for (const [team, proj] of [[teamA, ownerProject], [teamA, devProject], [teamB, ownerProject]]) {
    assert.strictEqual((await call('POST', `/teams/${team}/projects`, people.olivia, { project_id: proj })).status, 201);
  }
});

t('owner lists every team and reads any team in full', async () => {
  const list = (await j(await call('GET', '/teams', people.olivia))).body;
  assert.deepStrictEqual(list.map((x) => x.name).sort(), ['team-a', 'team-b']);
  const a = (await j(await call('GET', `/teams/${teamA}`, people.olivia))).body;
  assert.strictEqual(a.members.length, 2); assert.strictEqual(a.projects.length, 2);
});

t('a viewer who belongs to no team sees no teams and gets 404 for a team id', async () => {
  const list = await j(await call('GET', '/teams', people.vic));
  assert.strictEqual(list.status, 200); assert.deepStrictEqual(list.body, []);
  assert.strictEqual((await call('GET', `/teams/${teamA}`, people.vic)).status, 404);
});

t('a developer sees only the team they belong to', async () => {
  const list = (await j(await call('GET', '/teams', people.dave))).body;
  assert.deepStrictEqual(list.map((x) => x.name), ['team-a']);
  assert.strictEqual((await call('GET', `/teams/${teamB}`, people.dave)).status, 404);
});

t("inside their team a member sees the people, but only the projects they own (not the owner's)", async () => {
  const a = (await j(await call('GET', `/teams/${teamA}`, people.dave))).body;
  assert.deepStrictEqual(a.members.map((m) => m.username).sort(), ['dave', 'erin']);
  assert.deepStrictEqual(a.projects.map((p) => p.name), ['dave-project']);
  assert.ok(!JSON.stringify(a).includes('OWNER-ONLY'), 'owner project must not leak');
});

t('a non-member gets the same 404 whether the team exists or not (no probing)', async () => {
  assert.strictEqual((await call('GET', `/teams/${teamB}`, people.dave)).status, (await call('GET', '/teams/99999', people.dave)).status);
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
  console.log('all teams_scope tests passed');
  process.exit(0);
})();
