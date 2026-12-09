const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const appConfigService = require('../services/appConfigService');
const deploymentService = require('../services/deploymentService');
const pipelineService = require('../services/pipelineService');
const { createDeployment } = require('../models/deployment');
const logger = require('../services/loggerService');
const { apiRateLimiter } = require('../middleware/rateLimiter');
const { validateRepoName } = require('../middleware/validateInput');
const { writeEnvFiles } = require('./env');
const config = require('../config');
const { allocatePort, reusablePreviewPort } = require('../services/portAllocator');
const { slugify } = require('../services/previewNaming');
const teamService = require('../services/teamService');
const approvalService = require('../services/approvalService');
const domainService = require('../services/domainService');

const router = express.Router();

// Reach check (the permission itself is decided by enforcePolicy): owner role, creator, or a grant.
function requireAppOwnership(repoName, userId) {
  return require('../services/accessService').hasAppAccessById(userId, repoName);
}

function latestDeploymentStatus(repoName) {
  try {
    const deps = require('../services/deploymentService').listByApp(repoName);
    if (deps.length === 0) return 'inactive';
    const latest = deps.reduce((a, b) => new Date(a.created_at) > new Date(b.created_at) ? a : b);
    return latest.state || 'inactive';
  } catch { return 'inactive'; }
}

function appStatusWithContainer(repoName) {
  const depStatus = latestDeploymentStatus(repoName);
  const containerState = require('../services/flightRecorder').inspectContainerState(repoName);
  let status = depStatus;
  if ((depStatus === 'SUCCESS' || depStatus === 'ROLLED_BACK') && containerState && (containerState.health === 'crashing' || containerState.health === 'down')) {
    status = containerState.health;
  }
  return { status, container_state: containerState };
}

router.get('/apps', authMiddleware, apiRateLimiter, (req, res) => {
  // Only the apps this user may reach: all of them for an owner, otherwise created or granted apps.
  const names = require('../services/accessService').listAccessibleApps(req.user);
  const apps = names.map(name => {
    const cfg = appConfigService.getAppConfig(name);
    if (cfg) {
      const live = appStatusWithContainer(name);
      cfg.status = live.status;
      cfg.container_state = live.container_state;
    }
    return cfg;
  }).filter(Boolean);
  res.json(apps);
});

router.get('/apps/:repoName', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName } = req.params;
  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }
  if (!requireAppOwnership(repoName, req.user.id)) {
    return res.status(404).json({ message: 'App not found' });
  }
  const config = appConfigService.getAppConfig(repoName);
  if (!config) return res.status(404).json({ message: 'App not found' });
  const live = appStatusWithContainer(repoName);
  config.status = live.status;
  config.container_state = live.container_state;
  res.json(config);
});

router.post('/apps/:repoName/config', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName } = req.params;
  const { health_path, container_port, host_port, project_id } = req.body;

  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }

  if (container_port !== undefined) {
    const port = Number(container_port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return res.status(400).json({ message: 'container_port must be an integer between 1 and 65535' });
    }
  }

  if (host_port !== undefined) {
    const port = Number(host_port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return res.status(400).json({ message: 'host_port must be an integer between 1 and 65535' });
    }
  }

  if (health_path !== undefined) {
    if (typeof health_path !== 'string' || !health_path.startsWith('/')) {
      return res.status(400).json({ message: 'health_path must be a string starting with /' });
    }
  }

  if (project_id !== undefined) {
    const proj = require('../db').getDb().prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').get(project_id, req.user.id);
    if (!proj) return res.status(400).json({ message: 'Project not found' });
  }

  const db = require('../db').getDb();
  if (!requireAppOwnership(repoName, req.user.id)) {
    return res.status(404).json({ message: 'App not found' });
  }

  const updates = {};
  if (health_path !== undefined) updates.health_path = health_path;
  if (container_port !== undefined) updates.container_port = container_port;
  if (host_port !== undefined) updates.host_port = host_port;

  try {
    const updated = appConfigService.updateAppConfig(repoName, updates);
    if (project_id !== undefined) {
      db.prepare('UPDATE app_configs SET project_id = ? WHERE repo_name = ?').run(project_id, repoName);
      updated.project_id = project_id;
    }
    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: 'Failed to update app config' });
  }
});

router.patch('/apps/:repoName', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName } = req.params;
  const { project_id } = req.body;

  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }

  const db = require('../db').getDb();
  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });
  db.prepare('INSERT OR IGNORE INTO app_configs (repo_name) VALUES (?)').run(repoName);

  if (project_id !== undefined) {
    if (project_id === null || project_id === '') {
      db.prepare('UPDATE app_configs SET project_id = NULL WHERE repo_name = ?').run(repoName);
    } else {
      const proj = db.prepare('SELECT id FROM projects WHERE id = ? AND user_id = ?').get(project_id, req.user.id);
      if (!proj) return res.status(400).json({ message: 'Project not found' });
      db.prepare('UPDATE app_configs SET project_id = ? WHERE repo_name = ?').run(project_id, repoName);
    }
  }

  const updated = appConfigService.getAppConfig(repoName);
  const row = db.prepare('SELECT project_id FROM app_configs WHERE repo_name = ?').get(repoName);
  updated.project_id = row ? row.project_id : null;

  res.json(updated);
});

router.patch('/apps/:repoName/domain', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName } = req.params;
  const { domain } = req.body;

  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }

  // A real hostname, or null to clear the automatic address. Never "x" or "a;b" (it ends up in proxy configs).
  if (domain !== null && (typeof domain !== 'string' || !domain)) {
    return res.status(400).json({ message: 'domain must be a hostname like app.example.com, or null to clear it' });
  }
  const clean = domain === null ? null : require('../services/settingsService').cleanDomain(domain);
  if (domain !== null && !clean) return res.status(400).json({ message: 'Invalid domain: use a plain hostname like app.example.com' });

  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });
  if (clean) {
    const owner = domainService.ownerOf(clean);
    if (owner && owner !== repoName) return res.status(409).json({ message: 'That domain is already used by another app' });
    if (domainService.reserved().includes(clean)) return res.status(409).json({ message: 'That name is reserved for Sentinel itself' });
  }

  const update = { domain: clean };
  if (req.body.ssl !== undefined) {
    update.ssl = Boolean(req.body.ssl);
  }

  try {
    const updated = appConfigService.updateAppConfig(repoName, update);
    if (!(req.body && req.body.skip_routing === true && req.user && req.user.id === 0)) {
      domainService.applyRouting(repoName); // background: Cloudflare routes or nginx, failures are logged
    }
    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: 'Failed to update domain' });
  }
});

// PUT /apps/:repoName/previews/:branch — register/update a preview deployment
router.put('/apps/:repoName/previews/:branch', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName, branch } = req.params;
  const { host_port, domain, deployment_id } = req.body;

  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }

  if (!branch || !host_port || !deployment_id) {
    return res.status(400).json({ message: 'Missing required fields: host_port, deployment_id' });
  }
  // The domain is optional: without a base domain a preview has only a port
  const cleanPreviewDomain = domain ? require('../services/settingsService').cleanDomain(domain) : null;
  if (domain && !cleanPreviewDomain) return res.status(400).json({ message: 'Invalid preview domain' });
  const portNumber = Number(host_port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) return res.status(400).json({ message: 'host_port must be a port number' });

  const appRow = requireAppOwnership(repoName, req.user.id);
  if (!appRow) return res.status(404).json({ message: 'App not found' });
  const app = appConfigService.getAppConfig(repoName);

  const previews = app.previews || {};
  previews[branch] = { host_port: portNumber, domain: cleanPreviewDomain, deployment_id, created_at: new Date().toISOString() };

  try {
    const updated = appConfigService.updateAppConfig(repoName, { previews });
    domainService.applyRouting(repoName); // the preview's address starts working (Cloudflare route or nginx)
    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: 'Failed to register preview' });
  }
});

// DELETE /apps/:repoName/previews/:branch — remove a preview deployment
router.delete('/apps/:repoName/previews/:branch', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName, branch } = req.params;

  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }

  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });
  const app = appConfigService.getAppConfig(repoName);

  const previews = app.previews || {};
  if (!previews[branch]) return res.status(404).json({ message: 'Preview not found for this branch' });

  const prev = previews[branch];
  delete previews[branch];

  try {
    const slug = branch.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'preview';
    const pvName = `${repoName}-pv-${slug}`;
    require('child_process').execFile('docker', ['rm', '-f', pvName], () => {});
    try {
      require('fs').rmSync(require('path').join(require('../config').REPOS_BASE_PATH, repoName, 'previews', slug), { recursive: true, force: true });
    } catch { /* ignore */ }
    const updated = appConfigService.updateAppConfig(repoName, { previews });
    if (prev && prev.domain) domainService.removePreviewRouting(repoName, prev.domain);
    else domainService.applyRouting(repoName);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: 'Failed to remove preview' });
  }
});

// GET /apps/:repoName/custom-domains — list custom domains
router.get('/apps/:repoName/custom-domains', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName } = req.params;

  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }

  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });
  const app = appConfigService.getAppConfig(repoName);

  // Custom domains with their verification state and, until verified, the DNS record that proves ownership.
  res.json(domainService.list(repoName).filter((d) => d.kind === 'custom'));
});

// POST /apps/:repoName/custom-domains/:domain — add a custom domain
router.post('/apps/:repoName/custom-domains/:domain', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName, domain } = req.params;

  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }

  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });

  // Validation, "one domain, one app" and the ownership proof live in domainService.
  try {
    res.status(201).json(domainService.add(repoName, domain));
  } catch (err) {
    if (err instanceof domainService.DomainError) return res.status({ INVALID: 400, CONFLICT: 409, NOT_FOUND: 404 }[err.code] || 400).json({ message: err.message });
    res.status(500).json({ message: 'Failed to add custom domain' });
  }
});

// POST /apps/:repoName/custom-domains/:domain/verify — check the DNS proof of ownership
router.post('/apps/:repoName/custom-domains/:domain/verify', authMiddleware, apiRateLimiter, async (req, res) => {
  const { repoName, domain } = req.params;
  if (!validateRepoName(repoName)) return res.status(400).json({ message: 'Invalid repository name' });
  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });
  try {
    res.json(await domainService.verify(repoName, domain));
  } catch (err) {
    if (err instanceof domainService.DomainError) return res.status({ INVALID: 400, CONFLICT: 409, NOT_FOUND: 404, UNVERIFIED: 409 }[err.code] || 400).json({ message: err.message });
    res.status(500).json({ message: 'Verification failed' });
  }
});

// DELETE /apps/:repoName/custom-domains/:domain — remove a custom domain
router.delete('/apps/:repoName/custom-domains/:domain', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName, domain } = req.params;

  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }

  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });
  try {
    domainService.remove(repoName, domain);
    res.json(appConfigService.getAppConfig(repoName));
  } catch (err) {
    if (err instanceof domainService.DomainError) return res.status(404).json({ message: err.message });
    res.status(500).json({ message: 'Failed to remove custom domain' });
  }
});

router.get('/apps/:repoName/db-check', authMiddleware, apiRateLimiter, (req, res) => {
  const db = require('../db').getDb();
  const row = requireAppOwnership(req.params.repoName, req.user.id)
    ? db.prepare('SELECT * FROM app_configs WHERE repo_name = ?').get(req.params.repoName)
    : undefined;
  res.json({ row });
});

// POST /apps/:repoName/deploy — trigger a manual deploy for an app
router.post('/apps/:repoName/deploy', authMiddleware, apiRateLimiter, async (req, res) => {
  const { repoName } = req.params;
  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }
  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });

  const appCfg = appConfigService.getAppConfig(repoName);
  if (!appCfg || !appCfg.repo_url) {
    return res.status(400).json({ message: 'App has no repository URL configured' });
  }

  const branch = (req.body && typeof req.body.branch === 'string' && req.body.branch.trim()) || 'main';
  if (!/^[a-zA-Z0-9._/-]{1,100}$/.test(branch) || branch.includes('..') || branch.startsWith('-')) {
    return res.status(400).json({ message: 'Invalid branch name' });
  }

  const commitHash = (req.body && typeof req.body.commit_hash === 'string' && req.body.commit_hash.trim()) || 'HEAD';
  if (commitHash !== 'HEAD' && !/^[a-f0-9]{4,40}$/i.test(commitHash)) {
    return res.status(400).json({ message: 'Invalid commit hash' });
  }

  // Who may ship this branch? (services/teamService.js)
  //   production branch + not an owner  -> a request that waits for an owner's approval
  //   a branch outside the member's rules -> refused
  const decision = teamService.deployDecision({ user: req.user, repoName, branch });
  if (decision.action === 'deny') return res.status(403).json({ message: decision.reason });
  if (decision.action === 'request') {
    const request = approvalService.requestProduction({
      repoName, branch, commitHash, requestedBy: req.user.username || 'api', repoUrl: appCfg.repo_url,
    });
    require('../services/auditLogService').log(req.user, 'deploy.request', 'app', repoName, { deployment_id: request.deployment_id, branch });
    return res.status(202).json({
      deployment_id: request.deployment_id, state: request.state, branch,
      message: 'Production needs an owner: your request is waiting for approval',
    });
  }

  const deployment = createDeployment({
    repo_name: repoName,
    branch,
    commit_hash: commitHash,
    pusher: req.user.username || 'api',
    timestamp: Date.now().toString(),
  });
  deploymentService.create(deployment);

  try { writeEnvFiles(repoName); } catch (e) { logger.log(repoName, 'WARN', deployment.deployment_id, `Failed to write env file: ${e.message}`); }

  let hostPort;
  if (decision.production) {
    hostPort = appCfg.host_port;
    if (!hostPort || hostPort === config.PORT) {
      try {
        hostPort = await allocatePort(repoName);
      } catch (err) {
        return res.status(503).json({ message: 'No free port is available on this server' });
      }
      appConfigService.updateAppConfig(repoName, { host_port: hostPort });
    }
  } else {
    // A preview never uses production's port: it keeps its own across redeploys.
    hostPort = reusablePreviewPort(repoName, slugify(branch));
    if (!hostPort) {
      try { hostPort = await allocatePort(repoName); } catch (err) {
        return res.status(503).json({ message: 'No free port is available on this server' });
      }
    }
  }

  pipelineService.trigger(
    repoName,
    deployment.deployment_id,
    appCfg.repo_url,
    commitHash,
    hostPort,
    appCfg.container_port || 3000,
    appCfg.health_path || '/health',
    branch,
    { envKind: teamService.envKind({ production: decision.production, fork: false }), gitUserId: req.user.id === 0 ? null : req.user.id },
  );

  logger.log(repoName, 'INFO', deployment.deployment_id, `Manual deploy triggered for branch ${branch} by ${req.user.username || 'api'}`);
  res.status(201).json({ deployment_id: deployment.deployment_id, state: deployment.state, branch, message: 'Deployment initiated' });
});

// GET /apps/:repoName/deployments — list deployments for an app
router.get('/apps/:repoName/deployments', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName } = req.params;

  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }

  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });

  const deployments = deploymentService.listByApp(repoName);
  let activeDepId = null;
  try {
    const activeImg = require('fs').readFileSync(require('path').join(config.REPOS_BASE_PATH, repoName, 'active_image.txt'), 'utf8').trim();
    const idx = activeImg.indexOf(':');
    if (idx !== -1) activeDepId = activeImg.slice(idx + 1);
  } catch {}
  res.json(deployments.map((d) => ({ ...d, active: Boolean(activeDepId && d.deployment_id === activeDepId) })));
});

// POST /apps/:repoName/deployments/:deploymentId/rollback — rollback to a specific deployment
router.post('/apps/:repoName/deployments/:deploymentId/rollback', authMiddleware, apiRateLimiter, async (req, res) => {
  const { repoName, deploymentId } = req.params;

  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }
  if (!require('../middleware/validateInput').validateDeploymentId(deploymentId)) {
    return res.status(400).json({ message: 'Invalid deployment ID' });
  }

  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });
  const appCfg = appConfigService.getAppConfig(repoName);

  // Verify target deployment exists and was successful
  const targetDeployment = deploymentService.read(deploymentId);
  if (!targetDeployment) {
    return res.status(404).json({ message: 'Target deployment not found' });
  }
  if (targetDeployment.repo_name !== repoName) {
    return res.status(400).json({ message: 'Deployment does not belong to this app' });
  }
  if (targetDeployment.state !== 'SUCCESS') {
    return res.status(400).json({ message: 'Can only roll back to a successful deployment' });
  }

  try { await require('../services/canaryService').abort(repoName, { user: req.user, reason: 'Aborted by rollback' }); } catch { /* no active canary */ }
  try { require('./env').writeEnvFiles(repoName); } catch { /* best effort */ }

  const timestamp = Date.now().toString();
  const deployment = createDeployment({
    repo_name: repoName,
    branch: 'rollback',
    commit_hash: targetDeployment.commit_hash,
    pusher: 'api',
    timestamp,
  });

  deployment.state = 'ROLLING_BACK';
  deployment.target_deployment_id = deploymentId;
  deploymentService.create(deployment);

  const hostPort = appCfg.host_port || 3000;
  const containerPort = appCfg.container_port || 3000;
  const healthPath = appCfg.health_path || '/health';

  pipelineService.triggerRollback(repoName, deployment.deployment_id, hostPort, containerPort, healthPath, deploymentId);

  logger.log(repoName, 'INFO', deployment.deployment_id, `Rollback to deployment ${deploymentId} initiated`);
  res.status(200).json({ deployment_id: deployment.deployment_id, target_deployment: deploymentId, message: 'Rollback initiated' });
});

router.post('/apps/:repoName/rollback', authMiddleware, apiRateLimiter, async (req, res) => {
  const { repoName } = req.params;

  if (!validateRepoName(repoName)) {
    return res.status(400).json({ message: 'Invalid repository name' });
  }

  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });
  const appCfg = appConfigService.getAppConfig(repoName);

  try { await require('../services/canaryService').abort(repoName, { user: req.user, reason: 'Aborted by rollback' }); } catch { /* no active canary */ }
  try { require('./env').writeEnvFiles(repoName); } catch { /* best effort */ }

  const timestamp = Date.now().toString();
  const deployment = createDeployment({
    repo_name: repoName,
    branch: 'rollback',
    commit_hash: 'rollback',
    pusher: 'api',
    timestamp,
  });

  deployment.state = 'ROLLING_BACK';
  deploymentService.create(deployment);

  const hostPort = appCfg.host_port || 3000;
  const containerPort = appCfg.container_port || 3000;
  const healthPath = appCfg.health_path || '/health';

  pipelineService.triggerRollback(repoName, deployment.deployment_id, hostPort, containerPort, healthPath);

  logger.log(repoName, 'INFO', deployment.deployment_id, 'Rollback initiated via API');
  res.status(200).json({ deployment_id: deployment.deployment_id, message: 'Rollback initiated' });
});

module.exports = router;
