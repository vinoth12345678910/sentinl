// Run: node test/unit/tunnel_reachable.test.js
// A new trycloudflare.com address is not reachable at the moment cloudflared prints it: its name is not found yet (a
// resolver that asks too early keeps the "not found"), and Cloudflare answers 530 until the tunnel is registered. Sentinel
// used to show the address immediately, so the first click often failed. waitUntilReachable() holds back until it answers.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-reach-'));
fs.mkdirSync(path.join(TMP, 'repos')); fs.mkdirSync(path.join(TMP, 'data'));
Object.assign(process.env, {
  REPOS_BASE_PATH: path.join(TMP, 'repos'), DATA_PATH: path.join(TMP, 'data'), SCRIPTS_PATH: path.resolve(__dirname, '../../scripts'),
  GITHUB_WEBHOOK_SECRET: 'x', SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
});
const { waitUntilReachable } = require('../../src/services/tunnelService');

const notFound = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
const sequence = (...steps) => { const calls = []; const fn = async (url) => { calls.push({ url, at: Date.now() }); const s = steps[Math.min(calls.length - 1, steps.length - 1)]; if (s instanceof Error) throw s; return { status: s }; }; fn.calls = calls; return fn; };
const FAST = { intervalMs: 20, firstDelayMs: 0 };
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

t('answers true once the name resolves (two "not found" lookups first)', async () => {
  const f = sequence(notFound(), notFound(), 200);
  assert.strictEqual(await waitUntilReachable('https://x.trycloudflare.com', { ...FAST, timeoutMs: 2000, fetchImpl: f }), true);
  assert.strictEqual(f.calls.length, 3);
});

t('Cloudflare 530 (tunnel not registered yet) is not "reachable"; the next 200 is', async () => {
  const f = sequence(530, 530, 200);
  assert.strictEqual(await waitUntilReachable('https://x.trycloudflare.com', { ...FAST, timeoutMs: 2000, fetchImpl: f }), true);
  assert.strictEqual(f.calls.length, 3);
});

t("an answer from the person's app counts as reachable, even an error (404, 500, 502): the address works", async () => {
  for (const code of [200, 301, 404, 500, 502]) {
    const f = sequence(code);
    assert.strictEqual(await waitUntilReachable('https://x.trycloudflare.com', { ...FAST, timeoutMs: 1000, fetchImpl: f }), true, `status ${code}`);
    assert.strictEqual(f.calls.length, 1);
  }
});

t('answers false when it never becomes reachable within the time limit', async () => {
  const f = sequence(notFound());
  const t0 = Date.now();
  assert.strictEqual(await waitUntilReachable('https://x.trycloudflare.com', { ...FAST, timeoutMs: 300, fetchImpl: f }), false);
  assert.ok(f.calls.length >= 2, 'it kept trying');
  assert.ok(Date.now() - t0 < 1500, 'and stopped on time');
});

t('a time limit of 0 switches the check off: null, and nothing is requested', async () => {
  const f = sequence(200);
  assert.strictEqual(await waitUntilReachable('https://x.trycloudflare.com', { ...FAST, timeoutMs: 0, fetchImpl: f }), null);
  assert.strictEqual(f.calls.length, 0);
});

t('it waits before the first lookup (asking too early is what poisons the resolver cache)', async () => {
  const f = sequence(200); const t0 = Date.now();
  await waitUntilReachable('https://x.trycloudflare.com', { intervalMs: 20, firstDelayMs: 120, timeoutMs: 2000, fetchImpl: f });
  assert.ok(f.calls[0].at - t0 >= 100, `first lookup after ${f.calls[0].at - t0}ms`);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n     ${String(e.message).split('\n')[0]}`); }
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  if (failed) { console.error(`${failed} test(s) failed`); process.exit(1); }
  console.log('all tunnel_reachable tests passed');
  process.exit(0);
})();
