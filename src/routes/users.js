const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const requireRole = require('../middleware/requireRole');
const { getDb } = require('../db');
const accessService = require('../services/accessService');
const auditLogService = require('../services/auditLogService');
const { apiRateLimiter } = require('../middleware/rateLimiter');

const router = express.Router();

router.get('/users', authMiddleware, requireRole('admin'), apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const users = db.prepare('SELECT id, username, email, role, created_at, updated_at FROM users ORDER BY username').all()
      .map((u) => ({ ...u, role: accessService.normalizeRole(u.role) }));
    res.json(users);
  } catch (err) {
    console.error('List users error:', err);
    res.status(500).json({ message: 'Failed to list users' });
  }
});

router.patch('/users/:id', authMiddleware, requireRole('admin'), apiRateLimiter, (req, res) => {
  try {
    if (!/^\d+$/.test(String(req.params.id || ''))) {
      return res.status(400).json({ message: 'Invalid user id' });
    }
    const id = Number(req.params.id);
    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    let { role } = body;
    if (role !== undefined) {
      // Roles are owner / developer / viewer. The old names (admin, member) are still accepted and mapped.
      if (typeof role !== 'string' || !['owner', 'developer', 'viewer', 'admin', 'member'].includes(role)) {
        return res.status(400).json({ message: 'Invalid role' });
      }
      role = accessService.normalizeRole(role);
      if (accessService.normalizeRole(user.role) === 'owner' && role !== 'owner' && accessService.ownerCount() <= 1) {
        return res.status(409).json({ message: 'There must always be at least one owner' });
      }
      db.prepare('UPDATE users SET role = ?, updated_at = datetime(\'now\') WHERE id = ?').run(role, id);
    }
    const updated = db.prepare('SELECT id, username, email, role, created_at, updated_at FROM users WHERE id = ?').get(id);
    updated.role = accessService.normalizeRole(updated.role);
    if (role !== undefined) auditLogService.log(req.user, 'user.update_role', 'user', updated.id, { role });
    res.json(updated);
  } catch (err) {
    console.error('Update user error:', err);
    res.status(500).json({ message: 'Failed to update user' });
  }
});

router.get('/users/me', authMiddleware, apiRateLimiter, (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT id, username, email, role, github_id, github_username, created_at, updated_at FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ message: 'User not found' });
  res.json(user);
});

module.exports = router;
