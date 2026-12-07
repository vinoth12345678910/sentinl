// Run: node test/unit/defaults.test.js
// Persistent secrets and safe-by-default switches (src/services/defaults.js).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { applyDefaults } = require('../../src/services/defaults');

const ROOT = path.resolve(__dirname, '../..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-defaults-'));
let failed = 0;
const t = (name, fn) => { try { fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n  ${e.message}`); } };

t('first start generates the three secrets and stores them privately', () => {
  const dir = path.join(TMP, 'a'); const env = {};
  const r = applyDefaults({ dataPath: dir, env });
  assert.deepStrictEqual(r.generated.sort(), ['AUDIT_CHAIN_KEY', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']);
  for (const k of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'AUDIT_CHAIN_KEY']) assert(/^[a-f0-9]{64}$/.test(env[k]), k);
  assert.notStrictEqual(env.JWT_ACCESS_SECRET, env.JWT_REFRESH_SECRET);
  assert.strictEqual(fs.statSync(path.join(dir, 'secrets.json')).mode & 0o777, 0o600);
});

t('second start reuses the stored secrets (sessions survive a restart)', () => {
  const dir = path.join(TMP, 'b'); const e1 = {}; const e2 = {};
  applyDefaults({ dataPath: dir, env: e1 });
  const r2 = applyDefaults({ dataPath: dir, env: e2 });
  assert.deepStrictEqual(r2.generated, []);
  assert.strictEqual(e2.JWT_ACCESS_SECRET, e1.JWT_ACCESS_SECRET);
  assert.strictEqual(e2.AUDIT_CHAIN_KEY, e1.AUDIT_CHAIN_KEY);
});

t('values set by the operator always win and are not written to the file', () => {
  const dir = path.join(TMP, 'c');
  const env = { JWT_ACCESS_SECRET: 'operator-access-secret-0123456789abcdef', AUDIT_CHAIN_KEY: 'operator-chain-key-0123456789' };
  applyDefaults({ dataPath: dir, env });
  assert.strictEqual(env.JWT_ACCESS_SECRET, 'operator-access-secret-0123456789abcdef');
  assert.strictEqual(env.AUDIT_CHAIN_KEY, 'operator-chain-key-0123456789');
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8'));
  assert.deepStrictEqual(Object.keys(stored), ['JWT_REFRESH_SECRET']);
});

t('safety switches are on by default', () => {
  const env = {};
  applyDefaults({ dataPath: path.join(TMP, 'd'), env });
  assert.strictEqual(env.SAFE_ROLLOUT, '1');
  assert.strictEqual(env.AUDIT_CHAIN, '1');
  assert.strictEqual(env.GUARD_MODE, 'block');
});

t('an explicit opt-out is respected (0, off, warn)', () => {
  const env = { SAFE_ROLLOUT: '0', AUDIT_CHAIN: '0', GUARD_MODE: 'warn' };
  applyDefaults({ dataPath: path.join(TMP, 'e'), env });
  assert.deepStrictEqual([env.SAFE_ROLLOUT, env.AUDIT_CHAIN, env.GUARD_MODE], ['0', '0', 'warn']);
  const env2 = { GUARD_MODE: 'off' };
  applyDefaults({ dataPath: path.join(TMP, 'e'), env: env2 });
  assert.strictEqual(env2.GUARD_MODE, 'off');
});

t('a corrupt or short secrets file is replaced, not trusted', () => {
  const dir = path.join(TMP, 'f'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'secrets.json'), '{"JWT_ACCESS_SECRET":"short"');
  const env = {};
  const r = applyDefaults({ dataPath: dir, env });
  assert.strictEqual(r.generated.length, 3);
  assert(env.JWT_ACCESS_SECRET.length === 64);
});

t('REAL restart: a token signed before a restart still verifies after it', () => {
  const dir = path.join(TMP, 'g'); fs.mkdirSync(dir, { recursive: true });
  const repos = path.join(TMP, 'g-repos'); fs.mkdirSync(repos);
  const env = {
    PATH: process.env.PATH, DATA_PATH: dir, REPOS_BASE_PATH: repos, SCRIPTS_PATH: path.join(ROOT, 'scripts'),
    GITHUB_WEBHOOK_SECRET: 'x', SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa', ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
  };
  const sign = `const a=require('${ROOT}/src/services/authService');process.stdout.write(a.generateAccessToken({id:7,username:'u',role:'owner'}))`;
  const verify = `const a=require('${ROOT}/src/services/authService');const d=a.verifyAccessToken(process.argv[1]);process.stdout.write(d?String(d.id):'INVALID')`;
  const token = execFileSync(process.execPath, ['-e', sign], { env }).toString();
  const result = execFileSync(process.execPath, ['-e', verify, token], { env }).toString();
  assert.strictEqual(result, '7', 'token from the previous run was rejected after restart');
});

fs.rmSync(TMP, { recursive: true, force: true });
if (failed) { console.log(`\n${failed} defaults test(s) FAILED`); process.exit(1); }
console.log('\nall defaults tests passed');
