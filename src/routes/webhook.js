const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const { createDeployment } = require('../models/deployment');
const deploymentService = require('../services/deploymentService');
const appConfigService = require('../services/appConfigService');
const pipelineService = require('../services/pipelineService');
const logger = require('../services/loggerService');
const { webhookRateLimiter } = require('../middleware/rateLimiter');
const { validateRepoName } = require('../middleware/validateInput');
const { writeEnvFiles } = require('./env');
const { allocatePort, reusablePreviewPort } = require('../services/portAllocator');
const { previewContainerName, slugify } = require('../services/previewNaming');
const teamService = require('../services/teamService');
const approvalService = require('../services/approvalService');
const fs = require('fs');
const path = require('path');

const router = express.Router();

router.post('/webhook', webhookRateLimiter, express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
  const rawBody = req.body;
  if (!rawBody || !Buffer.isBuffer(rawBody) || rawBody.length === 0) {
    return res.status(400).json({ message: 'Missing request body' });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf-8'));
  } catch (e) {
    return res.status(400).json({ message: 'Invalid JSON payload' });
  }

  const repoName = payload.repository && payload.repository.name;
  if (!repoName) {
    logger.log('unknown', 'ERROR', '-', 'Webhook received with missing repository name');
    return res.status(400).json({ message: 'Invalid payload: missing repository name' });
  }

  if (!validateRepoName(repoName)) {
    logger.log(repoName, 'ERROR', '-', 'Invalid repository name rejected');
    return res.status(400).json({ message: 'Invalid repository name' });
  }

  logger.log(repoName, 'INFO', '-', 'Webhook received');

  const sig = req.headers['x-hub-signature-256'];
  if (!sig) {
    logger.log(repoName, 'ERROR', '-', 'Signature validation failed: missing x-hub-signature-256 header');
    return res.status(400).json({ message: 'Missing signature header' });
  }

  const expectedSig = 'sha256=' + crypto.createHmac('sha256', config.GITHUB_WEBHOOK_SECRET).update(rawBody).digest('hex');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);

  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    logger.log(repoName, 'ERROR', '-', 'Signature validation failed: invalid signature');
    return res.status(400).json({ message: 'Invalid signature' });
  }

  const ref = payload.ref || '';
  if (!ref.startsWith('refs/heads/')) {
    logger.log(repoName, 'INFO', '-', 'Ignored non-branch push');
    return res.status(200).json({ message: 'Ignored non-branch push' });
  }
  const branch = ref.slice('refs/heads/'.length);

  if (!branch || branch.startsWith('-') || branch.includes('..') || !/^[A-Za-z0-9._/-]{1,100}$/.test(branch)) {
    logger.log(repoName, 'INFO', '-', 'Ignored invalid branch ref');
    return res.status(200).json({ message: 'Ignored non-branch push' });
  }

  // Who sent this push? A registered source (the upstream repo or a member's fork), a brand-new app, or a stranger
  // whose repository merely has the same name as one of our apps (ignored: it must not reach that app).
  const repoField = payload.repository || {};
  const fullName = repoField.full_name || teamService.fullNameFromUrl(repoField.clone_url || repoField.html_url) || '';
  const source = teamService.resolveSource({ repoName, fullName });
  if (source.status === 'unregistered') {
    logger.log(repoName, 'WARN', '-', `Ignored a push from ${fullName}: it is not a connected source of this app`);
    return res.status(202).json({ message: 'Ignored: this repository is not connected to the app' });
  }
  const fork = source.status === 'known' && source.kind === 'fork';
  const appName = source.status === 'known' ? source.repo_name : repoName;
  // A fork's preview is named after its owner so two people's branches never collide; its code lives in its own folder.
  const previewKey = fork ? teamService.forkPreviewKey(fullName, branch) : branch;
  const sourceSubdir = fork ? `source-fork-${slugify(fullName.split('/')[0])}` : 'source';

  // Handle branch deletion — clean up preview
  if (payload.deleted) {
    logger.log(appName, 'INFO', '-', `Branch deleted: ${branch}${fork ? ` (fork ${fullName})` : ''}`);
    const app = appConfigService.getAppConfig(appName);
    if (fork || !teamService.isProduction(appName, branch)) {
      // Remove the preview container and its state even when the preview was never registered (no nginx on this host).
      require('child_process').execFile('docker', ['rm', '-f', previewContainerName(appName, previewKey)], () => {});
      try {
        fs.rmSync(path.join(config.REPOS_BASE_PATH, appName, 'previews', slugify(previewKey)), { recursive: true, force: true });
      } catch { /* nothing to remove */ }
    }
    if (app && app.previews && app.previews[previewKey]) {
      const prev = app.previews[previewKey];
      logger.log(appName, 'INFO', '-', `Cleaning up preview for ${previewKey} (port ${prev.host_port})`);
      // Remove nginx config and Cloudflare route
      if (prev.domain) {
        require('../services/domainService').removePreviewRouting(appName, prev.domain);
      } else {
        require('../services/domainService').applyRouting(appName);
      }
      // Remove preview from app config (the container was removed above)
      const previews = app.previews || {};
      delete previews[previewKey];
      appConfigService.updateAppConfig(appName, { previews });
      logger.log(appName, 'INFO', '-', `Preview cleaned up for ${previewKey}`);
    }
    return res.status(200).json({ message: 'Branch deletion handled' });
  }

  const commitHash = payload.after || '';
  if (commitHash && !/^[a-f0-9]{40}$/i.test(commitHash)) {
    logger.log(repoName, 'ERROR', '-', `Invalid commit hash format: ${commitHash}`);
    return res.status(400).json({ message: 'Invalid commit hash' });
  }

  const pusher = payload.pusher ? payload.pusher.name : 'unknown';
  const repoUrl = payload.repository && (payload.repository.clone_url || payload.repository.html_url) || '';
  if (repoUrl && !repoUrl.startsWith('https://github.com/')) {
    logger.log(repoName, 'ERROR', '-', `Invalid repository URL (not github.com): ${repoUrl}`);
    return res.status(400).json({ message: 'Repository URL must be from github.com' });
  }

  // A fork's push is always a preview, even if the branch is called main. Production is the upstream's production branch.
  const isProd = !fork && teamService.isProduction(appName, branch);
  const isPreview = !isProd;

  try {
    const isNew = source.status === 'new';
    appConfigService.createAppConfig(appName, repoUrl);
    if (isNew) {
      // First push of a brand-new app: its repository becomes the upstream source, and a team gets production approval.
      if (teamService.validFullName(fullName)) {
        try { teamService.registerSource({ repoName: appName, fullName, kind: 'upstream' }); } catch { /* already connected elsewhere */ }
      }
      if (teamService.getMode() === 'team') teamService.setProtection(appName, { require_approval: true });
    }
    if (isProd) {
      // An app gets <app>.<base domain> only when a base domain is set up (Admin, Domain). Otherwise it keeps its port.
      if (config.BASE_DOMAIN) appConfigService.updateAppConfig(appName, { domain: `${appName.toLowerCase()}.${config.BASE_DOMAIN}` });
      if (appName.toLowerCase() === 'sentinel') {
        appConfigService.updateAppConfig(appName, { is_sentinel: true, container_port: null });
      }
    }
  } catch (err) {
    logger.log(appName, 'ERROR', '-', `Failed to create app config: ${err.message}`);
    return res.status(500).json({ message: 'Failed to create app config' });
  }

  try {
    // Production in a team: an owner must approve first. Nothing is built or started yet.
    if (isProd && teamService.requiresApproval(appName)) {
      const request = approvalService.requestProduction({ repoName: appName, branch, commitHash, requestedBy: pusher, repoUrl });
      return res.status(202).json({ deployment_id: request.deployment_id, state: request.state, is_preview: false, message: 'Waiting for an owner to approve' });
    }

    // GitHub redelivers (its Redeliver button, or a retry after a slow reply). While the same commit is still being
    // deployed on this branch, that is the same push: answer with the running deployment instead of starting a second
    // pipeline. Once it has finished or failed, a redelivery is allowed to deploy again (that is how a retry works).
    if (commitHash) {
      const running = deploymentService.listByApp(appName).find((d) =>
        d.branch === previewKey && d.commit_hash === commitHash && deploymentService.RUNNING_STATES.includes(d.state));
      if (running) {
        logger.log(appName, 'INFO', running.deployment_id, 'Duplicate webhook ignored: this commit is already deploying');
        return res.status(200).json({ deployment_id: running.deployment_id, is_preview: isPreview, fork, duplicate: true });
      }
    }

    const rawTs = payload.repository && payload.repository.pushed_at ? String(payload.repository.pushed_at) : Date.now().toString();
    const safeTs = rawTs.replace(/[^0-9A-Za-z_-]/g, '') || Date.now().toString();
    const appCfg = appConfigService.getAppConfig(appName);

    let hostPort;
    const containerPort = appCfg && appCfg.container_port || 3000;
    const healthPath = appCfg && appCfg.health_path || '/health';

    if (isPreview) {
      // A preview keeps its own port across pushes.
      const existingPreview = appCfg && appCfg.previews && appCfg.previews[previewKey];
      hostPort = (existingPreview && existingPreview.host_port) || reusablePreviewPort(appName, slugify(previewKey)) || await allocatePort(appName);
    } else {
      hostPort = appCfg && appCfg.host_port || null;
      if (!hostPort || hostPort === config.PORT) {
        hostPort = await allocatePort(appName);
        appConfigService.updateAppConfig(appName, { host_port: hostPort });
      }
    }

    const deployment = createDeployment({ repo_name: appName, branch: previewKey, commit_hash: commitHash || 'HEAD', pusher, timestamp: safeTs });
    deploymentService.create(deployment);
    if (!isPreview && appCfg && appCfg.host_port !== hostPort) {
      logger.log(appName, 'INFO', deployment.deployment_id, `Auto-assigned host_port: ${hostPort}`);
    }

    // Write the env files (production / preview / fork) before the pipeline picks one
    try { writeEnvFiles(appName); } catch (e) { logger.log(appName, 'WARN', '-', `Failed to write env files: ${e.message}`); }

    pipelineService.trigger(appName, deployment.deployment_id, repoUrl, commitHash, hostPort, containerPort, healthPath, previewKey, {
      envKind: teamService.envKind({ production: isProd, fork }),
      sourceSubdir,
      gitBranch: branch,
      gitUserId: source.status === 'known' ? source.user_id : null, // a fork is cloned with its owner's GitHub token
    });
    res.status(200).json({ deployment_id: deployment.deployment_id, is_preview: isPreview, fork });
  } catch (err) {
    logger.log(appName, 'ERROR', '-', `Deployment creation failed: ${err.message}`);
    res.status(500).json({ message: 'Failed to create deployment' });
  }
});

module.exports = router;
