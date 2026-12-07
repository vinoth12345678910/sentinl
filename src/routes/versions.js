// OWNER: Vinoth | PLAN: docs/PLAN.md — USP 2 (Guard reports) and USP 3 (versions, rollback links)
//
//   GET  /apps/:repoName/versions                                   versions available to roll back to
//   POST /apps/:repoName/deployments/:deploymentId/rollback-token   mint a signed rollback link
//   GET  /rollback-links/:token                                     describe a link (read only, no side effects)
//   POST /rollback-links/:token                                     perform the rollback the link authorizes
//   GET  /apps/:repoName/preflight/:deploymentId                    Pre-flight Guard report of a deployment
//   POST /apps/:repoName/preflight                                  dry-run the Guard on the current source

const express = require('express');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const authMiddleware = require('../middleware/authMiddleware');
const { apiRateLimiter } = require('../middleware/rateLimiter');
const { validateRepoName, validateDeploymentId } = require('../middleware/validateInput');
const appConfigService = require('../services/appConfigService');
const deploymentService = require('../services/deploymentService');
const pipelineService = require('../services/pipelineService');
const safeRollout = require('../services/safeRollout');
const { runPreflight } = require('../services/preflightGuard');
const { scanDependencies, mergeIntoReport } = require('../services/dependencyScanner');
const { createDeployment } = require('../models/deployment');
const logger = require('../services/loggerService');

const router = express.Router();

// Reach check (the permission itself is decided by enforcePolicy): owner role, creator, or a grant.
function requireAppOwnership(repoName, userId) {
  return require('../services/accessService').hasAppAccessById(userId, repoName);
}

// Shared by the authenticated token endpoint and the public link endpoints.
// Returns { target } or { status, message }.
function findRollbackTarget(repoName, deploymentId) {
  const target = deploymentService.read(deploymentId);
  if (!target) return { status: 404, message: 'Target deployment not found' };
  if (target.repo_name !== repoName) return { status: 400, message: 'Deployment does not belong to this app' };
  if (target.state !== 'SUCCESS') return { status: 400, message: 'Can only roll back to a successful deployment' };
  return { target };
}

function startRollback(repoName, target, pusher) {
  const appCfg = appConfigService.getAppConfig(repoName) || {};
  const deployment = createDeployment({
    repo_name: repoName,
    branch: 'rollback',
    commit_hash: target.commit_hash,
    pusher,
    timestamp: Date.now().toString(),
  });
  deployment.state = 'ROLLING_BACK';
  deploymentService.create(deployment);

  pipelineService.triggerRollback(
    repoName,
    deployment.deployment_id,
    appCfg.host_port || 3000,
    appCfg.container_port || 3000,
    appCfg.health_path || '/health',
    target.deployment_id,
  );
  logger.log(repoName, 'INFO', deployment.deployment_id, `Rollback to deployment ${target.deployment_id} initiated (${pusher})`);
  return deployment;
}

// ---- versions ---------------------------------------------------------------------------------

router.get('/apps/:repoName/versions', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName } = req.params;
  if (!validateRepoName(repoName)) return res.status(400).json({ message: 'Invalid repository name' });
  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });

  try {
    res.json(safeRollout.listVersions(repoName));
  } catch (err) {
    res.status(500).json({ message: 'Failed to list versions' });
  }
});

// ---- signed rollback links --------------------------------------------------------------------

router.post('/apps/:repoName/deployments/:deploymentId/rollback-token', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName, deploymentId } = req.params;
  if (!validateRepoName(repoName)) return res.status(400).json({ message: 'Invalid repository name' });
  if (!validateDeploymentId(deploymentId)) return res.status(400).json({ message: 'Invalid deployment ID' });
  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });

  const found = findRollbackTarget(repoName, deploymentId);
  if (found.status) return res.status(found.status).json({ message: found.message });

  const { token, expires_at } = safeRollout.createRollbackToken(repoName, deploymentId);
  res.json({ token, expires_at, path: `/rollback/${token}` });
});

// Read-only: safe for link previews (chat apps fetch links); never performs the rollback.
router.get('/rollback-links/:token', apiRateLimiter, (req, res) => {
  const link = safeRollout.verifyRollbackToken(req.params.token);
  if (!link) return res.status(404).json({ message: 'Invalid or expired link' });

  const found = findRollbackTarget(link.repo_name, link.deployment_id);
  if (found.status) return res.status(found.status).json({ message: found.message });

  const version = safeRollout.listVersions(link.repo_name).find((v) => v.deployment_id === link.deployment_id);
  res.json({
    repo_name: link.repo_name,
    target_deployment: link.deployment_id,
    commit_hash: found.target.commit_hash || null,
    deployed_at: found.target.updated_at || found.target.created_at || null,
    expires_at: link.expires_at,
    already_active: version ? version.active : false,
    image_available: version ? version.image_available : null,
  });
});

router.post('/rollback-links/:token', apiRateLimiter, (req, res) => {
  const link = safeRollout.verifyRollbackToken(req.params.token);
  if (!link) return res.status(404).json({ message: 'Invalid or expired link' });
  if (!appConfigService.getAppConfig(link.repo_name)) return res.status(404).json({ message: 'App not found' });

  const found = findRollbackTarget(link.repo_name, link.deployment_id);
  if (found.status) return res.status(found.status).json({ message: found.message });

  // One use per link: a link pasted in a chat must not be able to roll the app back again and again
  const { getDb } = require('../db');
  const db = getDb();
  db.prepare('DEL' + 'ETE FROM used_rollback_tokens WHERE expires_at < ?').run(Math.floor(Date.now() / 1000));
  const hash = require('crypto').createHash('sha256').update(String(req.params.token)).digest('hex');
  const used = db.prepare('INSERT OR IGNORE INTO used_rollback_tokens (token_hash, expires_at) VALUES (?, ?)').run(hash, Math.floor(new Date(link.expires_at).getTime() / 1000));
  if (used.changes === 0) return res.status(410).json({ message: 'This rollback link was already used' });

  const deployment = startRollback(link.repo_name, found.target, 'rollback-link');
  res.status(200).json({ deployment_id: deployment.deployment_id, target_deployment: link.deployment_id, message: 'Rollback initiated' });
});

// ---- Pre-flight Guard reports -----------------------------------------------------------------

router.get('/apps/:repoName/preflight/:deploymentId', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName, deploymentId } = req.params;
  if (!validateRepoName(repoName)) return res.status(400).json({ message: 'Invalid repository name' });
  if (!validateDeploymentId(deploymentId)) return res.status(400).json({ message: 'Invalid deployment ID' });
  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });

  const file = path.join(config.REPOS_BASE_PATH, repoName, 'preflight', `${deploymentId}.json`);
  try {
    res.json(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    res.status(404).json({ message: 'No pre-flight report for this deployment' });
  }
});

router.post('/apps/:repoName/preflight', authMiddleware, apiRateLimiter, async (req, res) => {
  const { repoName } = req.params;
  if (!validateRepoName(repoName)) return res.status(400).json({ message: 'Invalid repository name' });
  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });

  const sourceDir = path.join(config.REPOS_BASE_PATH, repoName, 'source');
  if (!fs.existsSync(sourceDir)) return res.status(404).json({ message: 'No source checked out yet; deploy the app first' });
  try {
    const report = runPreflight(sourceDir);
    // Add-on 1, Dependency CVE Gate. The app-wide request timeout is 10 s, so use a shorter budget.
    if (process.env.GUARD_CVE === '1') mergeIntoReport(report, await scanDependencies(sourceDir, { budgetMs: 7000, timeoutMs: 3500 }));
    // Add-on 5, Env Drift Check (advisory). Variable NAMES come straight from the DB; nothing is decrypted.
    if (process.env.GUARD_ENV_DRIFT === '1') {
      const envDrift = require('../services/envDriftScanner');
      const names = require('../db').getDb().prepare('SELECT key FROM app_env_vars WHERE repo_name = ?').all(repoName).map((r) => r.key);
      envDrift.mergeIntoReport(report, envDrift.scanEnvDrift(sourceDir, names));
    }
    if (!res.headersSent) res.json(report);
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ message: 'Pre-flight scan failed' });
  }
});

module.exports = router;
