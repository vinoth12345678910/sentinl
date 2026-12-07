// Invite links and the sign-up rule (docs/ROADMAP_ROUND2.md, MVP item 1).
//
// Sign-up rule:
//   - the very first user becomes the Owner
//   - after that, only someone holding a valid invite link can sign up, and they get the role the invite carries
//   - OPEN_SIGNUP=1 restores self sign-up (as Viewer) for installs that want it
//
// An invite link is shown ONCE when it is created: only a SHA-256 hash of the token is stored, so a copy of the
// database cannot be used to sign up. Invites are single-use, expire (default 72 hours, at most 30 days) and can
// be revoked. There is no email server: the owner copies the link and sends it.

const crypto = require('crypto');
const { getDb } = require('../db');
const accessService = require('./accessService');
const { validateRepoName } = require('../middleware/validateInput');

const DEFAULT_TTL_HOURS = 72;
const MAX_TTL_HOURS = 24 * 30;

class InviteError extends Error {
  constructor(message) { super(message); this.name = 'InviteError'; }
}

const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

function nowSql() { return sqlTime(Date.now()); }

/**
 * Create an invite. Returns { id, token, role, apps, expires_at }. The token is only available here.
 * `apps` are app names the new member can reach from day one (ignored for owners, who reach everything).
 */
function createInvite({ role, apps = [], note = '', ttlHours = DEFAULT_TTL_HOURS, createdBy = null }) {
  const normalized = accessService.normalizeRole(role);
  if (!accessService.ROLES.includes(normalized) || !['owner', 'developer', 'viewer'].includes(String(role).toLowerCase())) {
    throw new InviteError('role must be owner, developer or viewer');
  }
  const hours = Number(ttlHours);
  if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_TTL_HOURS) throw new InviteError(`expires_in_hours must be between 1 and ${MAX_TTL_HOURS}`);
  if (!Array.isArray(apps) || apps.length > 100) throw new InviteError('apps must be a list');
  const wanted = Array.from(new Set(apps.map(String)));
  for (const a of wanted) {
    if (!validateRepoName(a) || !accessService.appExists(a)) throw new InviteError(`Unknown app: ${String(a).slice(0, 60)}`);
  }
  const cleanNote = String(note || '').replace(/[\r\n]+/g, ' ').slice(0, 120);

  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = sqlTime(Date.now() + hours * 3600 * 1000);
  const info = getDb().prepare(
    'INSERT INTO invites (token_hash, role, apps, note, created_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(hashToken(token), normalized, JSON.stringify(wanted), cleanNote, createdBy, expiresAt);
  require('./teamService').ensureTeam(); // inviting someone makes this a team (production needs an owner's approval)
  return { id: Number(info.lastInsertRowid), token, role: normalized, apps: wanted, note: cleanNote, expires_at: expiresAt };
}

/** The invite row for a token if it can still be used, otherwise null. */
function findValidInvite(token) {
  if (typeof token !== 'string' || token.length < 16 || token.length > 200) return null;
  const row = getDb().prepare('SELECT * FROM invites WHERE token_hash = ?').get(hashToken(token));
  if (!row || row.used_at || row.revoked_at || row.expires_at <= nowSql()) return null;
  return row;
}

/** Public description of an invite (what the sign-up page shows). */
function describeInvite(token) {
  const row = findValidInvite(token);
  if (!row) return null;
  return { role: row.role, org_name: accessService.getOrg().name, expires_at: row.expires_at, apps: JSON.parse(row.apps || '[]').length };
}

function userCount() {
  return getDb().prepare('SELECT COUNT(*) AS c FROM users').get().c;
}

/** Is self sign-up available right now? (the first user, or OPEN_SIGNUP=1) */
function signupStatus() {
  const first = userCount() === 0;
  return { first_user: first, open: first || process.env.OPEN_SIGNUP === '1' };
}

/** Decide whether this sign-up may go ahead and with which role. */
function signupDecision(inviteToken) {
  if (userCount() === 0) return { allowed: true, role: 'owner', invite: null };
  if (inviteToken) {
    const invite = findValidInvite(inviteToken);
    if (!invite) return { allowed: false, message: 'This invite is invalid, already used or has expired. Ask your owner for a new one.' };
    return { allowed: true, role: invite.role, invite };
  }
  if (process.env.OPEN_SIGNUP === '1') return { allowed: true, role: 'viewer', invite: null };
  return { allowed: false, message: 'Sign-up is by invitation. Ask your organization owner for an invite link.' };
}

/**
 * Mark an invite as used by a new user and give them the apps it carries. Call inside the same transaction
 * that creates the user: the UPDATE only succeeds while the invite is unused, so it can never be used twice.
 */
function consumeInvite(db, invite, userId) {
  const changed = db.prepare('UPDATE invites SET used_at = ?, used_by = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL')
    .run(nowSql(), userId, invite.id).changes;
  if (changed !== 1) throw new InviteError('This invite has already been used');
  if (invite.role !== 'owner') {
    const grant = db.prepare('INSERT OR IGNORE INTO app_access (repo_name, user_id, granted_by) VALUES (?, ?, ?)');
    for (const app of JSON.parse(invite.apps || '[]')) {
      if (accessService.appExists(app)) grant.run(app, userId, invite.created_by);
    }
  }
}

function listInvites() {
  const rows = getDb().prepare(`
    SELECT i.id, i.role, i.apps, i.note, i.created_at, i.expires_at, i.used_at, i.revoked_at,
           c.username AS created_by_name, u.username AS used_by_name
    FROM invites i
    LEFT JOIN users c ON c.id = i.created_by
    LEFT JOIN users u ON u.id = i.used_by
    ORDER BY i.id DESC LIMIT 200
  `).all();
  const now = nowSql();
  return rows.map((r) => ({
    id: r.id, role: r.role, apps: JSON.parse(r.apps || '[]'), note: r.note,
    created_at: r.created_at, expires_at: r.expires_at, created_by: r.created_by_name,
    status: r.used_at ? 'used' : r.revoked_at ? 'revoked' : r.expires_at <= now ? 'expired' : 'pending',
    used_by: r.used_by_name || null,
  }));
}

function revokeInvite(id) {
  return getDb().prepare('UPDATE invites SET revoked_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL').run(nowSql(), id).changes === 1;
}

module.exports = {
  InviteError, createInvite, findValidInvite, describeInvite, signupStatus, signupDecision,
  consumeInvite, listInvites, revokeInvite,
};
