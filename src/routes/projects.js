const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const { getDb } = require('../db');
const { apiRateLimiter } = require('../middleware/rateLimiter');
const { cleanName, cleanDescription } = require('../middleware/validateInput');

const router = express.Router();

// A database error must never reach the caller as text (it names tables and columns). A taken name is the caller's
// mistake (409); anything else is ours (500, generic; the details stay in the server log).
function fail(res, err) {
  if (/UNIQUE constraint failed/i.test(String(err && err.message))) return res.status(409).json({ message: 'Project already exists' });
  console.error('project route error:', err);
  return res.status(500).json({ message: 'Internal server error' });
}

router.post('/projects', authMiddleware, apiRateLimiter, (req, res) => {
  try {
    const n = cleanName(req.body && req.body.name, 'Project name');
    if (!n.ok) return res.status(400).json({ message: n.message });
    const d = cleanDescription(req.body.description, 'Project description');
    if (!d.ok) return res.status(400).json({ message: d.message });
    const name = n.value;
    const description = d.value;
    const db = getDb();
    const ownerId = req.user.id === 0 ? null : req.user.id;
    const existing = ownerId !== null ? db.prepare('SELECT id FROM projects WHERE name = ? AND user_id = ?').get(name, ownerId) : null;
    if (existing) {
      return res.status(409).json({ message: 'Project already exists' });
    }
    const result = db.prepare('INSERT INTO projects (name, description, user_id) VALUES (?, ?, ?)').run(name, description || null, ownerId);
    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json(project);
  } catch (err) {
    fail(res, err);
  }
});

router.get('/projects', authMiddleware, apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const projects = db.prepare(`
      SELECT p.*, COUNT(a.id) as app_count
      FROM projects p
      LEFT JOIN app_configs a ON a.project_id = p.id
      WHERE p.user_id = ?
      GROUP BY p.id
      ORDER BY p.name
    `).all(req.user.id);
    res.json(projects);
  } catch (err) {
    fail(res, err);
  }
});

router.get('/projects/:id', authMiddleware, apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const project = db.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!project) return res.status(404).json({ message: 'Project not found' });
    const apps = db.prepare('SELECT * FROM app_configs WHERE project_id = ?').all(req.params.id);
    project.apps = apps;
    res.json(project);
  } catch (err) {
    fail(res, err);
  }
});

router.patch('/projects/:id', authMiddleware, apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const project = db.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!project) return res.status(404).json({ message: 'Project not found' });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const updates = {};
    if (body.name !== undefined) {
      const n = cleanName(body.name, 'Project name');
      if (!n.ok) return res.status(400).json({ message: n.message });
      updates.name = n.value;
    }
    if (body.description !== undefined) {
      const d = cleanDescription(body.description, 'Project description');
      if (!d.ok) return res.status(400).json({ message: d.message });
      updates.description = d.value;
    }
    updates.updated_at = new Date().toISOString();
    const sets = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    db.prepare(`UPDATE projects SET ${sets} WHERE id = ?`).run(...Object.values(updates), req.params.id);
    const updated = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id);
    res.json(updated);
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/projects/:id', authMiddleware, apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const project = db.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!project) return res.status(404).json({ message: 'Project not found' });
    db.prepare('UPDATE app_configs SET project_id = NULL WHERE project_id = ?').run(req.params.id);
    db.prepare('DELETE FROM projects WHERE id = ?').run(req.params.id);
    res.json({ message: 'Project deleted' });
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;
