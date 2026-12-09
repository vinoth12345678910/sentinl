// The access policy: EVERY API route and the permission it needs, in one table.
//
// Deny by default: a route that is not listed here is refused (403) by middleware/enforcePolicy.js, and
// test/unit/rbac_policy.test.js fails if a route exists in the app without an entry (or an entry has no route).
//
// A spec is one of:
//   'public'                       no sign-in needed (webhooks, login, public status, rollback links)
//   'auth'                         any signed-in user (the route itself filters what they may see)
//   { perm }                       an organization-level permission (e.g. members.manage)
//   { perm, app }                  an app permission; `app` names the :param holding the repo name, or is a function
//                                  (req, params) -> repo name, for URLs that name another resource (autopsy, deployment)
//   add { sse: true }              the sign-in token may come in the query string (EventSource cannot set headers)

const deploymentService = require('./deploymentService');
const flightRecorder = require('./flightRecorder');

// A resolver returns the repo name, or NOT_FOUND when the URL names nothing that exists (or a malformed id).
// NOT_FOUND passes through to the route, which answers 400/404 itself and has nothing to leak. A resolver that
// THROWS is a failure: enforcePolicy refuses the request.
const NOT_FOUND = Symbol('not-found');
const { validateDeploymentId } = require('../middleware/validateInput');
const repoOfAutopsy = (req, p) => {
  if (!validateDeploymentId(p.id)) return NOT_FOUND;
  const a = flightRecorder.getAutopsy(p.id);
  return a ? a.repo_name : NOT_FOUND;
};
const repoOfDeployment = (key) => (req, p) => {
  if (!validateDeploymentId(p[key])) return NOT_FOUND;
  const d = deploymentService.read(p[key]);
  return d ? d.repo_name : NOT_FOUND;
};

const app = (perm, extra) => Object.assign({ perm, app: 'repoName' }, extra || {});
const org = (perm) => ({ perm });

const TABLE = [
  // ---- public -------------------------------------------------------------------------------------------------
  ['POST', '/webhook', 'public'],                                   // HMAC-verified inside the route
  ['GET', '/health', 'public'],
  ['GET', '/api-docs', 'public'],
  ['POST', '/auth/register', 'public'],                             // first user, or a valid invite (see routes/auth.js)
  ['POST', '/auth/login', 'public'],
  ['POST', '/auth/refresh', 'public'],
  ['POST', '/auth/logout', 'public'],
  ['GET', '/central/public', 'public'],                             // is a central account linked? (login page)
  ['GET', '/central/start', 'public'],                              // begins the sign-in; the control plane and a state cookie guard the way back
  ['GET', '/central/callback', 'public'],                           // signed token + state + cookie are verified inside
  ['GET', '/auth/signup-status', 'public'],
  ['GET', '/auth/github', 'public'],
  ['GET', '/auth/github/callback', 'public'],
  ['GET', '/invites/:token', 'public'],                             // describe an invite link (the token is the credential)
  ['GET', '/rollback-links/:token', 'public'],                      // signed link is the credential
  ['POST', '/rollback-links/:token', 'public'],
  ['GET', '/status/:repoName', 'public'],                           // opt-in per app; 404 unless enabled

  // ---- any signed-in user (the handler filters by what the user may reach) -------------------------------------
  ['GET', '/users/me', 'auth'],
  ['GET', '/orgs/me', 'auth'],
  ['GET', '/overview', 'auth'],                                     // filtered to the apps this user can reach
  ['GET', '/apps', 'auth'],
  ['GET', '/deployments', 'auth'],
  ['GET', '/projects', 'auth'],
  ['GET', '/projects/:id', 'auth'],
  ['GET', '/github/repos', 'auth'],
  ['GET', '/github/status', 'auth'],
  ['POST', '/github/device/start', 'auth'],                         // each person connects their own GitHub account
  ['POST', '/github/device/poll', 'auth'],
  ['POST', '/auth/github/disconnect', 'auth'],
  ['GET', '/teams', 'auth'],
  ['GET', '/teams/:id', 'auth'],
  ['GET', '/central/status', 'auth'],
  ['POST', '/central/connect', 'auth'],                             // each person connects their own central account
  ['DELETE', '/central/connect', 'auth'],
  ['GET', '/settings/domain', 'auth'],                              // no secrets: the base domain and the routing status

  // ---- organization level ---------------------------------------------------------------------------------------
  ['POST', '/apps/import', org('app.create')],
  ['POST', '/projects', org('app.create')],
  ['GET', '/metrics', org('node.view')],
  ['GET', '/monitoring/health', org('node.view')],
  ['PATCH', '/projects/:id', org('app.create')],
  ['DELETE', '/projects/:id', org('app.create')],
  ['GET', '/monitoring/containers', org('node.view')],
  ['GET', '/nodelogs', org('node.view')],
  ['GET', '/nodelogs/summary', org('node.view')],
  ['GET', '/nodelogs/download', org('node.view')],
  ['POST', '/nodelogs/collect', org('node.view')],
  ['POST', '/audit-scan', org('node.view')],
  ['GET', '/audit-scan/latest', org('node.view')],
  ['GET', '/audit-scan/history', org('node.view')],
  ['GET', '/audit-log', org('trail.view')],
  ['GET', '/audit-log/stats', org('trail.view')],
  ['GET', '/audit-log/verify', org('trail.view')],
  ['GET', '/trail', org('trail.view')],
  ['GET', '/overview/admin', org('trail.view')],
  ['GET', '/trail/export', org('trail.view')],
  ['POST', '/central/link/start', org('settings.manage')],
  ['POST', '/central/link/poll', org('settings.manage')],
  ['DELETE', '/central', org('settings.manage')],
  ['PUT', '/settings/domain', org('settings.manage')],
  ['PUT', '/settings/github', org('settings.manage')],
  ['POST', '/settings/cloudflare', org('settings.manage')],
  ['POST', '/settings/cloudflare/sync', org('settings.manage')],
  ['DELETE', '/settings/cloudflare', org('settings.manage')],
  ['GET', '/keys', org('keys.manage')],
  ['POST', '/keys/rotate', org('keys.manage')],
  ['GET', '/users', org('members.manage')],
  ['PATCH', '/users/:id', org('members.manage')],
  ['PATCH', '/orgs/me', org('members.manage')],
  ['GET', '/members', org('members.manage')],
  ['PATCH', '/members/:id', org('members.manage')],
  ['DELETE', '/members/:id', org('members.manage')],
  ['GET', '/invites', org('members.manage')],
  ['POST', '/invites', org('members.manage')],
  ['DELETE', '/invites/:id', org('members.manage')],
  ['POST', '/teams', org('members.manage')],
  ['PATCH', '/teams/:id', org('members.manage')],
  ['DELETE', '/teams/:id', org('members.manage')],
  ['POST', '/teams/:id/members', org('members.manage')],
  ['DELETE', '/teams/:id/members/:userId', org('members.manage')],
  ['POST', '/teams/:id/projects', org('members.manage')],
  ['DELETE', '/teams/:id/projects/:projectId', org('members.manage')],

  // ---- app: view -------------------------------------------------------------------------------------------------
  ['GET', '/apps/:repoName', app('app.view')],
  ['GET', '/apps/:repoName/deployments', app('app.view')],
  ['GET', '/apps/:repoName/versions', app('app.view')],
  ['GET', '/apps/:repoName/custom-domains', app('app.view')],
  ['GET', '/apps/:repoName/domains', app('app.view')],
  ['GET', '/apps/:repoName/preflight/:deploymentId', app('app.view')],
  ['GET', '/apps/:repoName/quarantine', app('app.view')],
  ['GET', '/apps/:repoName/chaos/:drillId', app('app.view')],
  ['GET', '/apps/:repoName/logs', app('app.view')],
  ['GET', '/apps/:repoName/logs/stream', app('app.view', { sse: true })],
  ['GET', '/apps/:repoName/autopsies', app('app.view')],
  ['GET', '/apps/:repoName/alerts', app('app.view')],
  ['GET', '/apps/:repoName/tunnel', app('app.view')],
  ['GET', '/autopsies/:id', { perm: 'app.view', app: repoOfAutopsy }],
  ['GET', '/deployments/:deploymentId', { perm: 'app.view', app: repoOfDeployment('deploymentId') }],
  ['GET', '/deployments/:deploymentId/logs', { perm: 'app.view', app: repoOfDeployment('deploymentId') }],
  ['GET', '/deployments/:id/logs/stream', { perm: 'app.view', app: repoOfDeployment('id'), sse: true }],

  // ---- app: deploy -----------------------------------------------------------------------------------------------
  ['POST', '/apps/:repoName/deploy', app('app.deploy')],               // production branch inside: see teamService.deployDecision
  ['POST', '/apps/:repoName/deployments/:deploymentId/rollback', app('app.deploy.production')],
  ['POST', '/apps/:repoName/rollback', app('app.deploy.production')],
  ['POST', '/apps/:repoName/deployments/:deploymentId/rollback-token', app('app.deploy.production')],
  ['POST', '/apps/:repoName/preflight', app('app.deploy')],
  ['POST', '/autopsies/:id/explain', { perm: 'app.deploy', app: repoOfAutopsy }],

  // ---- app: environment variables --------------------------------------------------------------------------------
  ['GET', '/apps/:repoName/env', app('app.env.read')],
  ['GET', '/apps/:repoName/env/export', app('app.env.read')],
  ['POST', '/apps/:repoName/env', app('app.env.write')],
  ['DELETE', '/apps/:repoName/env/:key', app('app.env.write')],

  // ---- app: settings ---------------------------------------------------------------------------------------------
  ['POST', '/apps/:repoName/config', app('app.manage')],
  ['PATCH', '/apps/:repoName', app('app.manage')],
  ['PATCH', '/apps/:repoName/domain', app('app.manage')],
  ['PUT', '/apps/:repoName/previews/:branch', app('app.manage')],
  ['DELETE', '/apps/:repoName/previews/:branch', app('app.manage')],
  ['POST', '/apps/:repoName/custom-domains/:domain', app('app.manage')],
  ['DELETE', '/apps/:repoName/custom-domains/:domain', app('app.manage')],
  ['POST', '/apps/:repoName/domains', app('app.manage')],
  ['POST', '/apps/:repoName/webhook', app('app.manage')],
  ['POST', '/apps/:repoName/domains/:id/verify', app('app.manage')],
  ['POST', '/apps/:repoName/custom-domains/:domain/verify', app('app.manage')],
  ['DELETE', '/apps/:repoName/domains/:id', app('app.manage')],
  ['PUT', '/apps/:repoName/alerts', app('app.manage')],
  ['POST', '/apps/:repoName/alerts/test', app('app.manage')],
  ['POST', '/apps/:repoName/tunnel', app('app.manage')],

  // ---- app: full control (owner, or the developer who created the app) -------------------------------------------
  ['DELETE', '/apps/:repoName', app('app.admin')],
  ['POST', '/apps/:repoName/quarantine', app('app.admin')],
  ['POST', '/apps/:repoName/quarantine/release', app('app.admin')],
  ['GET', '/apps/:repoName/quarantine/evidence', app('app.admin')],
  ['POST', '/apps/:repoName/chaos', app('app.admin')],
  ['POST', '/apps/:repoName/crashes', app('app.admin')],
  ['GET', '/apps/:repoName/db-check', app('app.admin')],
  ['PATCH', '/deployments/:deploymentId/state', { perm: 'app.admin', app: repoOfDeployment('deploymentId') }], // pipeline key only (checked in the route)

  // ---- canary deployment ------------------------------------------------------------------------------------------
  ['GET', '/apps/:repoName/strategy', app('app.view')],
  ['PUT', '/apps/:repoName/strategy', app('app.manage')],
  ['GET', '/apps/:repoName/canary', app('app.view')],
  ['POST', '/apps/:repoName/canary/promote', app('app.deploy.production')],
  ['POST', '/apps/:repoName/canary/abort', app('app.deploy.production')],
  ['POST', '/apps/:repoName/bluegreen/switch', app('app.deploy.production')],
  ['POST', '/apps/:repoName/canary/begin', app('app.admin')],   // pipeline key only (checked in the route)

  // ---- team model: protected production, forks, requests ------------------------------------------------------------
  ['GET', '/apps/:repoName/protection', app('app.view')],
  ['PUT', '/apps/:repoName/protection', app('app.deploy.production')],
  ['GET', '/apps/:repoName/sources', app('app.view')],
  ['POST', '/apps/:repoName/sources', app('app.manage')],
  ['DELETE', '/apps/:repoName/sources/:id', app('app.manage')],
  ['GET', '/apps/:repoName/requests', app('app.view')],
  ['POST', '/apps/:repoName/deployments/:deploymentId/approve', app('app.deploy.production')],
  ['POST', '/apps/:repoName/deployments/:deploymentId/reject', app('app.deploy.production')],

  // ---- who can reach an app ---------------------------------------------------------------------------------------
  ['GET', '/apps/:repoName/access', org('members.manage')],
  ['PUT', '/apps/:repoName/access', org('members.manage')],
];

// URL pattern -> RegExp with named capture groups for :params
function compile(pattern) {
  const names = [];
  const re = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:([A-Za-z]+)/g, (_, n) => { names.push(n); return '([^/]+)'; });
  return { regex: new RegExp(`^${re}$`), names };
}

const COMPILED = TABLE.map(([method, pattern, spec]) => ({ method, pattern, spec, ...compile(pattern) }));

function safeDecode(s) { try { return decodeURIComponent(s); } catch { return s; } }

/** Find the policy entry for a request. Returns { spec, params, pattern } or null. */
function match(method, urlPath) {
  const p = urlPath.length > 1 ? urlPath.replace(/\/+$/, '') : urlPath;
  for (const e of COMPILED) {
    if (e.method !== method) continue;
    const m = e.regex.exec(p);
    if (!m) continue;
    const params = {};
    e.names.forEach((n, i) => { params[n] = safeDecode(m[i + 1]); });
    return { spec: e.spec, params, pattern: e.pattern };
  }
  return null;
}

module.exports = { TABLE, match, NOT_FOUND };
