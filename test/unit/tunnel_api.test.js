// Run: node test/unit/tunnel_api.test.js
// Public URL through a Cloudflare quick tunnel (Round 2 step 5), over real HTTP with a FAKE cloudflared
// (a small script that prints a trycloudflare.com address like the real one). No network, no Cloudflare.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-tunnel-'));
const REPOS = path.join(TMP, 'repos'); fs.mkdirSync(REPOS);
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
const BIN = path.join(TMP, 'bin'); fs.mkdirSync(BIN);

// Fake cloudflared: --version, or print an address to stderr and stay up. FAKE_MODE=noaddress exits without one.
const FAKE = path.join(BIN, 'cloudflared');
fs.writeFileSync(FAKE, `#!/bin/bash
if [ "$1" = "--version" ]; then echo "cloudflared version 2025.1.0 (built 2025-01-01)"; exit 0; fi
echo "$@" >> "${TMP}/calls.log"
if [ "$(cat ${TMP}/mode 2>/dev/null)" = "noaddress" ]; then echo "ERR failed to connect" >&2; exit 1; fi
sleep 0.2
if [ "$3" = "run" ]; then
  echo "env_token=\${TUNNEL_TOKEN:-}" >> "${TMP}/named.log"
  echo "INF Registered tunnel connection connIndex=0" >&2
  exec sleep 300
fi
echo "ERR transient post to https://api.trycloudflare.com/tunnel" >&2
echo "INF |  https://fake-$RANDOM-tunnel.trycloudflare.com  |" >&2
exec sleep 300
`, { mode: 0o755 });

Object.assign(process.env, {
  REPOS_BASE_PATH: REPOS, DATA_PATH: DATA, SCRIPTS_PATH: path.resolve(__dirname, '../../scripts'),
  GITHUB_WEBHOOK_SECRET: 'x', SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa', API_RATE_LIMIT_MAX: '100000',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
  CLOUDFLARED_BIN: FAKE, TUNNEL_START_TIMEOUT_MS: '5000', TUNNEL_REACH_TIMEOUT_MS: '0', // the fake address cannot resolve
});

const { getDb } = require('../../src/db');
const appConfigService = require('../../src/services/appConfigService');
const authService = require('../../src/services/authService');
const tunnelService = require('../../src/services/tunnelService');
const app = require('../../src/app');

let base; let server;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const people = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function call(method, url, { as = null, body } = {}) {
  const h = {};
  if (as) h.Authorization = `Bearer ${as.token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  return fetch(base + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const j = async (r) => ({ status: r.status, body: await r.json().catch(() => null) });
function addUser(username, role) {
  const info = getDb().prepare("INSERT INTO users (username, email, password_hash, api_key, role) VALUES (?, ?, 'x', ?, ?)")
    .run(username, `${username}@example.test`, authService.generateApiKey(), role);
  const user = { id: Number(info.lastInsertRowid), username, role };
  user.token = authService.generateAccessToken(user);
  people[username] = user;
  return user;
}
function addApp(name, extra) {
  appConfigService.createAppConfig(name, `https://github.com/x/${name}`, people.olivia.id);
  if (extra) getDb().prepare(`UPDATE app_configs SET ${Object.keys(extra).map((k) => `${k} = ?`).join(', ')} WHERE repo_name = ?`).run(...Object.values(extra), name);
  fs.mkdirSync(path.join(REPOS, name, 'deployments'), { recursive: true });
}

t('status: off by default, cloudflared found, honest note included', async () => {
  const r = await j(await call('GET', '/apps/shop/tunnel', { as: people.olivia }));
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.available, true);
  assert.strictEqual(r.body.version, '2025.1.0');
  assert.strictEqual(r.body.enabled, false);
  assert.match(r.body.note, /address changes/);
});

t('switching on gives a public trycloudflare.com URL pointing at the app port', async () => {
  const r = await j(await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: { enabled: true, hours: 2 } }));
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.url, /^https:\/\/fake-\d+-tunnel\.trycloudflare\.com$/);
  assert.strictEqual(r.body.status, 'running');
  assert.strictEqual(r.body.via, 'port');
  assert.ok(fs.readFileSync(path.join(TMP, 'calls.log'), 'utf8').includes('--url http://127.0.0.1:18080'));
  const hrs = (new Date(r.body.expires_at) - new Date(r.body.started_at)) / 3600000;
  assert.strictEqual(Math.round(hrs), 2);
  assert.strictEqual(tunnelService.publicUrl('shop'), r.body.url);
});

t('an app with a domain goes through nginx (so canary / blue-green weights apply)', async () => {
  const r = await j(await call('POST', '/apps/web/tunnel', { as: people.olivia, body: { enabled: true } }));
  assert.strictEqual(r.body.via, 'nginx');
  assert.ok(fs.readFileSync(path.join(TMP, 'calls.log'), 'utf8').includes('--http-host-header web.example.test'));
  await call('POST', '/apps/web/tunnel', { as: people.olivia, body: { enabled: false } });
});

t('if cloudflared dies, it is restarted and the new address is shown', async () => {
  const before = (await j(await call('GET', '/apps/shop/tunnel', { as: people.olivia }))).body.url;
  const pid = JSON.parse(fs.readFileSync(path.join(REPOS, 'shop', 'tunnel.json'), 'utf8')).pid;
  process.kill(pid, 'SIGKILL');
  let now = null;
  for (let i = 0; i < 40 && !(now && now.status === 'running' && now.url !== before); i++) {
    await sleep(200);
    now = (await j(await call('GET', '/apps/shop/tunnel', { as: people.olivia }))).body;
  }
  assert.strictEqual(now.status, 'running');
  assert.notStrictEqual(now.url, before);
});

t('switching off stops cloudflared and clears the address', async () => {
  const pid = JSON.parse(fs.readFileSync(path.join(REPOS, 'shop', 'tunnel.json'), 'utf8')).pid;
  const r = await j(await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: { enabled: false } }));
  assert.strictEqual(r.body.status, 'stopped');
  assert.strictEqual(r.body.url, null);
  await sleep(200);
  assert.throws(() => process.kill(pid, 0), 'the process is gone');
  const actions = getDb().prepare("SELECT action FROM audit_log WHERE action LIKE 'tunnel.%'").all().map((x) => x.action);
  for (const a of ['tunnel.start', 'tunnel.url', 'tunnel.stop']) assert.ok(actions.includes(a), `missing ${a}`);
});

t('cloudflared exits without an address: 502 with the reason, and no restart loop', async () => {
  fs.writeFileSync(path.join(TMP, 'mode'), 'noaddress');
  const r = await j(await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: { enabled: true } }));
  assert.strictEqual(r.status, 502);
  assert.match(r.body.message, /exited/);
  await sleep(2500);
  const s = (await j(await call('GET', '/apps/shop/tunnel', { as: people.olivia }))).body;
  assert.strictEqual(s.status, 'error');
  fs.unlinkSync(path.join(TMP, 'mode'));
});

t('refused: bad hours (400), no port yet (409), quarantined app (409)', async () => {
  assert.strictEqual((await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: { enabled: true, hours: 500 } })).status, 400);
  assert.strictEqual((await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: {} })).status, 400);
  assert.strictEqual((await call('POST', '/apps/fresh/tunnel', { as: people.olivia, body: { enabled: true } })).status, 409);
  fs.writeFileSync(path.join(REPOS, 'shop', 'quarantined.txt'), '{}');
  const q = await j(await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: { enabled: true } }));
  assert.strictEqual(q.status, 409);
  assert.match(q.body.message, /quarantined/);
  fs.unlinkSync(path.join(REPOS, 'shop', 'quarantined.txt'));
});

t('named tunnel: encrypts token at rest, passes via TUNNEL_TOKEN env, never returns raw token, reconnects and clears', async () => {
  const fakeTok = 'eyJhIjoiZmFrZV90dW5uZWxfdG9rZW5fMTIzNDU2Nzg5MCJ9';
  const r = await j(await call('POST', '/apps/shop/tunnel', {
    as: people.olivia,
    body: { enabled: true, mode: 'named', token: fakeTok, public_url: 'shop.example.com' },
  }));
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.mode, 'named');
  assert.strictEqual(r.body.status, 'running');
  assert.strictEqual(r.body.url, 'https://shop.example.com');
  assert.strictEqual(r.body.has_token, true);
  assert.strictEqual(r.body.expires_at, null);
  assert.ok(!JSON.stringify(r.body).includes(fakeTok), 'API response must never leak raw token');

  const disk = fs.readFileSync(path.join(REPOS, 'shop', 'tunnel.json'), 'utf8');
  assert.ok(!disk.includes(fakeTok), 'tunnel.json must store encrypted token, not plaintext');
  assert.ok(fs.readFileSync(path.join(TMP, 'named.log'), 'utf8').includes(`env_token=${fakeTok}`));
  assert.ok(!fs.readFileSync(path.join(TMP, 'calls.log'), 'utf8').includes(fakeTok), 'token must not appear in CLI args');

  // Stop without clearing token, then reconnect with 1 click (reusing encrypted token)
  const off = await j(await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: { enabled: false } }));
  assert.strictEqual(off.status, 200);
  assert.strictEqual(off.body.has_token, true);

  const back = await j(await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: { enabled: true, mode: 'named' } }));
  assert.strictEqual(back.status, 200, JSON.stringify(back.body));
  assert.strictEqual(back.body.url, 'https://shop.example.com');

  // Update Public URL live without restarting tunnel
  const upd = await j(await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: { update_url: true, public_url: 'app.example.com' } }));
  assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
  assert.strictEqual(upd.body.url, 'https://app.example.com');
  assert.strictEqual(upd.body.status, 'running');

  // Stop + forget token
  const cleared = await j(await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: { enabled: false, clear_token: true } }));
  assert.strictEqual(cleared.status, 200);
  assert.strictEqual(cleared.body.has_token, false);

  // Refuses invalid token or missing token
  assert.strictEqual((await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: { enabled: true, mode: 'named', token: 'short' } })).status, 400);
  assert.strictEqual((await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: { enabled: true, mode: 'named' } })).status, 400);
});

t('a viewer can see the status but not switch it on', async () => {
  assert.strictEqual((await call('GET', '/apps/shop/tunnel', { as: people.victor })).status, 200);
  assert.strictEqual((await call('POST', '/apps/shop/tunnel', { as: people.victor, body: { enabled: true } })).status, 403);
});

t('cloudflared not installed: the tab says how to install it, and switching on is refused', async () => {
  process.env.CLOUDFLARED_BIN = path.join(TMP, 'missing-cloudflared');
  await tunnelService.checkAvailable(true);
  const s = (await j(await call('GET', '/apps/shop/tunnel', { as: people.olivia }))).body;
  assert.strictEqual(s.available, false);
  assert.match(s.install_help, /Install cloudflared/);
  assert.strictEqual((await call('POST', '/apps/shop/tunnel', { as: people.olivia, body: { enabled: true } })).status, 409);
  process.env.CLOUDFLARED_BIN = FAKE;
});

(async () => {
  addUser('olivia', 'owner'); addUser('victor', 'viewer');
  addApp('shop', { host_port: 18080 });
  addApp('web', { host_port: 18081, domain: 'web.example.test' });
  addApp('fresh');
  getDb().prepare('INSERT INTO app_access (repo_name, user_id) VALUES (?, ?)').run('shop', people.victor.id);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ok  ${name}`); } catch (err) { failed++; console.log(`  FAIL ${name}\n       ${err.stack.split('\n').slice(0, 3).join('\n       ')}`); }
  }
  tunnelService.stopAllForShutdown();
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(failed ? `${failed} failed` : `all ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
