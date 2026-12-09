const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const requireRole = require('../middleware/requireRole');
const auditLogService = require('../services/auditLogService');
const { apiRateLimiter } = require('../middleware/rateLimiter');

const router = express.Router();

router.get('/audit-log', authMiddleware, requireRole('admin'), apiRateLimiter, (req, res) => {
  try {
    const { limit, offset, user_id, action, resource_type } = req.query;
    const rawLimit = parseInt(limit, 10);
    const rawOffset = parseInt(offset, 10);
    const entries = auditLogService.list({
      limit: Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 500) : 100,
      offset: Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0,
      userId: user_id || null,
      action: action || null,
      resourceType: resource_type || null,
    });
    res.json(entries);
  } catch (err) {
    console.error('Audit log list error:', err);
    res.status(500).json({ message: 'Failed to load audit log' });
  }
});

router.get('/audit-log/stats', authMiddleware, requireRole('admin'), apiRateLimiter, (req, res) => {
  try {
    const stats = auditLogService.getStats();
    res.json(stats);
  } catch (err) {
    console.error('Audit log stats error:', err);
    res.status(500).json({ message: 'Failed to load audit stats' });
  }
});

// Tamper-evident audit log (AUDIT_CHAIN=1). Re-computes the whole hash chain.
// Optional ?head=<hash> is a head hash the admin saved earlier; it also catches deleted newest rows.
router.get('/audit-log/verify', authMiddleware, requireRole('admin'), apiRateLimiter, (req, res) => {
  const auditChain = require('../services/auditChain');
  if (!auditChain.enabled()) return res.json({ enabled: false, message: 'Audit chain is off. Set AUDIT_CHAIN=1 and AUDIT_CHAIN_KEY.' });
  const head = typeof req.query.head === 'string' && /^[a-f0-9]{64}$/.test(req.query.head) ? req.query.head : undefined;
  try {
    res.json({ enabled: true, ...auditChain.verifyChain(head) });
  } catch (err) {
    console.error('Audit chain verify error:', err);
    res.status(500).json({ enabled: true, message: 'Audit chain verification failed' });
  }
});

module.exports = router;
