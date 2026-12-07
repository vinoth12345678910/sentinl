// Custom domains of an app (the logic is in services/domainService.js).
//
//   GET    /apps/:repoName/domains               automatic address + custom domains, with the DNS proof still to publish
//   POST   /apps/:repoName/domains               { domain } add a custom domain (not routed until verified)
//   POST   /apps/:repoName/domains/:id/verify    check the DNS proof (:id is the domain)
//   DELETE /apps/:repoName/domains/:id           remove it (:id is the domain)

const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const { apiRateLimiter } = require('../middleware/rateLimiter');
const { validateRepoName } = require('../middleware/validateInput');
const accessService = require('../services/accessService');
const domainService = require('../services/domainService');
const auditLogService = require('../services/auditLogService');

const router = express.Router();
const STATUS = { INVALID: 400, CONFLICT: 409, NOT_FOUND: 404, UNVERIFIED: 409 };

function guard(req, res) {
  const { repoName } = req.params;
  if (!validateRepoName(repoName)) { res.status(400).json({ message: 'Invalid repo name' }); return null; }
  if (!accessService.hasAppAccess(req.user, repoName)) { res.status(404).json({ message: 'App not found' }); return null; }
  return repoName;
}
function fail(res, err) {
  if (err instanceof domainService.DomainError) return res.status(STATUS[err.code] || 400).json({ message: err.message });
  return res.status(500).json({ message: 'Domain operation failed' });
}

router.get('/apps/:repoName/domains', authMiddleware, apiRateLimiter, (req, res) => {
  const repoName = guard(req, res); if (!repoName) return;
  try { res.json(domainService.list(repoName)); } catch (err) { fail(res, err); }
});

router.post('/apps/:repoName/domains', authMiddleware, apiRateLimiter, (req, res) => {
  const repoName = guard(req, res); if (!repoName) return;
  try {
    const entry = domainService.add(repoName, req.body && req.body.domain);
    auditLogService.log(req.user, 'domain.add', 'app', repoName, { domain: entry.domain });
    res.status(201).json(entry);
  } catch (err) { fail(res, err); }
});

router.post('/apps/:repoName/domains/:id/verify', authMiddleware, apiRateLimiter, async (req, res) => {
  const repoName = guard(req, res); if (!repoName) return;
  try {
    const entry = await domainService.verify(repoName, req.params.id);
    auditLogService.log(req.user, 'domain.verify', 'app', repoName, { domain: entry.domain });
    res.json(entry);
  } catch (err) { fail(res, err); }
});

router.delete('/apps/:repoName/domains/:id', authMiddleware, apiRateLimiter, (req, res) => {
  const repoName = guard(req, res); if (!repoName) return;
  try {
    domainService.remove(repoName, req.params.id);
    auditLogService.log(req.user, 'domain.remove', 'app', repoName, { domain: req.params.id });
    res.json({ message: 'Domain removed' });
  } catch (err) { fail(res, err); }
});

module.exports = router;
