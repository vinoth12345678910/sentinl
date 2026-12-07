// Roles, permissions and who may reach which app (docs/ROADMAP_ROUND2.md, MVP item 1).
//
// Three roles (Admin is folded into Owner for the MVP):
//   owner      everything, on every app
//   developer  view, deploy, roll back, edit env vars, manage settings: on apps they created or were granted;
//              full control (quarantine, chaos, delete) only on apps they CREATED
//   viewer     read-only on apps they were granted; never sees environment variable values
//
// "Reach" is separate from "permission": an app is reachable by an owner, by the user who created it
// (app_configs.user_id) and by users with an app_access grant. No reach -> the app does not exist for you (404).

const { getDb } = require('../db');

const ROLES = ['owner', 'developer', 'viewer'];

// Every permission the policy table can ask for.
const ALL_PERMISSIONS = [
  'app.view',       // see an app, its deployments, versions, logs, autopsies, status
  'app.create',     // import / create apps and projects
  'app.deploy',     // deploy previews, run pre-flight, ask for an AI explanation
  'app.deploy.production', // deploy / roll back / promote production, approve production requests (owners only)
  'app.env.read',   // read environment variable names and values
  'app.env.write',  // change environment variables
  'app.manage',     // app settings, domains, previews, alert settings
  'app.admin',      // delete the app, quarantine, chaos drill, report crashes
  'members.manage', // members, roles, invites, who can reach which app, teams
  'trail.view',     // audit log / activity trail
  'node.view',      // server-wide views (all containers)
  'keys.manage',    // key manager: see key versions, rotate the master key
  'settings.manage', // server-wide settings: base domain, Cloudflare connection (owners only)
];

const ROLE_PERMISSIONS = {
  owner: ALL_PERMISSIONS.slice(),
  developer: ['app.view', 'app.create', 'app.deploy', 'app.env.read', 'app.env.write', 'app.manage'],
  viewer: ['app.view'],
};

// A developer is the owner of the apps they create and keeps full control of them.
const CREATOR_PERMISSIONS = ['app.admin'];

/** Map any stored role value to one of the three roles. Unknown values get the least privilege. */
function normalizeRole(raw) {
  const r = String(raw || '').toLowerCase();
  if (r === 'owner' || r === 'admin') return 'owner';
  if (r === 'developer' || r === 'member') return 'developer';
  return 'viewer';
}

function orgId() {
  const row = getDb().prepare('SELECT id FROM organizations ORDER BY id LIMIT 1').get();
  return row ? row.id : 1;
}

function getOrg() {
  return getDb().prepare('SELECT id, name, created_at FROM organizations ORDER BY id LIMIT 1').get() || { id: 1, name: 'My Organization' };
}

/** Fresh user record from the database (the token's role claim is never trusted). */
function loadUser(id) {
  const row = getDb().prepare('SELECT id, username, role FROM users WHERE id = ?').get(id);
  if (!row) return null;
  return { id: row.id, username: row.username, role: normalizeRole(row.role), org_id: orgId() };
}

function isAdminKeyUser(user) {
  return user && user.id === 0;
}

function appRow(repoName) {
  return getDb().prepare('SELECT repo_name, user_id FROM app_configs WHERE repo_name = ?').get(repoName);
}

function appExists(repoName) {
  return !!appRow(repoName);
}

function isCreator(user, repoName) {
  const row = appRow(repoName);
  return !!row && row.user_id != null && row.user_id === user.id;
}

function hasGrant(user, repoName) {
  return !!getDb().prepare('SELECT 1 FROM app_access WHERE repo_name = ? AND user_id = ?').get(repoName, user.id);
}

/** Can this user reach (see at all) this app? */
function hasAppAccess(user, repoName) {
  if (!user || !appExists(repoName)) return false;
  if (isAdminKeyUser(user) || user.role === 'owner') return true;
  return isCreator(user, repoName) || hasGrant(user, repoName);
}

/** Same, from a user id (used by the older route files that only have req.user.id). */
function hasAppAccessById(userId, repoName) {
  if (userId === 0) return true; // admin API key
  const user = loadUser(userId);
  return hasAppAccess(user, repoName);
}

function rolePermissions(role) {
  return ROLE_PERMISSIONS[normalizeRole(role)] || [];
}

/** Permissions this user really has on one app (role permissions plus creator rights). */
function effectivePermissions(user, repoName) {
  const base = new Set(rolePermissions(user.role));
  if (repoName && user.role !== 'viewer' && isCreator(user, repoName)) CREATOR_PERMISSIONS.forEach((p) => base.add(p));
  return Array.from(base);
}

/**
 * The single decision. Returns { allowed, status, reason }.
 *  - With an app: no reach -> 404 (the app is hidden), no permission -> 403.
 *  - Without an app: role permission only.
 */
function check(user, permission, repoName) {
  if (!user) return { allowed: false, status: 401, reason: 'Authentication required' };
  if (isAdminKeyUser(user)) return { allowed: true, status: 200 };
  if (repoName) {
    if (!hasAppAccess(user, repoName)) return { allowed: false, status: 404, reason: 'App not found' };
    if (!effectivePermissions(user, repoName).includes(permission)) {
      return { allowed: false, status: 403, reason: `Your role (${user.role}) cannot do this` };
    }
    return { allowed: true, status: 200 };
  }
  if (!rolePermissions(user.role).includes(permission)) {
    return { allowed: false, status: 403, reason: `Your role (${user.role}) cannot do this` };
  }
  return { allowed: true, status: 200 };
}

function can(user, permission, repoName) {
  return check(user, permission, repoName).allowed;
}

/** Names of the apps this user may see. */
function listAccessibleApps(user) {
  const db = getDb();
  if (isAdminKeyUser(user) || (user && user.role === 'owner')) {
    return db.prepare('SELECT repo_name FROM app_configs ORDER BY repo_name').all().map((r) => r.repo_name);
  }
  if (!user) return [];
  return db.prepare(`
    SELECT repo_name FROM app_configs WHERE user_id = ?
    UNION
    SELECT repo_name FROM app_access WHERE user_id = ? AND repo_name IN (SELECT repo_name FROM app_configs)
    ORDER BY repo_name
  `).all(user.id, user.id).map((r) => r.repo_name);
}

/** What the frontend needs to hide buttons: role, role permissions and per-app permissions. */
function describeUser(user) {
  const apps = {};
  for (const name of listAccessibleApps(user)) apps[name] = effectivePermissions(user, name);
  return {
    org: getOrg(),
    user: { id: user.id, username: user.username, role: user.role },
    permissions: rolePermissions(user.role),
    apps,
  };
}

function ownerCount() {
  return getDb().prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'owner'").get().c;
}

module.exports = {
  ROLES, ALL_PERMISSIONS, ROLE_PERMISSIONS,
  normalizeRole, orgId, getOrg, loadUser,
  appExists, isCreator, hasGrant, hasAppAccess, hasAppAccessById,
  rolePermissions, effectivePermissions, check, can,
  listAccessibleApps, describeUser, ownerCount,
};
