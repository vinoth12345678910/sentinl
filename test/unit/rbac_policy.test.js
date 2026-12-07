// Run: node test/unit/rbac_policy.test.js
// The safety net for roles: every route of the real app must have an access rule, and every rule must belong to a
// real route. Add a route without a rule in services/policy.js and THIS TEST FAILS (and the server refuses the route
// anyway: deny by default).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-policy-'));
fs.mkdirSync(path.join(TMP, 'repos')); fs.mkdirSync(path.join(TMP, 'data'));
Object.assign(process.env, {
  REPOS_BASE_PATH: path.join(TMP, 'repos'), DATA_PATH: path.join(TMP, 'data'), SCRIPTS_PATH: path.resolve(__dirname, '../../scripts'),
  GITHUB_WEBHOOK_SECRET: 'x', SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa',
});

const app = require('../../src/app');
const policy = require('../../src/services/policy');
const accessService = require('../../src/services/accessService');
const { isPageRequest } = require('../../src/middleware/enforcePolicy');

const routes = [];
(function walk(stack) {
  for (const l of stack) {
    if (l.route) for (const m of Object.keys(l.route.methods)) routes.push({ method: m.toUpperCase(), path: l.route.path });
    else if (l.name === 'router' && l.handle.stack) walk(l.handle.stack);
  }
}(app._router.stack));

const concrete = (p) => p.replace(/:([A-Za-z]+)/g, 'x1');
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

t('the app has routes to check (guards against the walker silently finding none)', () => {
  assert.ok(routes.length > 80, `only ${routes.length} routes found`);
});

t('EVERY route has an access rule (or is a static dashboard page)', () => {
  const missing = routes
    .filter((r) => !policy.match(r.method, concrete(r.path)) && !isPageRequest({ method: r.method, path: concrete(r.path) }))
    .map((r) => `${r.method} ${r.path}`);
  assert.deepStrictEqual(missing, [], `routes without a rule in services/policy.js:\n  ${missing.join('\n  ')}`);
});

t('every rule belongs to a real route (no dead rules left behind)', () => {
  const dead = policy.TABLE
    .filter(([m, p]) => !routes.some((r) => r.method === m && r.path === p))
    .map(([m, p]) => `${m} ${p}`);
  assert.deepStrictEqual(dead, [], `rules without a route:\n  ${dead.join('\n  ')}`);
});

t('no route is listed twice', () => {
  const seen = new Set(); const dup = [];
  for (const [m, p] of policy.TABLE) { const k = `${m} ${p}`; if (seen.has(k)) dup.push(k); seen.add(k); }
  assert.deepStrictEqual(dup, []);
});

t('every rule is well formed and only asks for permissions that exist', () => {
  for (const [method, pattern, spec] of policy.TABLE) {
    assert.ok(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method), `${method} ${pattern}`);
    if (spec === 'public' || spec === 'auth') continue;
    assert.ok(accessService.ALL_PERMISSIONS.includes(spec.perm), `${method} ${pattern}: unknown permission ${spec.perm}`);
    if (spec.app) {
      const named = typeof spec.app === 'string' ? spec.app : null;
      if (named) assert.ok(pattern.includes(`:${named}`), `${method} ${pattern}: app param :${named} is not in the URL`);
    }
  }
});

t('only the routes that must be public are public', () => {
  const pub = policy.TABLE.filter(([, , s]) => s === 'public').map(([m, p]) => `${m} ${p}`).sort();
  assert.deepStrictEqual(pub, [
    'GET /api-docs', 'GET /auth/github', 'GET /auth/github/callback', 'GET /auth/signup-status', 'GET /central/callback', 'GET /central/public', 'GET /central/start', 'GET /health',
    'GET /invites/:token', 'GET /metrics', 'GET /rollback-links/:token', 'GET /status/:repoName',
    'POST /auth/login', 'POST /auth/logout', 'POST /auth/refresh', 'POST /auth/register',
    'POST /rollback-links/:token', 'POST /webhook',
  ].sort(), 'a new public route needs a conscious decision: update this list');
});

t('everything that changes or reads secrets is NOT available to a viewer', () => {
  const viewer = accessService.ROLE_PERMISSIONS.viewer;
  assert.deepStrictEqual(viewer, ['app.view'], 'a viewer may only look');
  for (const [method, pattern, spec] of policy.TABLE) {
    if (typeof spec !== 'object') continue;
    if (/\/env\b/.test(pattern) || method !== 'GET') {
      assert.ok(!viewer.includes(spec.perm), `${method} ${pattern} must not be open to a viewer`);
    }
  }
});

t('role names: old values map to the three roles, unknown values get the least privilege', () => {
  const n = accessService.normalizeRole;
  assert.deepStrictEqual([n('owner'), n('admin'), n('ADMIN')], ['owner', 'owner', 'owner']);
  assert.deepStrictEqual([n('developer'), n('member')], ['developer', 'developer']);
  assert.deepStrictEqual([n('viewer'), n('root'), n(''), n(undefined), n(null)], ['viewer', 'viewer', 'viewer', 'viewer', 'viewer']);
});

t('role permissions grow from viewer to developer to owner, and only the owner manages people', () => {
  const p = accessService.ROLE_PERMISSIONS;
  p.viewer.forEach((x) => assert.ok(p.developer.includes(x)));
  p.developer.forEach((x) => assert.ok(p.owner.includes(x)));
  assert.ok(p.owner.includes('members.manage') && !p.developer.includes('members.manage'));
  assert.ok(p.owner.includes('app.admin') && !p.developer.includes('app.admin'));
  assert.ok(p.developer.includes('app.env.write') && !p.viewer.includes('app.env.read'));
  assert.deepStrictEqual(p.owner.slice().sort(), accessService.ALL_PERMISSIONS.slice().sort());
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n     ${e.message}`); }
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  if (failed) { console.error(`${failed} test(s) failed`); process.exit(1); }
  console.log('all rbac_policy tests passed');
  process.exit(0);
})();
