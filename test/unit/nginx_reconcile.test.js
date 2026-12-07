// Run: node test/unit/nginx_reconcile.test.js
// Docker install: apps deployed before nginx was in the image get their server block at start. Missing blocks are created
// (main app and previews); a block that already exists is never rewritten (a running canary keeps its split).
const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-recon-'));
const SCRIPTS = path.join(TMP, 'scripts'); const SITES = path.join(TMP, 'sites'); const LOG = path.join(TMP, 'calls.log');
for (const d of [SCRIPTS, SITES, path.join(TMP, 'repos'), path.join(TMP, 'data')]) fs.mkdirSync(d);
// a stand-in for nginx-config.sh: records its arguments and writes the block like the real one does
fs.writeFileSync(path.join(SCRIPTS, 'nginx-config.sh'), `#!/bin/bash
echo "$1|$2|$3|$4" >> "${LOG}"
echo "# fake" > "${SITES}/sentinel-$(echo "$3" | sed 's/[^a-zA-Z0-9-]/-/g').conf"
`, { mode: 0o755 });
Object.assign(process.env, {
  REPOS_BASE_PATH: path.join(TMP, 'repos'), DATA_PATH: path.join(TMP, 'data'), SCRIPTS_PATH: SCRIPTS, NGINX_SITES_AVAILABLE: SITES,
  INTERNAL_NGINX: '1', ROUTING_MODE: 'tunnel', BASE_DOMAIN: 'example.test', SENTINEL_API_KEY: 'k-aaaaaaaaaaaaaaaaaaaa', GITHUB_WEBHOOK_SECRET: 'x',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
});
const apps = require('../../src/services/appConfigService');
const domainService = require('../../src/services/domainService');
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : []);
let n = 0; const ok = (m) => { n++; console.log(`ok   ${m}`); };

(async () => {
  apps.createAppConfig('old', 'https://github.com/a/old.git');
  apps.updateAppConfig('old', { host_port: 4010, domain: 'old.example.test', previews: { feat: { host_port: 4011, domain: 'feat--old.example.test' } } });
  apps.createAppConfig('nodomain', 'https://github.com/a/nd.git');
  apps.updateAppConfig('nodomain', { host_port: 4012 });
  const made = await domainService.reconcileNginx();
  assert.deepStrictEqual(made.sort(), ['feat--old.example.test', 'old.example.test']); ok('missing blocks are created for the app and its preview; an app with no domain is skipped');
  const c = calls();
  assert(c.includes('old|4010|old.example.test|main'), c.join(' ')); ok('the main app is written as "main" (so Canary can find it)');
  assert(c.includes('old|4011|feat--old.example.test|'), c.join(' ')); ok('the preview is written with its own port and not as main');
  fs.writeFileSync(path.join(SITES, 'sentinel-old-example-test.conf'), '# canary split in progress');
  fs.rmSync(LOG);
  assert.deepStrictEqual(await domainService.reconcileNginx(), []); assert.strictEqual(calls().length, 0);
  assert.strictEqual(fs.readFileSync(path.join(SITES, 'sentinel-old-example-test.conf'), 'utf8'), '# canary split in progress'); ok('existing blocks are never rewritten');
  process.env.INTERNAL_NGINX = '0'; fs.rmSync(path.join(SITES, 'sentinel-old-example-test.conf'));
  assert.deepStrictEqual(await domainService.reconcileNginx(), []); ok('outside the Docker install nothing happens');
  fs.rmSync(TMP, { recursive: true, force: true }); console.log(`\nall ${n} nginx_reconcile tests passed`); process.exit(0);
})().catch((e) => { console.log('FAIL', e.stack); process.exit(1); });
