// Run: node test/unit/legacy_bugfix.test.js
// Regression tests for the confirmed defects from the legacy bug audit (docs/BUGFIX_AUDIT.md):
//   A  global request timeout was a hard 10s
//   B  a webhook redelivery started a second pipeline for the same push
//   C  /admin/central was not served (nav item and OAuth callback both land there)
//   D  GET /apps/:name answered 200 null for an app with no config
//   E  stale-deployment cleanup ignored CLONED/BUILT/VERIFYING/ROLLBACK_STARTED
//   F  deploymentService.listAll() threw on one corrupt file; writes were not atomic
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-bugfix-'));
const REPOS = path.join(TMP, 'repos'); fs.mkdirSync(REPOS);
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
const SCRIPTS = path.join(TMP, 'scripts'); fs.mkdirSync(SCRIPTS);
const STUB_OUT = path.join(TMP, 'pipeline-calls.log');
fs.writeFileSync(path.join(SCRIPTS, 'pipeline.sh'), '#!/bin/bash\necho "$*" >> "$STUB_OUT"\n', { mode: 0o755 });
const SECRET = 'webhook-secret-for-tests';
Object.assign(process.env, {
  REPOS_BASE_PATH: REPOS, DATA_PATH: DATA, SCRIPTS_PATH: SCRIPTS, STUB_OUT,
  GITHUB_WEBHOOK_SECRET: SECRET, SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa',
});

const express = require('express');
const deploymentService = require('../../src/services/deploymentService');
const timeoutMiddleware = require('../../src/middleware/timeout');
const app = require('../../src/app');

const KEY = process.env.SENTINEL_API_KEY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function t(name, fn) { results.push([name, fn]); }
const pipelineCalls = () => (fs.existsSync(STUB_OUT) ? fs.readFileSync(STUB_OUT, 'utf8').split('\n').filter(Boolean) : []);
async function waitForCalls(n, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end && pipelineCalls().length < n) await sleep(25);
  return pipelineCalls();
}

let base; let server;
const get = (url) => fetch(base + url, { headers: { 'x-api-key': KEY } });

function webhook(payload, delivery = 'delivery-1') {
  const raw = Buffer.from(JSON.stringify(payload));
  const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
  return fetch(base + '/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig, 'x-github-delivery': delivery },
    body: raw,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
}
const push = (name, after) => ({
  ref: 'refs/heads/main', after, pusher: { name: 'dev' },
  repository: { name, full_name: `owner/${name}`, clone_url: `https://github.com/owner/${name}.git`, pushed_at: 1700000000 },
});

// ---- A: request timeout ---------------------------------------------------------------------------------------------
async function withTimeoutApp(handlerDelayMs, fn) {
  const a = express(); a.use(timeoutMiddleware);
  a.get('/slow', (req, res) => setTimeout(() => { if (!res.writableEnded) res.json({ ok: true }); }, handlerDelayMs));
  const s = a.listen(0);
  try { return await fn(`http://127.0.0.1:${s.address().port}/slow`); } finally { s.close(); }
}
t('A: the default request timeout is long enough for slow API work (Cloudflare calls alone can take 20s)', () => {
  assert.ok(timeoutMiddleware.DEFAULT_TIMEOUT_MS >= 60000, `default is ${timeoutMiddleware.DEFAULT_TIMEOUT_MS}ms`);
});
t('A: REQUEST_TIMEOUT_MS overrides the timeout, and a request over it is answered 503', async () => {
  process.env.REQUEST_TIMEOUT_MS = '150';
  try {
    const r = await withTimeoutApp(600, (url) => fetch(url));
    assert.strictEqual(r.status, 503);
  } finally { delete process.env.REQUEST_TIMEOUT_MS; }
});
t('A: a request finishing inside the timeout is answered normally', async () => {
  process.env.REQUEST_TIMEOUT_MS = '800';
  try {
    const r = await withTimeoutApp(150, (url) => fetch(url));
    assert.strictEqual(r.status, 200);
  } finally { delete process.env.REQUEST_TIMEOUT_MS; }
});

// ---- B: webhook duplicates ----------------------------------------------------------------------------------------------
const SHA1 = 'a'.repeat(40);
t('B: a redelivered webhook for a push that is still deploying starts no second pipeline', async () => {
  const first = await webhook(push('dupeapp', SHA1), 'delivery-A');
  assert.strictEqual(first.status, 200, JSON.stringify(first.body));
  await waitForCalls(1);
  const second = await webhook(push('dupeapp', SHA1), 'delivery-A');
  assert.strictEqual(second.status, 200, JSON.stringify(second.body));
  assert.strictEqual(second.body.duplicate, true);
  assert.strictEqual(second.body.deployment_id, first.body.deployment_id);
  await sleep(300);
  assert.strictEqual(pipelineCalls().length, 1, 'pipeline must run once');
});
t('B: after that deployment failed, a redelivery is allowed to retry it', async () => {
  const id = deploymentService.listByApp('dupeapp')[0].deployment_id;
  deploymentService.updateState(id, 'FAILED', 'boom');
  const retry = await webhook(push('dupeapp', SHA1), 'delivery-A');
  assert.strictEqual(retry.status, 200);
  assert.notStrictEqual(retry.body.duplicate, true);
  assert.strictEqual((await waitForCalls(2)).length, 2);
});
t('B: a different commit on the same branch is not a duplicate', async () => {
  const before = pipelineCalls().length;
  const r = await webhook(push('dupeapp', 'b'.repeat(40)), 'delivery-B');
  assert.strictEqual(r.status, 200);
  assert.notStrictEqual(r.body.duplicate, true);
  assert.strictEqual((await waitForCalls(before + 1)).length, before + 1);
});

// ---- C / D: routes ------------------------------------------------------------------------------------------------------
t('C: /admin/central is served (the nav item and the OAuth callback both go there)', async () => {
  const r = await fetch(base + '/admin/central');
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /html/);
});
t('D: GET /apps/:name for an app without a config is a 404, not 200 null', async () => {
  const r = await get('/apps/ghost-app');
  assert.strictEqual(r.status, 404);
});

// ---- E / F: deployment store ------------------------------------------------------------------------------------------------
function seed(id, state, minutesIdle, repo = 'staleapp') {
  const dir = path.join(REPOS, repo, 'deployments'); fs.mkdirSync(dir, { recursive: true });
  const when = new Date(Date.now() - minutesIdle * 60000).toISOString();
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    deployment_id: id, repo_name: repo, branch: 'main', commit_hash: 'sha', state, created_at: when, updated_at: when, failure_reason: null,
  }));
}
t('E: failStale marks stuck in-progress deployments of every stage as failed, and leaves live ones alone', () => {
  seed('s-pending', 'PENDING', 30); seed('s-cloned', 'CLONED', 30); seed('s-built', 'BUILT', 30);
  seed('s-verifying', 'VERIFYING', 30); seed('s-rollback', 'ROLLBACK_STARTED', 30);
  seed('s-fresh', 'BUILT', 2); seed('s-canary', 'CANARY', 600); seed('s-approval', 'AWAITING_APPROVAL', 600); seed('s-ok', 'SUCCESS', 600);
  const n = deploymentService.failStale({ idleMs: 15 * 60000 });
  assert.strictEqual(n, 5);
  for (const id of ['s-pending', 's-cloned', 's-built', 's-verifying', 's-rollback']) {
    assert.ok(deploymentService.read(id).state.startsWith('FAILED'), `${id} -> ${deploymentService.read(id).state}`);
  }
  for (const [id, state] of [['s-fresh', 'BUILT'], ['s-canary', 'CANARY'], ['s-approval', 'AWAITING_APPROVAL'], ['s-ok', 'SUCCESS']]) {
    assert.strictEqual(deploymentService.read(id).state, state, id);
  }
});
t('F: listAll skips a corrupt deployment file instead of throwing', () => {
  fs.writeFileSync(path.join(REPOS, 'staleapp', 'deployments', 'broken.json'), '{"deployment_id": "broken", "sta');
  const all = deploymentService.listAll();
  assert.ok(all.length >= 9);
});
t('F: updating a deployment leaves no temp file behind and the record stays valid JSON', () => {
  seed('atomic-1', 'STARTED', 0, 'atomicapp');
  deploymentService.updateState('atomic-1', 'BUILT');
  deploymentService.patch('atomic-1', { note: 'x' });
  const dir = path.join(REPOS, 'atomicapp', 'deployments');
  assert.deepStrictEqual(fs.readdirSync(dir), ['atomic-1.json']);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, 'atomic-1.json'), 'utf8'));
  assert.strictEqual(rec.state, 'BUILT'); assert.strictEqual(rec.note, 'x');
});

(async () => {
  server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
  let failed = 0;
  for (const [name, fn] of results) {
    try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${String(e.message).split('\n')[0]}`); }
  }
  server.close();
  console.log(failed ? `\n${failed} of ${results.length} failed` : `\nall ${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
