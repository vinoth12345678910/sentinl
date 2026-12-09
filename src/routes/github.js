// GitHub: connect an account, list repositories, import an app, keep its push webhook registered.
//
//   GET  /auth/github, /auth/github/callback     the redirect flow (needs a public callback); `state` is checked
//   GET  /github/status                          what is set up, and whether GitHub can reach this server
//   POST /github/device/start, /github/device/poll   the device-code flow: works behind NAT, no callback needed
//   GET  /github/repos                           every repository the account can read (own, shared, organizations)
//   POST /apps/import                            { repo_name, repo_url, branch?, container_port?, health_path?, env? }
//   POST /apps/:repoName/webhook                 (re)register the push webhook with the caller's GitHub account
//   POST /auth/github/disconnect

const express = require('express');
const crypto = require('crypto');
const authMiddleware = require('../middleware/authMiddleware');
const authService = require('../services/authService');
const githubService = require('../services/githubService');
const appConfigService = require('../services/appConfigService');
const deploymentService = require('../services/deploymentService');
const pipelineService = require('../services/pipelineService');
const teamService = require('../services/teamService');
const approvalService = require('../services/approvalService');
const domainService = require('../services/domainService');
const auditLogService = require('../services/auditLogService');
const { encrypt } = require('../services/encryption');
const { allocatePort } = require('../services/portAllocator');
const logger = require('../services/loggerService');
const config = require('../config');
const { getDb } = require('../db');
const { apiRateLimiter } = require('../middleware/rateLimiter');
const { validateRepoName } = require('../middleware/validateInput');
const { createDeployment } = require('../models/deployment');
const { writeEnvFiles } = require('./env');

const router = express.Router();
const STATE_COOKIE = 'gh_oauth_state';
const GH_STATUS = { CONFIG: 409, AUTH: 400, API: 502 }; // never 401: that would sign the person out of Sentinel

// ---- the redirect flow ------------------------------------------------------------------------------------------

router.get('/auth/github', (req, res) => {
  if (!githubService.isConfigured()) {
    return res.status(501).json({ message: 'The GitHub redirect flow is not set up (it needs GITHUB_OAUTH_CLIENT_ID, GITHUB_OAUTH_CLIENT_SECRET and a public callback). Use the device code: Settings, Connect GitHub.' });
  }
  // The random state is kept in a short-lived cookie and must come back unchanged: it ties the callback to THIS browser.
  const state = crypto.randomBytes(16).toString('hex');
  res.cookie(STATE_COOKIE, state, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 10 * 60 * 1000, path: '/auth/github' });
  res.redirect(githubService.getAuthorizationUrl(state));
});

function sameState(a, b) {
  const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

router.get('/auth/github/callback', async (req, res) => {
  const { code, state } = req.query;
  const expected = req.cookies && req.cookies[STATE_COOKIE];
  res.clearCookie(STATE_COOKIE, { path: '/auth/github' });
  if (!sameState(state, expected)) return res.redirect('/dashboard/settings?github_error=state_mismatch');
  if (!code) return res.redirect('/dashboard/settings?github_error=missing_code');

  try {
    const refreshToken = req.cookies && req.cookies.refreshToken;
    if (!refreshToken) return res.redirect('/dashboard/settings?github_error=not_authenticated');
    const decoded = authService.verifyRefreshToken(refreshToken);
    if (!decoded || !decoded.id) return res.redirect('/dashboard/settings?github_error=session_expired');

    const ghToken = await githubService.exchangeCodeForToken(code);
    const githubUser = await githubService.getAuthenticatedUser(ghToken);
    githubService.storeUserToken(decoded.id, githubUser.id.toString(), ghToken, githubUser.login);
    logger.log('github', 'INFO', '-', `GitHub connected for user ${decoded.id} (${githubUser.login})`);
    res.redirect('/dashboard/settings?github=connected');
  } catch (err) {
    logger.log('github', 'ERROR', '-', `GitHub OAuth callback failed: ${err.message}`);
    res.redirect('/dashboard/settings?github_error=callback_failed');
  }
});

// ---- status ------------------------------------------------------------------------------------------------------

router.get('/github/status', authMiddleware, apiRateLimiter, async (req, res) => {
  const info = githubService.getUserGitHubInfo(req.user.id) || {};
  const token = await githubService.tokenState(req.user.id);
  const url = domainService.publicUrl();
  res.json({
    client_id_set: githubService.deviceFlowAvailable(),
    client_id_from_env: !!process.env.GITHUB_OAUTH_CLIENT_ID,
    device_flow: githubService.deviceFlowAvailable(),
    web_flow: githubService.isConfigured(),
    // 'connected' only while GitHub still accepts the saved token (it can be revoked or expire)
    connected: !!info.github_username && token !== 'none' && token !== 'rejected',
    needs_reconnect: token === 'rejected',
    username: info.github_username || null,
    public_url: url,
    // GitHub can only call a webhook on an address it can reach: without one, pushes will not deploy by themselves.
    webhook_ready: !!url,
  });
});

// ---- the device-code flow ------------------------------------------------------------------------------------------

const deviceSessions = new Map(); // session id -> { userId, deviceCode, expiresAt, interval, nextPollAt }
function sweepSessions() { const now = Date.now(); for (const [k, v] of deviceSessions) if (v.expiresAt <= now) deviceSessions.delete(k); }

router.post('/github/device/start', authMiddleware, apiRateLimiter, async (req, res) => {
  try {
    sweepSessions();
    for (const [k, v] of deviceSessions) if (v.userId === req.user.id) deviceSessions.delete(k); // one at a time per person
    const flow = await githubService.startDeviceFlow();
    const session = crypto.randomBytes(16).toString('hex');
    deviceSessions.set(session, {
      userId: req.user.id, deviceCode: flow.device_code, expiresAt: Date.now() + flow.expires_in * 1000,
      interval: flow.interval, nextPollAt: Date.now() + flow.interval * 1000,
    });
    // The device code stays on the server: the browser only gets the short code to type at GitHub.
    res.json({ session, user_code: flow.user_code, verification_uri: flow.verification_uri, expires_in: flow.expires_in, interval: flow.interval });
  } catch (err) {
    if (err instanceof githubService.GithubError) return res.status(GH_STATUS[err.code] || 400).json({ message: err.message });
    res.status(500).json({ message: 'Could not start the GitHub sign-in' });
  }
});

router.post('/github/device/poll', authMiddleware, apiRateLimiter, async (req, res) => {
  const id = String(req.body && req.body.session);
  const s = deviceSessions.get(id);
  // Someone else's session looks like a missing one and is left alone; only a really expired one is dropped.
  if (!s || s.userId !== req.user.id) return res.json({ status: 'expired' });
  if (s.expiresAt <= Date.now()) { deviceSessions.delete(id); return res.json({ status: 'expired' }); }
  if (Date.now() < s.nextPollAt) return res.json({ status: 'pending', interval: s.interval }); // GitHub's interval is respected
  try {
    const r = await githubService.pollDeviceFlow(s.deviceCode);
    if (r.status === 'connected') {
      const user = await githubService.getAuthenticatedUser(r.token);
      githubService.storeUserToken(req.user.id, String(user.id), r.token, user.login);
      deviceSessions.delete(req.body.session);
      auditLogService.log(req.user, 'github.connect', 'user', req.user.id, { login: user.login });
      return res.json({ status: 'connected', username: user.login });
    }
    if (r.status === 'slow_down') s.interval = r.interval || s.interval + 5;
    s.nextPollAt = Date.now() + s.interval * 1000;
    if (r.status === 'expired' || r.status === 'denied') deviceSessions.delete(req.body.session);
    res.json({ status: r.status, interval: s.interval });
  } catch (err) {
    if (err instanceof githubService.GithubError) return res.status(GH_STATUS[err.code] || 400).json({ message: err.message });
    res.status(500).json({ message: 'GitHub sign-in failed' });
  }
});

// ---- repositories ------------------------------------------------------------------------------------------------

router.get('/github/repos', authMiddleware, apiRateLimiter, async (req, res) => {
  try {
    const token = githubService.getUserToken(req.user.id);
    if (!token) return res.status(412).json({ code: 'GITHUB_NOT_CONNECTED', message: 'GitHub not connected. Connect it in Settings.' });
    const repos = await githubService.listUserRepos(token);
    const registered = new Set(appConfigService.getAllAppConfigs().map((a) => a.repo_name.toLowerCase()));
    res.json(repos.filter((r) => !r.archived).map((r) => ({
      name: r.name, full_name: r.full_name, url: r.clone_url, language: r.language, description: r.description,
      private: r.private, fork: !!r.fork, default_branch: r.default_branch || 'main',
      registered: registered.has(r.name.toLowerCase()),
    })));
  } catch (err) {
    // 401 would sign the person out; a revoked GitHub token is a 409 with a clear message.
    if (err instanceof githubService.GithubError && err.code === 'AUTH') return res.status(409).json({ message: 'GitHub rejected the saved sign-in. Disconnect and connect GitHub again.' });
    res.status(500).json({ message: `Failed to list repos: ${err.message}` });
  }
});

// ---- webhooks -----------------------------------------------------------------------------------------------------

/** Register the push webhook for a repository. Never throws: the result says what happened and why. */
async function ensureWebhook(token, fullName) {
  const url = domainService.webhookUrl();
  if (!url) return { registered: false, reason: 'no_public_url', message: 'GitHub cannot reach this server yet, so pushes will not deploy by themselves. Connect a domain (Admin, Domain) or set PUBLIC_URL.' };
  if (!token) return { registered: false, reason: 'no_github', message: 'Connect GitHub to register the webhook automatically, or add it by hand.' };
  try {
    await githubService.registerWebhook(token, fullName, url, config.GITHUB_WEBHOOK_SECRET);
    return { registered: true, url };
  } catch (err) {
    return { registered: false, reason: 'github_error', message: err.message, url };
  }
}

router.post('/apps/:repoName/webhook', authMiddleware, apiRateLimiter, async (req, res) => {
  const { repoName } = req.params;
  if (!validateRepoName(repoName)) return res.status(400).json({ message: 'Invalid repository name' });
  const app = appConfigService.getAppConfig(repoName);
  if (!app || !require('../services/accessService').hasAppAccess(req.user, repoName)) return res.status(404).json({ message: 'App not found' });
  const fullName = teamService.fullNameFromUrl(app.repo_url);
  if (!fullName) return res.status(400).json({ message: 'This app has no GitHub repository URL' });
  const result = await ensureWebhook(githubService.getUserToken(req.user.id), fullName);
  res.status(result.registered ? 200 : 409).json(result);
});

// ---- import ------------------------------------------------------------------------------------------------------

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

function readEnv(raw) {
  if (raw === undefined || raw === null) return [];
  const entries = Array.isArray(raw) ? raw.map((x) => [x && x.key, x && x.value]) : (typeof raw === 'object' ? Object.entries(raw) : null);
  if (!entries || entries.length > 100) throw new Error('env must be an object of NAME: value (at most 100)');
  for (const [k, v] of entries) {
    if (!ENV_KEY.test(String(k))) throw new Error(`Invalid variable name: ${String(k).slice(0, 40)}`);
    if (typeof v !== 'string' || v.length > 10000) throw new Error(`The value of ${k} must be text (at most 10,000 characters)`);
  }
  return entries;
}

router.post('/apps/import', authMiddleware, apiRateLimiter, async (req, res) => {
  try {
    const { repo_name, repo_url, branch, build_command, start_command, container_port, health_path, env, project_id } = req.body || {};
    if (!repo_name || !repo_url) return res.status(400).json({ message: 'repo_name and repo_url are required' });
    if (!validateRepoName(repo_name)) return res.status(400).json({ message: 'Invalid repository name' });
    const fullName = teamService.fullNameFromUrl(repo_url);
    if (!fullName) return res.status(400).json({ message: 'The repository URL must be a link like https://github.com/owner/repo' });
    if (build_command || start_command) {
      return res.status(400).json({ message: 'Sentinel builds from your repository\'s Dockerfile, so build and start commands are not used. Put them in the Dockerfile.' });
    }
    if (branch !== undefined && (typeof branch !== 'string' || !/^[A-Za-z0-9._/-]{1,100}$/.test(branch) || branch.includes('..') || branch.startsWith('-'))) {
      return res.status(400).json({ message: 'Invalid branch name' });
    }
    const port = container_port === undefined ? undefined : Number(container_port);
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return res.status(400).json({ message: 'container_port must be between 1 and 65535' });
    if (health_path !== undefined && (typeof health_path !== 'string' || !health_path.startsWith('/'))) return res.status(400).json({ message: 'health_path must start with /' });
    let vars;
    try { vars = readEnv(env); } catch (e) { return res.status(400).json({ message: e.message }); }

    if (appConfigService.getAppConfig(repo_name)) return res.status(409).json({ message: 'App already registered' });
    const claimed = teamService.findSource(fullName);
    if (claimed) return res.status(409).json({ message: `${fullName} is already connected to the app "${claimed.repo_name}"` });

    const token = githubService.getUserToken(req.user.id);
    let defaultBranch = branch || 'main';
    if (!branch && token) {
      try { const r = await githubService.getRepo(token, fullName); if (r && r.default_branch) defaultBranch = r.default_branch; } catch { /* keep main */ }
    }

    // The app, its repository as the upstream source, and its variables.
    const db = getDb();
    const ownerId = req.user.id === 0 ? null : req.user.id;
    appConfigService.createAppConfig(repo_name, repo_url, ownerId);
    const overrides = {};
    if (port !== undefined) overrides.container_port = port;
    if (health_path !== undefined) overrides.health_path = health_path;
    if (Object.keys(overrides).length) appConfigService.updateAppConfig(repo_name, overrides);
    try { teamService.registerSource({ repoName: repo_name, fullName, kind: 'upstream' }); } catch { /* checked above */ }
    // A repository whose main branch is called something else (trunk, develop, ...) must still deploy as production.
    if (!['main', 'master'].includes(defaultBranch)) teamService.setProtection(repo_name, { production_branch: defaultBranch });
    if (teamService.getMode() === 'team') teamService.setProtection(repo_name, { require_approval: true });
    if (project_id) {
      const proj = db.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').get(project_id, req.user.id);
      if (proj) db.prepare('UPDATE app_configs SET project_id = ? WHERE repo_name = ?').run(project_id, repo_name);
    }
    // In a team an owner's variables are production-only by default and a developer's are preview-only (as in /env).
    const scope = teamService.getMode() === 'team' ? (req.user.role === 'owner' || req.user.id === 0 ? 'production' : 'preview') : 'all';
    const insert = db.prepare('INSERT INTO app_env_vars (repo_name, key, value_encrypted, scope) VALUES (?, ?, ?, ?) ON CONFLICT(repo_name, key) DO UPDATE SET value_encrypted = excluded.value_encrypted, scope = excluded.scope');
    for (const [k, v] of vars) insert.run(repo_name, k, encrypt(v), scope);

    const webhook = await ensureWebhook(token, fullName);
    logger.log(repo_name, 'INFO', '-', `App imported from GitHub${webhook.registered ? ' (webhook registered)' : ''}`);
    auditLogService.log(req.user, 'app.import', 'app', repo_name, { repo: fullName, branch: defaultBranch, webhook: webhook.registered });

    const appConfig = appConfigService.getAppConfig(repo_name);
    let deployment = null;
    let pendingApproval = false;
    try {
      const decision = teamService.deployDecision({ user: req.user, repoName: repo_name, branch: defaultBranch });
      if (decision.action === 'request') {
        // A developer's new app in a team: the first production deploy waits for an owner.
        deployment = approvalService.requestProduction({ repoName: repo_name, branch: defaultBranch, commitHash: 'initial-import', requestedBy: req.user.username || 'api', repoUrl: repo_url });
        pendingApproval = true;
      } else if (decision.action === 'deploy') {
        const hostPort = await allocatePort(repo_name);
        if (decision.production) appConfigService.updateAppConfig(repo_name, { host_port: hostPort });
        deployment = createDeployment({ repo_name, branch: defaultBranch, commit_hash: 'initial-import', pusher: req.user.username || 'api', timestamp: Date.now().toString() });
        deploymentService.create(deployment);
        try { writeEnvFiles(repo_name); } catch (e) { logger.log(repo_name, 'WARN', deployment.deployment_id, `Failed to write env files: ${e.message}`); }
        pipelineService.trigger(repo_name, deployment.deployment_id, repo_url, 'initial-import', hostPort,
          appConfig.container_port || 3000, appConfig.health_path || '/health', defaultBranch,
          { envKind: teamService.envKind({ production: decision.production, fork: false }), gitUserId: req.user.id });
      }
      if (deployment) appConfig.deployment_id = deployment.deployment_id;
    } catch (deployErr) {
      logger.log(repo_name, 'WARN', '-', `Auto-deploy failed: ${deployErr.message}`);
    }

    res.status(201).json({ message: 'App imported', app: { ...appConfigService.getAppConfig(repo_name), deployment_id: appConfig.deployment_id }, webhook, pending_approval: pendingApproval });
  } catch (err) {
    res.status(500).json({ message: `Import failed: ${err.message}` });
  }
});

router.post('/auth/github/disconnect', authMiddleware, apiRateLimiter, (req, res) => {
  try {
    githubService.clearUserToken(req.user.id);
    logger.log('github', 'INFO', '-', `GitHub disconnected for user ${req.user.id}`);
    res.json({ message: 'GitHub disconnected' });
  } catch (err) {
    res.status(500).json({ message: `Failed to disconnect: ${err.message}` });
  }
});

module.exports = router;
module.exports.ensureWebhook = ensureWebhook;
