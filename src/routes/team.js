// Team model routes (see services/teamService.js and services/approvalService.js).
//
//   GET    /apps/:repoName/protection                       production branch, approval switch, org mode      (app.view)
//   PUT    /apps/:repoName/protection                       { require_approval?, production_branch? }          (app.deploy.production)
//   GET    /apps/:repoName/sources                          upstream repo and members' forks                   (app.view)
//   POST   /apps/:repoName/sources                          { full_name } connect your fork                    (app.manage)
//   DELETE /apps/:repoName/sources/:id                      disconnect a fork (your own, or any as an owner)   (app.manage)
//   GET    /apps/:repoName/requests                         production requests, waiting ones first            (app.view)
//   POST   /apps/:repoName/deployments/:deploymentId/approve                                                    (app.deploy.production)
//   POST   /apps/:repoName/deployments/:deploymentId/reject { reason? }                                         (app.deploy.production)

const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const { apiRateLimiter } = require('../middleware/rateLimiter');
const { validateRepoName, validateDeploymentId } = require('../middleware/validateInput');
const accessService = require('../services/accessService');
const teamService = require('../services/teamService');
const approvalService = require('../services/approvalService');
const auditLogService = require('../services/auditLogService');

const router = express.Router();
const STATUS = { NOT_FOUND: 404, CONFLICT: 409, NO_PORT: 503 };

function appGuard(req, res) {
  const { repoName } = req.params;
  if (!validateRepoName(repoName)) { res.status(400).json({ message: 'Invalid repository name' }); return null; }
  if (!accessService.hasAppAccess(req.user, repoName)) { res.status(404).json({ message: 'App not found' }); return null; }
  return repoName;
}

router.get('/apps/:repoName/protection', authMiddleware, apiRateLimiter, (req, res) => {
  const repoName = appGuard(req, res); if (!repoName) return;
  const app = teamService.appSettings(repoName);
  res.json({
    mode: teamService.getMode(),
    require_approval: !!app.require_approval,
    production_branch: app.production_branch || null,
    effective_production_branch: app.production_branch || 'main or master',
  });
});

router.put('/apps/:repoName/protection', authMiddleware, apiRateLimiter, (req, res) => {
  const repoName = appGuard(req, res); if (!repoName) return;
  const { require_approval, production_branch } = req.body || {};
  if (require_approval !== undefined && typeof require_approval !== 'boolean') return res.status(400).json({ message: 'require_approval must be true or false' });
  try {
    const saved = teamService.setProtection(repoName, { require_approval, production_branch });
    auditLogService.log(req.user, 'app.protection', 'app', repoName, { require_approval: !!saved.require_approval, production_branch: saved.production_branch });
    res.json({ mode: teamService.getMode(), require_approval: !!saved.require_approval, production_branch: saved.production_branch || null });
  } catch (err) { res.status(400).json({ message: err.message }); }
});

router.get('/apps/:repoName/sources', authMiddleware, apiRateLimiter, (req, res) => {
  const repoName = appGuard(req, res); if (!repoName) return;
  res.json(teamService.listSources(repoName));
});

router.post('/apps/:repoName/sources', authMiddleware, apiRateLimiter, async (req, res) => {
  const repoName = appGuard(req, res); if (!repoName) return;
  const fullName = req.body && typeof req.body.full_name === 'string' ? req.body.full_name.trim() : '';
  if (!teamService.validFullName(fullName)) return res.status(400).json({ message: 'full_name must look like owner/repo' });
  let source;
  // Your fork, your branch: a developer may only connect a repository owned by their OWN connected GitHub account.
  // (An owner may connect any fork, for example a contractor's.)
  if (req.user.id !== 0 && !accessService.can(req.user, 'app.deploy.production', repoName)) {
    const gh = require('../services/githubService').getUserGitHubInfo(req.user.id) || {};
    const owner = fullName.split('/')[0].toLowerCase();
    if (!gh.github_username || owner !== String(gh.github_username).toLowerCase()) {
      return res.status(403).json({ message: 'You can only connect a fork that belongs to your own GitHub account. Connect GitHub first (Settings), then use your own fork.' });
    }
  }
  try {
    source = teamService.registerSource({ repoName, fullName, kind: 'fork', userId: req.user.id === 0 ? null : req.user.id });
    auditLogService.log(req.user, 'app.source_add', 'app', repoName, { full_name: fullName });
  } catch (err) { return res.status(err.message.includes('already') ? 409 : 400).json({ message: err.message }); }
  // Register the push webhook on the fork with the member's own GitHub account, so branches they push deploy by themselves.
  const token = req.user.id === 0 ? null : require('../services/githubService').getUserToken(req.user.id);
  const webhook = await require('./github').ensureWebhook(token, fullName);
  res.status(201).json({ ...source, webhook });
});

router.delete('/apps/:repoName/sources/:id', authMiddleware, apiRateLimiter, (req, res) => {
  const repoName = appGuard(req, res); if (!repoName) return;
  if (!/^\d{1,9}$/.test(req.params.id)) return res.status(400).json({ message: 'Invalid id' });
  const source = teamService.listSources(repoName).find((s) => s.id === Number(req.params.id));
  if (!source || source.kind !== 'fork') return res.status(404).json({ message: 'Fork not found' });
  const mine = source.user_id === req.user.id;
  if (!mine && !accessService.can(req.user, 'app.deploy.production', repoName)) {
    return res.status(403).json({ message: 'You can only disconnect your own fork' });
  }
  teamService.removeSource(repoName, source.id);
  auditLogService.log(req.user, 'app.source_remove', 'app', repoName, { full_name: source.full_name });
  res.json({ message: 'Fork disconnected' });
});

router.get('/apps/:repoName/requests', authMiddleware, apiRateLimiter, (req, res) => {
  const repoName = appGuard(req, res); if (!repoName) return;
  res.json(approvalService.listRequests(repoName).map((d) => ({
    deployment_id: d.deployment_id, branch: d.branch, commit_hash: d.commit_hash, state: d.state,
    requested_by: d.approval.requested_by, requested_at: d.approval.requested_at,
    decision: d.approval.decision || null, decided_by: d.approval.decided_by || null, decided_at: d.approval.decided_at || null,
    reason: d.failure_reason || null,
  })));
});

async function decide(req, res, action) {
  const repoName = appGuard(req, res); if (!repoName) return;
  const { deploymentId } = req.params;
  if (!validateDeploymentId(deploymentId)) return res.status(400).json({ message: 'Invalid deployment id' });
  try {
    const out = action === 'approve'
      ? await approvalService.approve({ repoName, deploymentId, user: req.user })
      : approvalService.reject({ repoName, deploymentId, user: req.user, reason: req.body && req.body.reason });
    auditLogService.log(req.user, `deploy.${action}`, 'app', repoName, { deployment_id: deploymentId });
    res.json({ deployment_id: out.deployment_id, state: out.state, message: action === 'approve' ? 'Approved: the deployment is starting' : 'Rejected' });
  } catch (err) {
    if (err instanceof approvalService.ApprovalError) return res.status(STATUS[err.code] || 400).json({ message: err.message });
    res.status(500).json({ message: 'Could not complete that action' });
  }
}

router.post('/apps/:repoName/deployments/:deploymentId/approve', authMiddleware, apiRateLimiter, (req, res) => decide(req, res, 'approve'));
router.post('/apps/:repoName/deployments/:deploymentId/reject', authMiddleware, apiRateLimiter, (req, res) => decide(req, res, 'reject'));

module.exports = router;
