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

// `sentinel up` / `build` / `down` against a fake docker: every argument is recorded so it can be checked.
function fakeDocker() {
  const bin = path.join(TMP, 'fakebin'); fs.mkdirSync(bin, { recursive: true });
  const log = path.join(TMP, 'docker.log'); const has = path.join(TMP, 'has-image');
  fs.rmSync(has, { force: true }); fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/bash
echo "$*" >> "${log}"
case "$1" in
  info) exit 0;;
  image) [ "$2" = "inspect" ] && { [ -f "${has}" ] && exit 0 || exit 1; };;
  build|pull) touch "${has}"; exit 0;;
  run) echo fakecontainerid; exit 0;;
esac
exit 0
`, { mode: 0o755 });
  return { env: { PATH: `${bin}:${process.env.PATH}` }, lines: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean), has };
}

t('CLI up: builds the image from the bundled source the first time, starts it with ONE data volume and no secrets on the command line', async () => {
  const d = fakeDocker();
  const port = new URL(base).port;
  const out = await runCli(['up', '--port', port, '--no-signup', '--name', 'sentinel-t'], d.env);
  assert.strictEqual(out.status, 0, out.stderr + out.stdout);
  const lines = d.lines();
  const build = lines.find((l) => l.startsWith('build '));
  assert(build && /-t sentinel:\d/.test(build), `no build: ${lines.join(' | ')}`);
  assert(!/--build-arg/.test(build), 'from a checkout the dashboard is built inside the image');
  const run = lines.find((l) => l.startsWith('run '));
  assert(/--restart unless-stopped/.test(run) && /-v sentinel-data:\/data/.test(run) && /-v \/var\/run\/docker\.sock:\/var\/run\/docker\.sock/.test(run), run);
  assert(/--add-host=host\.docker\.internal:host-gateway/.test(run), 'the server must be able to reach the apps it starts');
  assert(new RegExp(`-p 0\\.0\\.0\\.0:${port}:3000`).test(run), run);
  assert(!/SENTINEL_API_KEY|WEBHOOK_SECRET|JWT_|PASSWORD/.test(run), 'secrets are generated inside the container, never passed on a command line');
  assert(lines.indexOf(build) < lines.indexOf(run), 'built before started');
  assert(out.stdout.includes('ready!') && out.stdout.includes('/sentinel'), out.stdout);
  assert(out.stdout.includes('sentinel github client-id') && out.stdout.includes('sentinel domain cloudflare'), 'tells what to do next');
});

t('CLI up: an image that already exists is not rebuilt; --rebuild forces it; --image pulls instead of building; --bind and --volume are honoured', async () => {
  const d = fakeDocker(); fs.writeFileSync(d.has, '');
  const port = new URL(base).port;
  assert.strictEqual((await runCli(['up', '--port', port, '--no-signup', '--bind', '127.0.0.1', '--volume', 'my-data'], d.env)).status, 0);
  let lines = d.lines();
  assert(!lines.some((l) => l.startsWith('build ') || l.startsWith('pull ')), 'nothing to build or pull');
  assert((await runCli(['down'], d.env)).stdout.includes('"my-data" volume'), 'down names the volume that was really used');
  const run = lines.find((l) => l.startsWith('run '));
  assert(/-p 127\.0\.0\.1:\d+:3000/.test(run) && /-v my-data:\/data/.test(run), run);
  const d2 = fakeDocker(); fs.writeFileSync(d2.has, '');
  await runCli(['up', '--port', port, '--no-signup', '--rebuild'], d2.env);
  assert(d2.lines().some((l) => l.startsWith('build ')), '--rebuild builds again');
  const d3 = fakeDocker();
  await runCli(['up', '--port', port, '--no-signup', '--image', 'ghcr.io/acme/sentinel:1'], d3.env);
  assert(d3.lines().some((l) => l === 'pull ghcr.io/acme/sentinel:1'), 'an explicit image is pulled');
  assert(!d3.lines().some((l) => l.startsWith('build ')));
});

t('CLI central up/down: the central account service runs from the same image, with its own volume and no secrets on the command line', async () => {
  const d = fakeDocker(); fs.writeFileSync(d.has, '');
  const port = new URL(base).port; // answers /health, so the CLI sees it come up
  const out = await runCli(['central', 'up', '--port', port, '--public-url', 'https://account.example.test', '--no-signup'], d.env);
  assert.strictEqual(out.status, 0, out.stderr + out.stdout);
  const run = d.lines().find((l) => l.startsWith('run '));
  assert(run, `docker run not called: ${d.lines().join(' | ')}`);
  assert(/--name sentinel-central/.test(run) && new RegExp(`-p 0\.0\.0\.0:${port}:4100`).test(run) && /-v sentinel-central-data:\/data/.test(run), run);
  assert(/CP_DATA=\/data\/control-plane/.test(run) && /CP_PUBLIC_URL=https:\/\/account\.example\.test/.test(run) && /CP_OPEN_SIGNUP=0/.test(run), run);
  assert(/ node control-plane\/server\.js$/.test(run), run);
  assert(!/-v \/var\/run\/docker\.sock/.test(run), 'the account service never gets the Docker socket');
  const down = await runCli(['central', 'down'], d.env);
  assert(d.lines().some((l) => l === 'rm -f sentinel-central') && down.stdout.includes('sentinel-central-data'), down.stdout);
  assert.notStrictEqual((await runCli(['central', 'up', '--volume', '../x'], d.env)).status, 0);
});

t('CLI up/down: bad names are refused before docker is touched; down says the data is kept', async () => {
  const d = fakeDocker();
  const bad = await runCli(['up', '--name', 'a b;c'], d.env);
  assert.notStrictEqual(bad.status, 0);
  assert.notStrictEqual((await runCli(['up', '--bind', 'x;y'], d.env)).status, 0);
  assert.notStrictEqual((await runCli(['up', '--volume', '../x'], d.env)).status, 0);
  assert(!d.lines().some((l) => l.startsWith('run ')), 'docker run must not have been called');
  const down = await runCli(['down'], d.env);
  assert.strictEqual(down.status, 0, down.stderr);
  assert(down.stdout.includes('data is kept') && down.stdout.includes('sentinel-data'), down.stdout);
  assert((await runCli(['--version'])).stdout.trim().match(/^\d+\.\d+\.\d+$/));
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
