// Run: node test/unit/preview_isolation.test.js
// Phase 0 regressions: (1) preview naming is identical in Node and shell, (2) host ports never collide with
// Sentinel or with anything listening, (3) no global docker prune, images carry the sentinel label.
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-preview-'));
const REPOS = path.join(TMP, 'repos'); fs.mkdirSync(REPOS);
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
const ROOT = path.resolve(__dirname, '../..');
Object.assign(process.env, {
  REPOS_BASE_PATH: REPOS, DATA_PATH: DATA, SCRIPTS_PATH: path.join(ROOT, 'scripts'), PORT: '4000',
  GITHUB_WEBHOOK_SECRET: 'x', SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
});

let failed = 0;
const ok = (m) => console.log(`ok   ${m}`);
const check = async (m, fn) => { try { await fn(); ok(m); } catch (e) { failed++; console.log(`FAIL ${m}\n  ${e.message}`); } };

const naming = require('../../src/services/previewNaming');
const { allocatePort, START } = require('../../src/services/portAllocator');
const appConfigService = require('../../src/services/appConfigService');

(async () => {
  // ---- naming -------------------------------------------------------------------------------------------------
  await check('main and master are production, everything else is a preview', () => {
    assert(naming.isProductionBranch('main') && naming.isProductionBranch('master') && naming.isProductionBranch(''));
    for (const b of ['feature/x', 'develop', 'Main', 'main2', 'release']) assert(!naming.isProductionBranch(b), b);
  });

  await check('preview container name can never equal the production container name (the app name)', () => {
    for (const b of ['feature/x', 'a', '---', 'main-x', '']) {
      const n = naming.previewContainerName('myapp', b);
      assert.notStrictEqual(n, 'myapp');
      assert(n.startsWith('myapp-pv-'));
    }
  });

  await check('shell slug (pipeline.sh) and Node slug agree on tricky branch names', () => {
    const pipeline = fs.readFileSync(path.join(ROOT, 'scripts/pipeline.sh'), 'utf8');
    const line = pipeline.split('\n').find((l) => l.includes('PREVIEW_SLUG=$(printf'));
    assert(line, 'slug line not found in pipeline.sh');
    const branches = ['feature/Login_Page', 'fix--double', '/lead', 'trail-', 'UPPER', 'a/b/c/d', 'x'.repeat(70), 'feat/new-thing.v2', '---'];
    for (const b of branches) {
      const sh = execFileSync('bash', ['-c', `BRANCH="$1"; ${line.trim()}; [ -n "$PREVIEW_SLUG" ] || PREVIEW_SLUG=branch; printf %s "$PREVIEW_SLUG"`, '_', b]).toString();
      assert.strictEqual(sh, naming.slugify(b), `branch ${JSON.stringify(b)}: shell=${sh} node=${naming.slugify(b)}`);
      assert(/^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/.test(sh), `slug ${sh} must satisfy deploy.sh validation`);
    }
  });

  // ---- ports ------------------------------------------------------------------------------------------------
  await check('allocatePort never returns Sentinel\'s own port or anything below 4000', async () => {
    const p = await allocatePort('newapp', { start: 3000, isPortFree: async () => true, publishedPorts: async () => new Set() });
    assert(p >= START);
    assert.notStrictEqual(p, 4000, 'PORT=4000 is Sentinel itself in this test');
    assert.strictEqual(p, 4001);
  });

  await check('allocatePort skips ports used by other apps and previews', async () => {
    appConfigService.createAppConfig('other', 'https://github.com/a/other.git');
    appConfigService.updateAppConfig('other', { host_port: 4001, previews: { feat: { host_port: 4002 } } });
    const p = await allocatePort('newapp', { isPortFree: async () => true, publishedPorts: async () => new Set() });
    assert.strictEqual(p, 4003);
  });

  await check('allocatePort skips a port something is really listening on', async () => {
    const srv = net.createServer();
    await new Promise((r) => srv.listen({ port: 0, host: '0.0.0.0' }, r));
    const busy = srv.address().port;
    try {
      const p = await allocatePort('newapp', { start: busy });
      assert.notStrictEqual(p, busy, 'allocated a port that is in use');
    } finally { srv.close(); }
  });

  await check('allocatePort avoids ports Docker already publishes (other apps on the host, seen from inside a container)', async () => {
    const p = await allocatePort('newapp', { isPortFree: async () => true, publishedPorts: async () => new Set([4001, 4002, 4003]) });
    assert.strictEqual(p, 4004, 'skipped 4000 (Sentinel itself, in this test) and 4001-4003 (published by other containers)');
    const none = await allocatePort('newapp', { isPortFree: async () => true, publishedPorts: async () => new Set() });
    assert.strictEqual(none, 4003, 'with nothing published only the ports of known apps (4001, 4002 from the test above) and Sentinel (4000) are skipped');
  });

  await check('allocatePort fails clearly when nothing is free', async () => {
    await assert.rejects(allocatePort('newapp', { isPortFree: async () => false }), /No free host port/);
  });

  // ---- scripts and routes ------------------------------------------------------------------------------------
  const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  await check('pipeline.sh no longer runs a global docker system prune', () => {
    const code = read('scripts/pipeline.sh').split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
    assert(!/docker system prune/.test(code), 'a global prune command is still executed');
    assert(/label=sentinel\.managed=true/.test(code));
  });
  await check('build.sh labels the images it builds', () => assert(/--label sentinel\.managed=true/.test(read('scripts/build.sh'))));
  await check('no route picks ports on its own any more', () => {
    for (const f of ['src/routes/webhook.js', 'src/routes/github.js', 'src/routes/apps.js']) {
      assert(!/function findFreePort/.test(read(f)), f);
      assert(/portAllocator/.test(read(f)), `${f} must use portAllocator`);
    }
  });
  await check('preview cleanup targets the preview container, not the deployment id', () => {
    const w = read('src/routes/webhook.js');
    assert(/previewContainerName\(appName, previewKey\)/.test(w));
    assert(!/docker stop \$\{prev\.deployment_id\}/.test(w));
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  if (failed) { console.log(`\n${failed} preview_isolation test(s) FAILED`); process.exit(1); }
  console.log('\nall preview_isolation tests passed');
})();
