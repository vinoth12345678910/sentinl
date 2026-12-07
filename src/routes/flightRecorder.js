// OWNER: Mirudull | PLAN: docs/PLAN.md — USP 1 (Runtime logs & Flight Recorder)
//
//   GET  /apps/:repoName/logs?tail=200   running app's recent redacted logs
//   GET  /apps/:repoName/logs/stream     running app's live redacted logs (SSE)
//   GET  /apps/:repoName/autopsies       crash autopsy list for an app
//   GET  /autopsies/:id                  single crash autopsy detail
//   POST /autopsies/:id/explain          optional AI root-cause summary (AI_ROOT_CAUSE=1)
//   POST /apps/:repoName/crashes         record a detected crash and trigger recovery

const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const authMiddleware = require('../middleware/authMiddleware');
const { apiRateLimiter } = require('../middleware/rateLimiter');
const { validateRepoName, validateDeploymentId } = require('../middleware/validateInput');
const { verifyAccessToken } = require('../services/authService');
const runtimeLogService = require('../services/runtimeLogService');
const flightRecorder = require('../services/flightRecorder');

const router = express.Router();

// Reach check (the permission itself is decided by enforcePolicy): owner role, creator, or a grant.
function requireAppOwnership(repoName, userId) {
  return require('../services/accessService').hasAppAccessById(userId, repoName);
}

// EventSource cannot set custom headers, so SSE accepts ?token= in addition to Bearer and x-api-key.
function authSSE(req, res, next) {
  const apiKey = req.headers['x-api-key'];
  if (apiKey) {
    const keyBuf = Buffer.from(apiKey);
    const adminBuf = Buffer.from(config.SENTINEL_API_KEY);
    if (keyBuf.length === adminBuf.length && crypto.timingSafeEqual(keyBuf, adminBuf)) {
      req.user = { id: 0, username: 'admin', role: 'owner' };
      return next();
    }
    const user = require('../db').getDb().prepare('SELECT id, username, role FROM users WHERE api_key = ?').get(apiKey);
    if (user) {
      req.user = user;
      return next();
    }
  }
  const token = req.query.token || req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ message: 'Authentication required' });
  const decoded = verifyAccessToken(token);
  if (!decoded) return res.status(401).json({ message: 'Invalid or expired token' });
  req.user = decoded;
  next();
}

router.get('/apps/:repoName/logs', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName } = req.params;
  if (!validateRepoName(repoName)) return res.status(400).json({ message: 'Invalid repository name' });
  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });

  try {
    const logs = runtimeLogService.getRecentLogs(repoName, req.query.tail);
    res.json({ repo_name: repoName, logs });
  } catch {
    res.status(500).json({ message: 'Failed to read runtime logs' });
  }
});

router.get('/apps/:repoName/logs/stream', authSSE, (req, res) => {
  const { repoName } = req.params;
  if (!validateRepoName(repoName)) return res.status(400).json({ message: 'Invalid repository name' });
  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });

  runtimeLogService.streamLogs(repoName, res, req.query.tail);
});

router.get('/apps/:repoName/autopsies', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName } = req.params;
  if (!validateRepoName(repoName)) return res.status(400).json({ message: 'Invalid repository name' });
  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });

  try {
    res.json(flightRecorder.listAutopsies(repoName));
  } catch {
    res.status(500).json({ message: 'Failed to list autopsies' });
  }
});

router.get('/autopsies/:id', authMiddleware, apiRateLimiter, (req, res) => {
  const { id } = req.params;
  if (!validateDeploymentId(id)) return res.status(400).json({ message: 'Invalid autopsy ID' });

  const autopsy = flightRecorder.getAutopsy(id);
  if (!autopsy || !requireAppOwnership(autopsy.repo_name, req.user.id)) {
    return res.status(404).json({ message: 'Autopsy not found' });
  }
  res.json(autopsy);
});

router.post('/autopsies/:id/explain', authMiddleware, apiRateLimiter, async (req, res) => {
  const { id } = req.params;
  if (!validateDeploymentId(id)) return res.status(400).json({ message: 'Invalid autopsy ID' });

  const autopsy = flightRecorder.getAutopsy(id);
  if (!autopsy || !requireAppOwnership(autopsy.repo_name, req.user.id)) {
    return res.status(404).json({ message: 'Autopsy not found' });
  }
  const summary = await flightRecorder.explainWithAI(autopsy);
  if (!summary) return res.json({ status: 'unavailable', ai_root_cause: autopsy.ai_root_cause });
  const updated = flightRecorder.updateAutopsy(id, { ai_root_cause: summary });
  res.json({ status: 'ok', ai_root_cause: updated.ai_root_cause, note: 'AI-generated, please verify' });
});

router.post('/apps/:repoName/crashes', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName } = req.params;
  if (!validateRepoName(repoName)) return res.status(400).json({ message: 'Invalid repository name' });
  if (!requireAppOwnership(repoName, req.user.id)) return res.status(404).json({ message: 'App not found' });

  const body = req.body || {};
  if (body.deployment_id && !validateDeploymentId(body.deployment_id)) {
    return res.status(400).json({ message: 'Invalid deployment ID' });
  }

  let crashInfo = null;
  if (body.reason) {
    crashInfo = {
      reason: body.reason,
      exit_code: body.exit_code ?? null,
      oom_killed: Boolean(body.oom_killed),
      drill: Boolean(body.drill),
      recovered: Boolean(body.recovered),   // already restarted by Docker and running: record it, do not roll back
    };
  } else {
    crashInfo = flightRecorder.detectCrash(repoName, { healthFailed: Boolean(body.health_failed) });
    if (crashInfo && body.drill) crashInfo.drill = true;
  }

  if (!crashInfo) return res.json({ detected: false });

  try {
    const autopsy = flightRecorder.handleCrash(repoName, body.deployment_id || null, crashInfo);
    res.status(201).json(autopsy);
  } catch {
    res.status(500).json({ message: 'Failed to handle crash' });
  }
});

module.exports = router;
