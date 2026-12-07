// Run: node test/unit/cli.test.js
// Tests cli/bin/sentinel.js helpers and end-to-end CLI commands against a real Express app.
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-cli-'));
const REPOS = path.join(TMP, 'repos'); fs.mkdirSync(REPOS);
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
const SCRIPTS = path.join(TMP, 'scripts'); fs.mkdirSync(SCRIPTS);
const CFG_DIR = path.join(TMP, 'cfg');
fs.writeFileSync(path.join(SCRIPTS, 'pipeline.sh'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });

Object.assign(process.env, {
  REPOS_BASE_PATH: REPOS,
  DATA_PATH: DATA,
  SCRIPTS_PATH: SCRIPTS,
  GITHUB_WEBHOOK_SECRET: 'x',
  SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa',
  API_RATE_LIMIT_MAX: '100000',
});

const { parseArgs, parseRepoTarget } = require('../../cli/bin/sentinel');
const appConfigService = require('../../src/services/appConfigService');
const flightRecorder = require('../../src/services/flightRecorder');
const db = require('../../src/db');
const app = require('../../src/app');

const CLI = path.resolve(__dirname, '../../cli/bin/sentinel.js');
let base; let server; let failed = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

function runCli(args, extraEnv = {}) {
  return new Promise((resolve) => {
    cp.execFile(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      env: { ...process.env, SENTINEL_CONFIG_DIR: CFG_DIR, SENTINEL_API_KEY: '', ...extraEnv },
      timeout: 10000,
    }, (err, stdout, stderr) => {
      resolve({ status: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

t('parseArgs handles positional args, --flag val, --flag=val, -f, and booleans', () => {
  const { pos, flags } = parseArgs(['deploy', 'https://github.com/a/b', '--branch', 'v2', '--port=4000', '--public', '-f']);
  assert.deepStrictEqual(pos, ['deploy', 'https://github.com/a/b']);
  assert.deepStrictEqual(flags, { branch: 'v2', port: '4000', public: true, follow: true });
});

t('parseArgs keeps a value that starts with a single dash (base64url invite tokens do) and still ends at the next flag', () => {
  const a = parseArgs(['signup', '--invite', '-Ab_c-9xYz', '--username', 'x']);
  assert.strictEqual(a.flags.invite, '-Ab_c-9xYz');
  assert.strictEqual(a.flags.username, 'x');
  assert.deepStrictEqual(a.pos, ['signup']);
  const b = parseArgs(['deploy', 'app', '--public', '--branch', 'dev', '-f']);
  assert.deepStrictEqual([b.flags.public, b.flags.branch, b.flags.follow], [true, 'dev', true]);
  assert.strictEqual(parseArgs(['x', '--no-wait', '-h']).flags.help, true);
});

t('parseRepoTarget derives repo name from GitHub URLs and leaves plain names intact', () => {
  assert.deepStrictEqual(
    parseRepoTarget('https://github.com/Mirudull-D/jubilant-memory'),
    { isUrl: true, repoUrl: 'https://github.com/Mirudull-D/jubilant-memory.git', repoName: 'jubilant-memory' },
  );
  assert.deepStrictEqual(
    parseRepoTarget('Bruh'),
    { isUrl: false, repoUrl: null, repoName: 'Bruh' },
  );
});

t('CLI --help prints usage and exits 0', async () => {
  const r = await runCli(['--help']);
  assert.strictEqual(r.status, 0);
  assert.ok(r.stdout.includes('sentinel up') && r.stdout.includes('sentinel deploy'));
});

t('CLI signup, status, apps, env set/list/del, autopsies, and deploy --no-wait work end-to-end', async () => {
  const su = await runCli(['signup', base, '--username', 'founder', '--email', 'f@example.test', '--password', 'password123']);
  assert.strictEqual(su.status, 0, su.stderr);
  assert.ok(su.stdout.includes('Signed up as founder'));

  const st = await runCli(['status']);
  assert.strictEqual(st.status, 0, st.stderr);
  assert.ok(st.stdout.includes('healthy (200)') && st.stdout.includes('founder'));

  appConfigService.createAppConfig('demo', 'https://github.com/x/demo', 1);
  flightRecorder.saveAutopsy({ repo_name: 'demo', reason: 'oom', exit_code: 137, oom_killed: true, rollback_status: 'success' });

  const apps = await runCli(['apps']);
  assert.strictEqual(apps.status, 0, apps.stderr);
  assert.ok(apps.stdout.includes('demo'));

  assert.strictEqual((await runCli(['env', 'demo', 'set', 'DB_URL=postgres://x'])).status, 0);
  const envList = await runCli(['env', 'demo', 'list']);
  assert.strictEqual(envList.status, 0);
  assert.ok(envList.stdout.includes('DB_URL='));
  assert.strictEqual((await runCli(['env', 'demo', 'del', 'DB_URL'])).status, 0);

  const auts = await runCli(['autopsies', 'demo']);
  assert.strictEqual(auts.status, 0, auts.stderr);
  assert.ok(auts.stdout.includes('oom') && auts.stdout.includes('exit=137'));

  const dep = await runCli(['deploy', 'demo', '--branch', 'main', '--no-wait']);
  assert.strictEqual(dep.status, 0, dep.stderr);
  assert.ok(dep.stdout.includes('Deployment: deploy-demo-'));
});

t('CLI keeps a refresh token and renews an expired access token by itself', async () => {
  const cfgFile = path.join(CFG_DIR, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert.ok(cfg.refreshToken, 'signup/login must store the refresh token');
  assert.strictEqual(fs.statSync(cfgFile).mode & 0o777, 0o600, 'config file must stay private');

  // As if the 15-minute access token had expired:
  fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, token: 'expired.invalid.token' }));
  const apps = await runCli(['apps']);
  assert.strictEqual(apps.status, 0, apps.stderr);
  const renewed = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert.notStrictEqual(renewed.token, 'expired.invalid.token', 'access token was not renewed');
  assert.ok(renewed.refreshToken && renewed.refreshToken !== cfg.refreshToken, 'refresh token must rotate');

  // Refresh token gone: a clear failure, not a hang or a crash.
  fs.writeFileSync(cfgFile, JSON.stringify({ ...renewed, token: 'expired.invalid.token', refreshToken: null }));
  const lost = await runCli(['apps']);
  assert.notStrictEqual(lost.status, 0);
  fs.writeFileSync(cfgFile, JSON.stringify(renewed)); // leave a good session for later tests
});

t('CLI signup --invite sends the invite the API expects', async () => {
  const owner = JSON.parse(fs.readFileSync(path.join(CFG_DIR, 'config.json'), 'utf8'));
  const inv = await fetch(`${base}/invites`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'viewer' }),
  });
  assert.strictEqual(inv.status, 201, 'invite creation');
  const { token } = await inv.json();
  const dir2 = path.join(TMP, 'cfg2');
  const su = await runCli(['signup', base, '--username', 'invitee', '--email', 'i@example.test', '--password', 'password123', '--invite', token], { SENTINEL_CONFIG_DIR: dir2 });
  assert.strictEqual(su.status, 0, su.stderr);
  assert.ok(su.stdout.includes('viewer'), su.stdout);
  const none = await runCli(['signup', base, '--username', 'noinvite', '--email', 'n@example.test', '--password', 'password123'], { SENTINEL_CONFIG_DIR: path.join(TMP, 'cfg3') });
  assert.notStrictEqual(none.status, 0, 'signup without an invite must still be refused');
});

t('CLI github: status says what is missing, an owner saves the Client ID, and a bad one is refused', async () => {
  const s1 = await runCli(['github']);
  assert.strictEqual(s1.status, 0, s1.stderr);
  assert(s1.stdout.includes('sign-in set up: no') && s1.stdout.includes('sentinel github client-id'), s1.stdout);
  assert(s1.stdout.includes('GitHub can reach us:   no'), s1.stdout);
  assert.notStrictEqual((await runCli(['github', 'client-id', 'x'])).status, 0, 'does not look like a Client ID');
  assert.strictEqual((await runCli(['github', 'client-id', 'Iv1.testclientid01'])).status, 0);
  const s2 = await runCli(['github']);
  assert(s2.stdout.includes('sign-in set up: yes (device code)') && s2.stdout.includes('You are connected:     no'), s2.stdout);
  const login = await runCli(['github', 'login']);
  assert.notStrictEqual(login.status, 0, 'no GitHub reachable in this test: must fail cleanly, not hang');
  assert.notStrictEqual((await runCli(['github', 'frobnicate'])).status, 0);
});

t('CLI deploy of a new repository imports it and starts exactly ONE deployment (it used to start two)', async () => {
  const deploymentService = require('../../src/services/deploymentService');
  const out = await runCli(['deploy', 'https://github.com/acme/imported', '--no-wait']);
  assert.strictEqual(out.status, 0, out.stderr);
  assert(out.stdout.includes('Importing imported'), out.stdout);
  assert(/Note: GitHub cannot reach this server yet/.test(out.stdout), 'it says pushes will not auto-deploy yet');
  assert.strictEqual(deploymentService.listByApp('imported').length, 1, 'one import = one deployment');
});

t('CLI domain: set the base domain, see the status, add a custom domain and get the DNS proof to publish', async () => {
  const none = await runCli(['domain']);
  assert.strictEqual(none.status, 0, none.stderr);
  assert(none.stdout.includes('(not set)') && none.stdout.includes('Routing: none'), none.stdout);
  const set = await runCli(['domain', 'set', 'apps.example.test']);
  assert.strictEqual(set.status, 0, set.stderr);
  assert(set.stdout.includes('Base domain: apps.example.test') && set.stdout.includes('https://my-app.apps.example.test'), set.stdout);
  const add = await runCli(['domain', 'add', 'demo', 'docs.example.org']);
  assert.strictEqual(add.status, 0, add.stderr);
  assert(/TXT\s+_sentinel\.docs\.example\.org\s+sentinel-verify=[a-f0-9]{32}/.test(add.stdout), add.stdout);
  const verify = await runCli(['domain', 'verify', 'demo', 'docs.example.org']);
  assert.notStrictEqual(verify.status, 0, 'not published yet: must not verify');
  assert(verify.stderr.includes('_sentinel.docs.example.org'), verify.stderr);
  assert.notStrictEqual((await runCli(['domain', 'add', 'demo', 'not a domain'])).status, 0);
  assert.notStrictEqual((await runCli(['domain', 'cloudflare'])).status, 0, 'needs a domain');
  assert.notStrictEqual((await runCli(['domain', 'frobnicate'])).status, 0);
});

(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n     ${e.message}`); }
  }
  server.close();
  db.close();
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  if (failed) { console.error(`${failed} test(s) failed`); process.exit(1); }
  console.log('all cli tests passed');
  process.exit(0);
})();
