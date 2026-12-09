// Organization, members, invites and who can reach which app (docs/ROADMAP_ROUND2.md, MVP item 1).
// Which role may call each route is decided in services/policy.js (members.manage = owner).
//
//   GET    /orgs/me                    who am I, my role, my permissions, the apps I can reach (any signed-in user)
//   PATCH  /orgs/me                    rename the organization
//   GET    /members                    everyone, with role and the apps they can reach
//   PATCH  /members/:id                change a role (never leaves the organization without an owner)
//   DELETE /members/:id                remove a member (their apps move to you)
//   GET    /invites                    invite links and their status
//   POST   /invites                    create an invite link { role, apps?, note?, expires_in_hours? }
//   DELETE /invites/:id                revoke an unused invite
//   GET    /invites/:token             PUBLIC: what the sign-up page shows for a link
//   GET    /apps/:repoName/access      who can reach one app
//   PUT    /apps/:repoName/access      set exactly who can reach one app { user_ids: [...] }

const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const { apiRateLimiter } = require('../middleware/rateLimiter');
const { validateRepoName } = require('../middleware/validateInput');
const { getDb } = require('../db');
const accessService = require('../services/accessService');
const teamService = require('../services/teamService');
const inviteService = require('../services/inviteService');
const authService = require('../services/authService');
const auditLogService = require('../services/auditLogService');

const router = express.Router();

const isId = (v) => /^\d{1,9}$/.test(String(v));

// ---- me and the organization ---------------------------------------------------------------------------------

router.get('/orgs/me', authMiddleware, apiRateLimiter, (req, res) => {
  res.json({ ...accessService.describeUser(req.user), mode: teamService.getMode() });
});

router.patch('/orgs/me', authMiddleware, apiRateLimiter, (req, res) => {
  const body = req.body || {};
  if (body.mode !== undefined) {
    if (!teamService.MODES.includes(body.mode)) return res.status(400).json({ message: 'mode must be "solo" or "team"' });
    teamService.setMode(body.mode);
    auditLogService.log(req.user, 'org.mode', 'org', accessService.orgId(), { mode: body.mode });
  }
  if (body.name !== undefined || body.mode === undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80) return res.status(400).json({ message: 'name must be 1 to 80 characters' });
    getDb().prepare('UPDATE organizations SET name = ? WHERE id = ?').run(name, accessService.orgId());
    auditLogService.log(req.user, 'org.rename', 'org', accessService.orgId(), { name });
  }
  res.json({ ...accessService.getOrg(), mode: teamService.getMode() });
});

// ---- members -----------------------------------------------------------------------------------------------------

function appsOf(userId) {
  const db = getDb();
  const owned = db.prepare('SELECT repo_name FROM app_configs WHERE user_id = ?').all(userId).map((r) => r.repo_name);
  const granted = db.prepare('SELECT repo_name FROM app_access WHERE user_id = ?').all(userId).map((r) => r.repo_name);
  return { owned, granted };
}

router.get('/members', authMiddleware, apiRateLimiter, (req, res) => {
  const rows = getDb().prepare('SELECT id, username, email, role, created_at FROM users ORDER BY id').all();
  res.json(rows.map((u) => ({ ...u, role: accessService.normalizeRole(u.role), apps: appsOf(u.id) })));
});

router.patch('/members/:id', authMiddleware, apiRateLimiter, (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ message: 'Invalid member id' });
  const db = getDb();
  const target = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ message: 'Member not found' });

  const wanted = req.body && req.body.role;
  if (!['owner', 'developer', 'viewer'].includes(wanted)) return res.status(400).json({ message: 'role must be owner, developer or viewer' });
  const current = accessService.normalizeRole(target.role);
  if (current === 'owner' && wanted !== 'owner' && accessService.ownerCount() <= 1) {
    return res.status(409).json({ message: 'There must always be at least one owner' });
  }
  db.prepare("UPDATE users SET role = ?, updated_at = datetime('now') WHERE id = ?").run(wanted, target.id);
  auditLogService.log(req.user, 'member.role_change', 'user', target.id, { username: target.username, from: current, to: wanted });
  res.json({ id: target.id, username: target.username, role: wanted });
});

router.delete('/members/:id', authMiddleware, apiRateLimiter, (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ message: 'Invalid member id' });
  const id = Number(req.params.id);
  const db = getDb();
  const target = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ message: 'Member not found' });
  if (req.user.id === id) return res.status(400).json({ message: 'You cannot remove yourself' });
  if (accessService.normalizeRole(target.role) === 'owner' && accessService.ownerCount() <= 1) {
    return res.status(409).json({ message: 'There must always be at least one owner' });
  }

  // Their apps and projects keep running: they move to the owner who removes them (or the first owner for the admin key).
  let heir = req.user.id;
  if (heir === 0) {
    const firstOwner = db.prepare("SELECT id FROM users WHERE role = 'owner' AND id != ? ORDER BY id LIMIT 1").get(id);
    if (!firstOwner) return res.status(409).json({ message: 'There must always be at least one owner' });
    heir = firstOwner.id;
  }
  db.transaction(() => {
    db.prepare('UPDATE app_configs SET user_id = ? WHERE user_id = ?').run(heir, id);
    db.prepare('UPDATE projects SET user_id = ? WHERE user_id = ?').run(heir, id);
    db.prepare('DELETE FROM app_access WHERE user_id = ?').run(id);
    db.prepare("DELETE FROM app_sources WHERE user_id = ? AND kind = 'fork'").run(id);
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
  })();
  authService.revokeAllUserTokens(id);
  auditLogService.log(req.user, 'member.remove', 'user', id, { username: target.username, apps_moved_to: heir });
  res.json({ message: 'Member removed', apps_moved_to: heir });
});

// ---- invites -----------------------------------------------------------------------------------------------------

router.get('/invites', authMiddleware, apiRateLimiter, (req, res) => {
  res.json(inviteService.listInvites());
});

router.post('/invites', authMiddleware, apiRateLimiter, (req, res) => {
  const b = req.body || {};
  try {
    const invite = inviteService.createInvite({
      role: b.role, apps: b.apps || [], note: b.note, ttlHours: b.expires_in_hours === undefined ? undefined : b.expires_in_hours,
      createdBy: req.user.id === 0 ? null : req.user.id,
    });
    auditLogService.log(req.user, 'invite.create', 'invite', invite.id, { role: invite.role, apps: invite.apps.length });
    // The token is shown only now. The sign-up page lives at /invite/<token>.
    res.status(201).json({ id: invite.id, role: invite.role, apps: invite.apps, expires_at: invite.expires_at, token: invite.token, path: `/invite/${invite.token}` });
  } catch (err) {
    if (err instanceof inviteService.InviteError) return res.status(400).json({ message: err.message });
    res.status(500).json({ message: 'Could not create the invite' });
  }
});

router.delete('/invites/:id', authMiddleware, apiRateLimiter, (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ message: 'Invalid invite id' });
  if (!inviteService.revokeInvite(Number(req.params.id))) return res.status(404).json({ message: 'Invite not found or already used' });
  auditLogService.log(req.user, 'invite.revoke', 'invite', req.params.id);
  res.json({ message: 'Invite revoked' });
});

// Public: the link is the credential. Same answer for unknown, used, expired and revoked links.
router.get('/invites/:token', apiRateLimiter, (req, res) => {
  const info = inviteService.describeInvite(req.params.token);
  if (!info) return res.status(404).json({ message: 'This invite is invalid or has expired' });
  res.json(info);
});

// ---- who can reach one app -----------------------------------------------------------------------------------------

router.get('/apps/:repoName/access', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName } = req.params;
  if (!validateRepoName(repoName) || !accessService.appExists(repoName)) return res.status(404).json({ message: 'App not found' });
  const db = getDb();
  const creator = db.prepare('SELECT u.id, u.username FROM app_configs a LEFT JOIN users u ON u.id = a.user_id WHERE a.repo_name = ?').get(repoName);
  const granted = db.prepare(`
    SELECT u.id, u.username, u.role, g.branches FROM app_access g JOIN users u ON u.id = g.user_id WHERE g.repo_name = ? ORDER BY u.username
  `).all(repoName).map((u) => ({
    id: u.id, username: u.username, role: accessService.normalizeRole(u.role),
    branches: u.branches ? JSON.parse(u.branches) : null, // null = any non-production branch
  }));
  res.json({ repo_name: repoName, creator: creator && creator.id ? creator : null, granted });
});

router.put('/apps/:repoName/access', authMiddleware, apiRateLimiter, (req, res) => {
  const { repoName } = req.params;
  if (!validateRepoName(repoName) || !accessService.appExists(repoName)) return res.status(404).json({ message: 'App not found' });
  const ids = req.body && req.body.user_ids;
  if (!Array.isArray(ids) || ids.length > 500 || ids.some((i) => !isId(i))) return res.status(400).json({ message: 'user_ids must be a list of member ids' });

  const db = getDb();
  const wanted = Array.from(new Set(ids.map(Number)));
  const known = new Set(db.prepare('SELECT id FROM users').all().map((r) => r.id));
  const missing = wanted.filter((i) => !known.has(i));
  if (missing.length) return res.status(400).json({ message: `Unknown member id: ${missing[0]}` });

  // Optional branch rules per member: { "<user id>": ["alice/*", "hotfix"] }. Omitted or empty = any non-production branch.
  const rulesIn = req.body.branches && typeof req.body.branches === 'object' && !Array.isArray(req.body.branches) ? req.body.branches : {};
  const rules = {};
  try {
    for (const [uid, list] of Object.entries(rulesIn)) {
      if (!wanted.includes(Number(uid))) return res.status(400).json({ message: `Branch rules given for someone who is not listed: ${String(uid).slice(0, 12)}` });
      const clean = teamService.cleanBranchRules(list);
      if (clean) rules[Number(uid)] = clean;
    }
  } catch (err) { return res.status(400).json({ message: err.message }); }

  db.transaction(() => {
    // Keep the rules of people who stay, unless new rules were sent for them.
    const existingRules = {};
    for (const row of db.prepare('SELECT user_id, branches FROM app_access WHERE repo_name = ?').all(repoName)) existingRules[row.user_id] = row.branches;
    db.prepare('DELETE FROM app_access WHERE repo_name = ?').run(repoName);
    const add = db.prepare('INSERT OR IGNORE INTO app_access (repo_name, user_id, granted_by, branches) VALUES (?, ?, ?, ?)');
    for (const uid of wanted) {
      const json = rulesIn && Object.prototype.hasOwnProperty.call(rulesIn, String(uid))
        ? (rules[uid] ? JSON.stringify(rules[uid]) : null)
        : (existingRules[uid] || null);
      add.run(repoName, uid, req.user.id === 0 ? null : req.user.id, json);
    }
    const forkOwners = db.prepare("SELECT id, user_id FROM app_sources WHERE repo_name = ? AND kind = 'fork' AND user_id IS NOT NULL").all(repoName);
    for (const f of forkOwners) {
      if (!accessService.hasAppAccessById(f.user_id, repoName)) {
        db.prepare('DELETE FROM app_sources WHERE id = ?').run(f.id);
      }
    }
  })();
  auditLogService.log(req.user, 'app.access_set', 'app', repoName, { user_ids: wanted, branches: rules });
  res.json({ repo_name: repoName, user_ids: wanted, branches: rules });
});

module.exports = router;
