// Run: node test/unit/team_model.test.js
// The team model over real HTTP: solo -> team, who may deploy production, approval requests, member branch rules,
// scoped environment variables, fork sources and fork previews. The real app on a random port, a temp database,
// and a stub pipeline.sh that records how each deploy would have been launched (no Docker needed).
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-team-'));
const REPOS = path.join(TMP, 'repos'); fs.mkdirSync(REPOS);
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
const SCRIPTS = path.join(TMP, 'scripts'); fs.mkdirSync(SCRIPTS);
const LOG = path.join(TMP, 'runs.log');
fs.writeFileSync(path.join(SCRIPTS, 'pipeline.sh'), `#!/bin/bash
echo "RUN|$1|$3|$4|$5|$8|$9|SRC=$SOURCE_SUBDIR|GIT=$GIT_BRANCH|PB=$PRODUCTION_BRANCH" >> "$STUB_LOG"
exit 0
`, { mode: 0o755 });

const SECRET = 'team-test-secret';
Object.assign(process.env, {
  REPOS_BASE_PATH: REPOS, DATA_PATH: DATA, SCRIPTS_PATH: SCRIPTS, STUB_LOG: LOG,
  GITHUB_WEBHOOK_SECRET: SECRET, SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa', API_RATE_LIMIT_MAX: '100000',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
});

const { getDb } = require('../../src/db');
const appConfigService = require('../../src/services/appConfigService');
const authService = require('../../src/services/authService');
const app = require('../../src/app');

let base; let server;
const people = {};
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

function call(method, url, { as = null, body, headers = {} } = {}) {
  const h = { ...headers };
  if (as) h.Authorization = `Bearer ${as.token}`;
  if (body !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
  return fetch(base + url, { method, headers: h, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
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

function push({ repo = 'web', full = 'acme/web', ref = 'refs/heads/main', deleted = false, pusher = 'tester' } = {}) {
  const body = JSON.stringify({
    ref, deleted, after: crypto.randomBytes(20).toString('hex'), pusher: { name: pusher },
    repository: { name: repo, full_name: full, clone_url: `https://github.com/${full}.git` },
  });
  const sig = `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
  return call('POST', '/webhook', { body, headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig } });
}

const logLines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : []);
// What the stub pipeline recorded, oldest first. Waits briefly: the script is started in the background.
async function runs(expected) {
  for (let i = 0; i < 60; i++) {
    if (logLines().length >= expected) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return logLines().map((l) => {
    const [, appName, url, commit, port, envFile, branch, src, git, pb] = l.split('|');
    return { app: appName, url, commit, port: Number(port), envFile, branch, src: src.slice(4), git: git.slice(4), pb: pb.slice(3) };
  });
}
async function noNewRun(expected) {
  await new Promise((r) => setTimeout(r, 400));
  assert.strictEqual(logLines().length, expected, `a deploy started although it should not have (runs: ${logLines().length}, expected ${expected})`);
}
const envLines = (file) => (file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : []);

// ------------------------------------------------------------------------------------------------------------------

t('migration: the team-model columns and table exist, and a fresh install is solo', () => {
  const db = getDb();
  const col = (table, name) => db.prepare(`SELECT COUNT(*) c FROM pragma_table_info('${table}') WHERE name = ?`).get(name).c === 1;
  assert(col('organizations', 'mode') && col('app_configs', 'require_approval') && col('app_configs', 'production_branch'));
  assert(col('app_env_vars', 'scope') && col('app_access', 'branches'));
  assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE name = 'app_sources'").get().c, 1);
  assert.strictEqual(db.prepare('SELECT mode FROM organizations').get().mode, 'solo');
});

t('set up: an owner, two developers, a viewer, a stranger and the app "web"', () => {
  addUser('olivia', 'owner'); addUser('dave', 'developer'); addUser('eve', 'developer'); addUser('vic', 'viewer'); addUser('sam', 'developer');
  appConfigService.createAppConfig('web', 'https://github.com/acme/web.git', people.dave.id);
  appConfigService.updateAppConfig('web', { host_port: 4100, container_port: 3000, health_path: '/health' });
  const grant = getDb().prepare('INSERT INTO app_access (repo_name, user_id) VALUES (?, ?)');
  grant.run('web', people.eve.id); grant.run('web', people.vic.id);
});

t('solo: an owner deploys production straight away, and /orgs/me says solo', async () => {
  const me = await j(await call('GET', '/orgs/me', { as: people.olivia }));
  assert.strictEqual(me.body.mode, 'solo');
  const r = await j(await call('POST', '/apps/web/deploy', { as: people.olivia, body: { branch: 'main' } }));
  assert.strictEqual(r.status, 201);
  const [run] = await runs(1);
  assert.strictEqual(run.branch, 'main');
  assert.strictEqual(run.port, 4100, 'production keeps its own port');
});

t('inviting a member turns the organization into a team and protects every app', async () => {
  const inv = await status('POST', '/invites', { as: people.olivia, body: { role: 'developer' } });
  assert.strictEqual(inv, 201);
  assert.strictEqual((await j(await call('GET', '/orgs/me', { as: people.olivia }))).body.mode, 'team');
  assert.strictEqual((await j(await call('GET', '/apps/web/protection', { as: people.dave }))).body.require_approval, true);
});

t('owners can switch the mode back and forth; nobody else can', async () => {
  assert.strictEqual(await status('PATCH', '/orgs/me', { as: people.dave, body: { mode: 'solo' } }), 403);
  assert.strictEqual(await status('PATCH', '/orgs/me', { as: people.olivia, body: { mode: 'banana' } }), 400);
  assert.strictEqual((await j(await call('PATCH', '/orgs/me', { as: people.olivia, body: { mode: 'solo' } }))).body.mode, 'solo');
  assert.strictEqual((await j(await call('PATCH', '/orgs/me', { as: people.olivia, body: { mode: 'team' } }))).body.mode, 'team');
  assert.strictEqual((await j(await call('PATCH', '/orgs/me', { as: people.olivia, body: { name: 'Acme' } }))).body.name, 'Acme');
});

t('env scopes: a developer can only set preview variables; owners set production and shared ones', async () => {
  assert.strictEqual(await status('POST', '/apps/web/env', { as: people.olivia, body: { key: 'PROD_SECRET', value: 'p-123' } }), 200, 'owner default in a team is production');
  assert.strictEqual(await status('POST', '/apps/web/env', { as: people.olivia, body: { key: 'SHARED', value: 's-1', scope: 'all' } }), 200);
  assert.strictEqual(await status('POST', '/apps/web/env', { as: people.dave, body: { key: 'STAGING_KEY', value: 'k-1' } }), 200, 'developer default is preview');
  assert.strictEqual(await status('POST', '/apps/web/env', { as: people.dave, body: { key: 'PROD_SECRET', value: 'hacked', scope: 'production' } }), 403);
  assert.strictEqual(await status('POST', '/apps/web/env', { as: people.dave, body: { key: 'X', value: '1', scope: 'all' } }), 403);
  assert.strictEqual(await status('POST', '/apps/web/env', { as: people.dave, body: { key: 'X', value: '1', scope: 'nope' } }), 400);
  await call('POST', '/apps/web/env', { as: people.olivia, body: { key: 'MULTI', value: 'a\nINJECTED=evil', scope: 'all' } });
  const list = (await j(await call('GET', '/apps/web/env', { as: people.olivia }))).body;
  assert.deepStrictEqual(list.find((v) => v.key === 'PROD_SECRET').scope, 'production');
  assert(list.every((v) => v.value === '••••••••'), 'values are never returned');
});

t('env files: production secrets never reach previews or forks; files are private; a newline cannot inject a variable', async () => {
  const { writeEnvFiles } = require('../../src/routes/env');
  const f = writeEnvFiles('web');
  const prod = envLines(f.production); const prev = envLines(f.preview); const fork = envLines(f.fork);
  assert(prod.includes('PROD_SECRET=p-123') && prod.includes('SHARED=s-1'));
  assert(!prod.some((l) => l.startsWith('STAGING_KEY')), 'production must not get preview variables');
  assert(prev.includes('STAGING_KEY=k-1') && prev.includes('SHARED=s-1'));
  assert(!prev.some((l) => l.startsWith('PROD_SECRET')), 'a preview must NEVER get a production secret');
  assert.deepStrictEqual(fork, ['STAGING_KEY=k-1'], 'a fork gets only variables scoped "preview"');
  for (const file of [f.production, f.preview, f.fork]) assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600, file);
  assert(!prod.some((l) => l.startsWith('INJECTED=')) && prod.some((l) => l.startsWith('MULTI=a ')), 'newline in a value was not neutralised');
});

t('team: a developer asking for production only creates a request (nothing is built)', async () => {
  const r = await j(await call('POST', '/apps/web/deploy', { as: people.dave, body: { branch: 'main' } }));
  assert.strictEqual(r.status, 202);
  assert.strictEqual(r.body.state, 'AWAITING_APPROVAL');
  await noNewRun(1);
  const list = (await j(await call('GET', '/apps/web/requests', { as: people.vic }))).body;
  assert.strictEqual(list[0].state, 'AWAITING_APPROVAL');
  assert.strictEqual(list[0].requested_by, 'dave');
  people.req1 = r.body.deployment_id;
});

t('only an owner can approve or reject; a developer, a viewer and a stranger cannot', async () => {
  const url = `/apps/web/deployments/${people.req1}/approve`;
  assert.strictEqual(await status('POST', url, { as: people.dave }), 403, 'a developer cannot approve their own request');
  assert.strictEqual(await status('POST', url, { as: people.eve }), 403);
  assert.strictEqual(await status('POST', url, { as: people.vic }), 403);
  assert.strictEqual(await status('POST', url, { as: people.sam }), 404, 'a stranger does not even see the app');
  assert.strictEqual(await status('POST', url), 401);
  await noNewRun(1);
});

t('approving starts the normal production pipeline with production variables', async () => {
  const r = await j(await call('POST', `/apps/web/deployments/${people.req1}/approve`, { as: people.olivia }));
  assert.strictEqual(r.status, 200);
  const all = await runs(2);
  const run = all[1];
  assert.strictEqual(run.branch, 'main');
  assert.strictEqual(run.port, 4100);
  assert.strictEqual(path.basename(run.envFile), '.env.deployment', 'production env file');
  assert.strictEqual(run.src, 'source');
  const list = (await j(await call('GET', '/apps/web/requests', { as: people.dave }))).body;
  assert.deepStrictEqual([list[0].decision, list[0].decided_by], ['approved', 'olivia']);
  assert.strictEqual(await status('POST', `/apps/web/deployments/${people.req1}/approve`, { as: people.olivia }), 409, 'cannot decide twice');
});

t('rejecting records who and why, and the request cannot be approved afterwards', async () => {
  const r = await j(await call('POST', '/apps/web/deploy', { as: people.dave, body: { branch: 'main' } }));
  const id = r.body.deployment_id;
  const rej = await j(await call('POST', `/apps/web/deployments/${id}/reject`, { as: people.olivia, body: { reason: 'not before the demo' } }));
  assert.deepStrictEqual([rej.status, rej.body.state], [200, 'REJECTED']);
  const list = (await j(await call('GET', '/apps/web/requests', { as: people.dave }))).body;
  const mine = list.find((x) => x.deployment_id === id);
  assert.deepStrictEqual([mine.state, mine.decided_by, mine.reason], ['REJECTED', 'olivia', 'not before the demo']);
  assert.strictEqual(await status('POST', `/apps/web/deployments/${id}/approve`, { as: people.olivia }), 409);
  await noNewRun(2);
});

t('team: an owner still deploys production directly', async () => {
  assert.strictEqual(await status('POST', '/apps/web/deploy', { as: people.olivia, body: { branch: 'main' } }), 201);
  const all = await runs(3);
  assert.strictEqual(path.basename(all[2].envFile), '.env.deployment');
});

t('team: a developer deploys a preview from their own branch, on its own port, with preview variables only', async () => {
  const r = await j(await call('POST', '/apps/web/deploy', { as: people.dave, body: { branch: 'dave/login' } }));
  assert.strictEqual(r.status, 201);
  const all = await runs(4);
  const run = all[3];
  assert.strictEqual(run.branch, 'dave/login');
  assert.notStrictEqual(run.port, 4100, 'a preview must not use the production port');
  assert(run.port >= 4000);
  assert.strictEqual(path.basename(run.envFile), '.env.preview');
  assert.strictEqual(run.src, 'source');
});

t('member branch rules: eve may only deploy her own branches; rules are saved, listed and kept', async () => {
  assert.strictEqual(await status('PUT', '/apps/web/access', { as: people.dave, body: { user_ids: [people.eve.id] } }), 403, 'only owners set access');
  const bad = await status('PUT', '/apps/web/access', { as: people.olivia, body: { user_ids: [people.eve.id], branches: { [people.eve.id]: ['../etc'] } } });
  assert.strictEqual(bad, 400);
  const notListed = await status('PUT', '/apps/web/access', { as: people.olivia, body: { user_ids: [people.eve.id], branches: { [people.vic.id]: ['x'] } } });
  assert.strictEqual(notListed, 400, 'rules for someone who is not granted');
  const ok = await j(await call('PUT', '/apps/web/access', { as: people.olivia, body: { user_ids: [people.eve.id, people.vic.id], branches: { [people.eve.id]: ['eve/*', 'hotfix'] } } }));
  assert.strictEqual(ok.status, 200);
  const acc = (await j(await call('GET', '/apps/web/access', { as: people.olivia }))).body.granted;
  assert.deepStrictEqual(acc.find((u) => u.username === 'eve').branches, ['eve/*', 'hotfix']);
  assert.strictEqual(acc.find((u) => u.username === 'vic').branches, null);

  assert.strictEqual(await status('POST', '/apps/web/deploy', { as: people.eve, body: { branch: 'eve/search' } }), 201);
  assert.strictEqual(await status('POST', '/apps/web/deploy', { as: people.eve, body: { branch: 'hotfix' } }), 201);
  assert.strictEqual(await status('POST', '/apps/web/deploy', { as: people.eve, body: { branch: 'hotfix/db' } }), 201, 'sub-path of a plain rule');
  const refused = await j(await call('POST', '/apps/web/deploy', { as: people.eve, body: { branch: 'dave/login' } }));
  assert.strictEqual(refused.status, 403);
  assert(/eve\/\*/.test(refused.body.message), 'the message tells her which branches she may deploy');
  assert.strictEqual((await j(await call('POST', '/apps/web/deploy', { as: people.eve, body: { branch: 'main' } }))).status, 202, 'production is a request, not a refusal');
  // a rule survives the next save that does not mention it
  await call('PUT', '/apps/web/access', { as: people.olivia, body: { user_ids: [people.eve.id, people.vic.id] } });
  assert.deepStrictEqual((await j(await call('GET', '/apps/web/access', { as: people.olivia }))).body.granted.find((u) => u.username === 'eve').branches, ['eve/*', 'hotfix']);
});

t('rollback and canary controls are production actions: developers are refused', async () => {
  assert.strictEqual(await status('POST', '/apps/web/rollback', { as: people.dave }), 403);
  assert.strictEqual(await status('POST', '/apps/web/deployments/deploy-web-1/rollback', { as: people.eve }), 403);
  assert.strictEqual(await status('POST', '/apps/web/deployments/deploy-web-1/rollback-token', { as: people.dave }), 403);
  assert.strictEqual(await status('POST', '/apps/web/canary/promote', { as: people.dave }), 403);
  assert.strictEqual(await status('POST', '/apps/web/bluegreen/switch', { as: people.dave }), 403);
});

t('webhook: a push to the production branch waits for approval in a team; other branches are previews', async () => {
  const before = logLines().length;
  const prod = await j(await push({ ref: 'refs/heads/main' }));
  assert.strictEqual(prod.status, 202);
  assert.strictEqual(prod.body.state, 'AWAITING_APPROVAL');
  await noNewRun(before);
  const pv = await j(await push({ ref: 'refs/heads/feature/pay' }));
  assert.deepStrictEqual([pv.status, pv.body.is_preview, pv.body.fork], [200, true, false]);
  const all = await runs(before + 1);
  const run = all[all.length - 1];
  assert.deepStrictEqual([run.branch, path.basename(run.envFile), run.src], ['feature/pay', '.env.preview', 'source']);
  assert.notStrictEqual(run.port, 4100);
});

t('protection: only owners can relax approval or rename the production branch', async () => {
  assert.strictEqual(await status('PUT', '/apps/web/protection', { as: people.dave, body: { require_approval: false } }), 403);
  assert.strictEqual(await status('PUT', '/apps/web/protection', { as: people.olivia, body: { require_approval: 'no' } }), 400);
  assert.strictEqual(await status('PUT', '/apps/web/protection', { as: people.olivia, body: { production_branch: '../x' } }), 400);
  const n = logLines().length;
  assert.strictEqual(await status('PUT', '/apps/web/protection', { as: people.olivia, body: { require_approval: false } }), 200);
  const direct = await j(await push({ ref: 'refs/heads/main' }));
  assert.strictEqual(direct.status, 200, 'with approval off a push to production deploys at once');
  assert.strictEqual(direct.body.is_preview, false);
  await runs(n + 1);
  // a custom production branch: "release" is production, "main" becomes a preview
  assert.strictEqual(await status('PUT', '/apps/web/protection', { as: people.olivia, body: { production_branch: 'release', require_approval: true } }), 200);
  const rel = await j(await push({ ref: 'refs/heads/release' }));
  assert.strictEqual(rel.status, 202, 'release is the production branch now');
  const main = await j(await push({ ref: 'refs/heads/main' }));
  assert.deepStrictEqual([main.status, main.body.is_preview], [200, true], 'main is just a preview now');
  const all = await runs(n + 2);
  assert.strictEqual(all[all.length - 1].pb, 'release', 'the pipeline is told which branch is production');
  await call('PUT', '/apps/web/protection', { as: people.olivia, body: { production_branch: '', require_approval: true } });
});

t('forks: a member connects their own fork; the same repository cannot belong to two apps', async () => {
  assert.strictEqual(await status('POST', '/apps/web/sources', { as: people.vic, body: { full_name: 'vic/web' } }), 403);
  assert.strictEqual(await status('POST', '/apps/web/sources', { as: people.eve, body: { full_name: 'not a repo' } }), 400);
  // your fork, your branch: a developer may only connect a repository owned by their OWN connected GitHub account
  assert.strictEqual(await status('POST', '/apps/web/sources', { as: people.eve, body: { full_name: 'eve/web' } }), 403, 'no GitHub connected: not provably her fork');
  getDb().prepare("UPDATE users SET github_username = 'eve', github_id = 7 WHERE id = ?").run(people.eve.id);
  assert.strictEqual(await status('POST', '/apps/web/sources', { as: people.eve, body: { full_name: 'someone-else/web' } }), 403, "somebody else's repository");
  const r = await j(await call('POST', '/apps/web/sources', { as: people.eve, body: { full_name: 'eve/web' } }));
  assert.deepStrictEqual([r.status, r.body.kind, r.body.user_id], [201, 'fork', people.eve.id]);
  appConfigService.createAppConfig('other', 'https://github.com/acme/other.git', people.dave.id);
  const dup = await status('POST', '/apps/other/sources', { as: people.olivia, body: { full_name: 'eve/web' } });
  assert.strictEqual(dup, 409);
  const list = (await j(await call('GET', '/apps/web/sources', { as: people.vic }))).body;
  assert(list.some((s) => s.full_name === 'eve/web' && s.kind === 'fork' && s.added_by === 'eve'));
  assert(list.some((s) => s.full_name === 'acme/web' && s.kind === 'upstream'), 'the upstream repo was registered by the first push');
});

t('fork previews: a fork push (even to main) is a preview with the fork variables, in its own folder, never production', async () => {
  const n = logLines().length;
  const r = await j(await push({ full: 'eve/web', ref: 'refs/heads/main' }));
  assert.deepStrictEqual([r.status, r.body.is_preview, r.body.fork], [200, true, true]);
  const all = await runs(n + 1);
  const run = all[all.length - 1];
  assert.strictEqual(run.url, 'https://github.com/eve/web.git', 'it builds the FORK, not the upstream');
  assert.strictEqual(run.branch, 'eve-main', 'preview named after the fork owner');
  assert.strictEqual(run.git, 'main', 'but the real branch is checked out');
  assert.strictEqual(run.src, 'source-fork-eve', 'its own source folder');
  assert.strictEqual(path.basename(run.envFile), '.env.fork', 'fork variables only');
  assert.notStrictEqual(run.port, 4100);
  assert(!envLines(run.envFile).some((l) => /PROD_SECRET|SHARED/.test(l)), 'no production or shared variables in a fork build');
  assert.strictEqual(getDb().prepare("SELECT COUNT(*) c FROM app_configs WHERE repo_name = 'web'").get().c, 1, 'no second app was created');
  const deps = (await j(await call('GET', '/apps/web/deployments', { as: people.olivia }))).body;
  assert(deps.some((d) => d.branch === 'eve-main'));
});

t('a stranger\'s repository with the same name cannot reach the app', async () => {
  const n = logLines().length;
  const r = await j(await push({ full: 'mallory/web', ref: 'refs/heads/main' }));
  assert.strictEqual(r.status, 202);
  assert(/not connected/.test(r.body.message));
  await noNewRun(n);
  assert.strictEqual(getDb().prepare("SELECT COUNT(*) c FROM app_sources WHERE full_name = 'mallory/web'").get().c, 0);
});

t('a fork that is disconnected stops being accepted; people can only disconnect their own', async () => {
  const id = (await j(await call('GET', '/apps/web/sources', { as: people.olivia }))).body.find((s) => s.full_name === 'eve/web').id;
  assert.strictEqual(await status('DELETE', `/apps/web/sources/${id}`, { as: people.dave }), 403, 'dave cannot remove eve\'s fork');
  assert.strictEqual(await status('DELETE', `/apps/web/sources/${id}`, { as: people.eve }), 200);
  const n = logLines().length;
  assert.strictEqual((await j(await push({ full: 'eve/web', ref: 'refs/heads/main' }))).status, 202);
  await noNewRun(n);
});

t('a brand-new app from its first push in a team starts protected, and its repo becomes the upstream source', async () => {
  const r = await j(await push({ repo: 'fresh', full: 'acme/fresh', ref: 'refs/heads/main' }));
  assert.strictEqual(r.status, 202, 'first production push in a team waits for approval');
  assert.strictEqual((await j(await call('GET', '/apps/fresh/protection', { as: people.olivia }))).body.require_approval, true);
  assert.strictEqual((await j(await call('GET', '/apps/fresh/sources', { as: people.olivia }))).body[0].full_name, 'acme/fresh');
});

t('old payloads without a full name still reach their own app (nothing breaks for existing webhooks)', async () => {
  const body = JSON.stringify({ ref: 'refs/heads/feature/old', after: crypto.randomBytes(20).toString('hex'), pusher: { name: 't' }, repository: { name: 'web', clone_url: 'https://github.com/acme/web.git' } });
  const sig = `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
  const r = await j(await call('POST', '/webhook', { body, headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig } }));
  assert.deepStrictEqual([r.status, r.body.is_preview], [200, true]);
});

t('branch deletion of a preview is handled and never touches the production branch', async () => {
  assert.strictEqual((await j(await push({ ref: 'refs/heads/feature/pay', deleted: true }))).status, 200);
  assert.strictEqual((await j(await push({ ref: 'refs/heads/main', deleted: true }))).status, 200);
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
  console.log('all team_model tests passed');
  process.exit(0);
})();
