const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const requireRole = require('../middleware/requireRole');
const { getDb } = require('../db');
const auditLogService = require('../services/auditLogService');
const { apiRateLimiter } = require('../middleware/rateLimiter');
const { cleanName, cleanDescription } = require('../middleware/validateInput');

const router = express.Router();

// A database error must never reach the caller as text (it names tables and columns). A taken name is the caller's
// mistake (409); anything else is ours (500, generic; the details stay in the server log).
function fail(res, err) {
  if (/UNIQUE constraint failed/i.test(String(err && err.message))) return res.status(409).json({ message: 'Team already exists' });
  console.error('team route error:', err);
  return res.status(500).json({ message: 'Internal server error' });
}

router.post('/teams', authMiddleware, requireRole('admin'), apiRateLimiter, (req, res) => {
  try {
    const n = cleanName(req.body && req.body.name, 'Team name');
    if (!n.ok) return res.status(400).json({ message: n.message });
    const d = cleanDescription(req.body.description, 'Team description');
    if (!d.ok) return res.status(400).json({ message: d.message });
    const name = n.value;
    const description = d.value;
    const db = getDb();
    const existing = db.prepare('SELECT id FROM teams WHERE name = ?').get(name);
    if (existing) return res.status(409).json({ message: 'Team already exists' });
    const result = db.prepare('INSERT INTO teams (name, description) VALUES (?, ?)').run(name, description || null);
    const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(result.lastInsertRowid);
    auditLogService.log(req.user, 'team.create', 'team', team.id, { name });
    res.status(201).json(team);
  } catch (err) {
    fail(res, err);
  }
});

// Owners (and the admin API key) see every team. Everyone else sees only the teams they belong to: a team lists people's
// emails and projects, which other roles have no business reading (a viewer could otherwise read all of it).
function seesAllTeams(user) {
  return user.id === 0 || require('../services/accessService').normalizeRole(user.role) === 'owner';
}

router.get('/teams', authMiddleware, apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const all = seesAllTeams(req.user);
    const teams = db.prepare(`
      SELECT t.*, COUNT(tm.id) as member_count
      FROM teams t
      LEFT JOIN team_members tm ON tm.team_id = t.id
      ${all ? '' : 'WHERE t.id IN (SELECT team_id FROM team_members WHERE user_id = ?)'}
      GROUP BY t.id
      ORDER BY t.name
    `).all(...(all ? [] : [req.user.id]));
    res.json(teams);
  } catch (err) {
    fail(res, err);
  }
});

router.get('/teams/:id', authMiddleware, apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id);
    const all = seesAllTeams(req.user);
    // A team you are not in looks the same as a team that does not exist.
    if (!team || (!all && !db.prepare('SELECT 1 FROM team_members WHERE team_id = ? AND user_id = ?').get(team.id, req.user.id))) {
      return res.status(404).json({ message: 'Team not found' });
    }

    team.members = db.prepare(`
      SELECT u.id, u.username, u.email, u.role, tm.role as team_role
      FROM team_members tm
      JOIN users u ON u.id = tm.user_id
      WHERE tm.team_id = ?
    `).all(req.params.id);

    // Inside a team a member sees the people, but only the projects they own themselves (as GET /projects/:id does).
    team.projects = db.prepare(`
      SELECT p.* FROM team_projects tp
      JOIN projects p ON p.id = tp.project_id
      WHERE tp.team_id = ? ${all ? '' : 'AND p.user_id = ?'}
    `).all(...(all ? [req.params.id] : [req.params.id, req.user.id]));

    res.json(team);
  } catch (err) {
    fail(res, err);
  }
});

router.patch('/teams/:id', authMiddleware, requireRole('admin'), apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id);
    if (!team) return res.status(404).json({ message: 'Team not found' });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const updates = {};
    if (body.name !== undefined) {
      const n = cleanName(body.name, 'Team name');
      if (!n.ok) return res.status(400).json({ message: n.message });
      updates.name = n.value;
    }
    if (body.description !== undefined) {
      const d = cleanDescription(body.description, 'Team description');
      if (!d.ok) return res.status(400).json({ message: d.message });
      updates.description = d.value;
    }
    if (Object.keys(updates).length === 0) return res.json(team);
    updates.updated_at = new Date().toISOString();
    const sets = Object.keys(updates).map(k => `${k} = ?`).join(', ');
    db.prepare(`UPDATE teams SET ${sets} WHERE id = ?`).run(...Object.values(updates), req.params.id);
    const updated = db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id);
    auditLogService.log(req.user, 'team.update', 'team', team.id, { updates });
    res.json(updated);
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/teams/:id', authMiddleware, requireRole('admin'), apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id);
    if (!team) return res.status(404).json({ message: 'Team not found' });
    db.prepare('DELETE FROM teams WHERE id = ?').run(req.params.id);
    auditLogService.log(req.user, 'team.delete', 'team', team.id, { name: team.name });
    res.json({ message: 'Team deleted' });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/teams/:id/members', authMiddleware, requireRole('admin'), apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id);
    if (!team) return res.status(404).json({ message: 'Team not found' });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    let { user_id, username, role } = body;
    if (!user_id && !username) return res.status(400).json({ message: 'user_id or username is required' });
    let user;
    if (user_id !== undefined && user_id !== null) {
      if (!/^\d+$/.test(String(user_id))) return res.status(400).json({ message: 'Invalid user_id' });
      user = db.prepare('SELECT id, username FROM users WHERE id = ?').get(Number(user_id));
    } else {
      if (typeof username !== 'string' || !username.trim()) return res.status(400).json({ message: 'Invalid username' });
      user = db.prepare('SELECT id, username FROM users WHERE username = ?').get(username.trim());
      user_id = user ? user.id : null;
    }
    if (!user) return res.status(404).json({ message: 'User not found' });
    const teamRole = typeof role === 'string' && role.trim() ? role.trim().slice(0, 32) : 'member';
    db.prepare('INSERT OR IGNORE INTO team_members (team_id, user_id, role) VALUES (?, ?, ?)').run(req.params.id, user_id, teamRole);
    auditLogService.log(req.user, 'team.add_member', 'team', team.id, { user_id, username: user.username });
    res.status(201).json({ message: 'Member added' });
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/teams/:id/members/:userId', authMiddleware, requireRole('admin'), apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const resDel = db.prepare('DELETE FROM team_members WHERE team_id = ? AND user_id = ?').run(req.params.id, req.params.userId);
    if (resDel.changes === 0) return res.status(404).json({ message: 'Team member not found' });
    auditLogService.log(req.user, 'team.remove_member', 'team', req.params.id, { user_id: req.params.userId });
    res.json({ message: 'Member removed' });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/teams/:id/projects', authMiddleware, requireRole('admin'), apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(req.params.id);
    if (!team) return res.status(404).json({ message: 'Team not found' });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const { project_id } = body;
    if (!/^\d+$/.test(String(project_id || ''))) return res.status(400).json({ message: 'project_id is required' });
    const project = db.prepare('SELECT id, name FROM projects WHERE id = ?').get(Number(project_id));
    if (!project) return res.status(404).json({ message: 'Project not found' });
    db.prepare('INSERT OR IGNORE INTO team_projects (team_id, project_id) VALUES (?, ?)').run(req.params.id, project_id);
    auditLogService.log(req.user, 'team.add_project', 'team', team.id, { project_id, project_name: project.name });
    res.status(201).json({ message: 'Project added' });
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/teams/:id/projects/:projectId', authMiddleware, requireRole('admin'), apiRateLimiter, (req, res) => {
  try {
    const db = getDb();
    const resDel = db.prepare('DELETE FROM team_projects WHERE team_id = ? AND project_id = ?').run(req.params.id, req.params.projectId);
    if (resDel.changes === 0) return res.status(404).json({ message: 'Team project not found' });
    auditLogService.log(req.user, 'team.remove_project', 'team', req.params.id, { project_id: req.params.projectId });
    res.json({ message: 'Project removed' });
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;
