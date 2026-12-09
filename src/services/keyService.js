// Key manager (docs/ROADMAP_ROUND2.md, step 1): what the Keys page shows and the Rotate action.
//
//   list()          master key versions (never the key material), how many stored secrets use each one,
//                   when the active key was made, and whether rotation is due
//   rotate(user)    new master key version -> every stored secret's data key is re-wrapped under it, in one
//                   database transaction; old-format secrets are moved to envelope format on the way
//
// Every rotation is written to the audit log (key.rotate), with the counts.

const fs = require('fs');
const path = require('path');
const config = require('../config');
const { getDb } = require('../db');
const encryption = require('./encryption');
const auditLogService = require('./auditLogService');

const ROTATE_AFTER_DAYS = 90;

// Every database column that holds an encrypted value.
const STORES = [
  { table: 'app_env_vars', column: 'value_encrypted', id: 'id', label: 'environment variables' },
  { table: 'users', column: 'github_token_encrypted', id: 'id', label: 'GitHub tokens' },
  {
    table: 'settings',
    column: 'value',
    id: 'key',
    label: 'server settings secrets',
    where: "key IN ('cloudflare_token', 'cloudflare_tunnel_token', 'central_secret', 'domain_challenge_key')",
  },
];

function rowsOf(db, s) {
  const extra = s.where ? ` AND ${s.where}` : '';
  return db.prepare(`SELECT ${s.id} AS id, ${s.column} AS enc FROM ${s.table} WHERE ${s.column} IS NOT NULL AND ${s.column} != ''${extra}`).all();
}

function tunnelFiles() {
  const base = config.REPOS_BASE_PATH;
  if (!base || !fs.existsSync(base)) return [];
  const out = [];
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(base, entry.name, 'tunnel.json');
    if (fs.existsSync(file)) out.push({ repo: entry.name, file });
  }
  return out;
}

/** How many stored secrets use each key version ('legacy' = old format, encrypted directly with version 1). */
function countByVersion(db) {
  const counts = {};
  let total = 0;
  for (const s of STORES) {
    for (const r of rowsOf(db, s)) {
      const v = encryption.versionOf(r.enc);
      counts[v] = (counts[v] || 0) + 1;
      total += 1;
    }
  }
  for (const t of tunnelFiles()) {
    try {
      const data = JSON.parse(fs.readFileSync(t.file, 'utf8'));
      if (data && data.token_encrypted) {
        const v = encryption.versionOf(data.token_encrypted);
        counts[v] = (counts[v] || 0) + 1;
        total += 1;
      }
    } catch { /* ignore unreadable tunnel file */ }
  }
  return { counts, total };
}

function daysSince(iso) {
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? Math.floor((Date.now() - t) / 86400000) : null;
}

function list() {
  const info = encryption.keyringInfo();
  const { counts, total } = countByVersion(getDb());
  const keys = info.keys.map((k) => ({
    ...k,
    secrets: (counts[k.version] || 0) + (k.version === 1 ? counts.legacy || 0 : 0),
  })).sort((a, b) => b.version - a.version);
  const active = keys.find((k) => k.active);
  const age = daysSince(active.created_at);
  return {
    active_version: info.active,
    active_age_days: age,
    rotate_after_days: ROTATE_AFTER_DAYS,
    rotation_due: age !== null && age >= ROTATE_AFTER_DAYS,
    secrets_total: total,
    legacy_secrets: counts.legacy || 0,
    env_key_still_needed: keys.some((k) => k.origin === 'env' && k.secrets > 0),
    keys,
    note: 'Software key manager on one server (not an HSM): whoever has root on the server can read the keyring file.',
  };
}

/** Rotate the master key and re-wrap every stored secret. Returns a summary. */
function rotate(user) {
  const db = getDb();
  const from = encryption.keyringInfo().active;
  const to = encryption.rotate();
  let rewrapped = 0;
  let migrated = 0;
  const failed = [];
  const tx = db.transaction(() => {
    for (const s of STORES) {
      const update = db.prepare(`UPDATE ${s.table} SET ${s.column} = ? WHERE ${s.id} = ?`);
      for (const r of rowsOf(db, s)) {
        try {
          const was = encryption.versionOf(r.enc);
          const next = encryption.rewrap(r.enc, to);
          if (next !== r.enc) {
            update.run(next, r.id);
            if (was === 'legacy') migrated += 1; else rewrapped += 1;
          }
        } catch (err) {
          failed.push({ store: s.label, id: r.id }); // undecryptable already; left as it is
        }
      }
    }
  });
  tx();
  for (const t of tunnelFiles()) {
    try {
      const data = JSON.parse(fs.readFileSync(t.file, 'utf8'));
      if (!data || !data.token_encrypted) continue;
      const was = encryption.versionOf(data.token_encrypted);
      const next = encryption.rewrap(data.token_encrypted, to);
      if (next !== data.token_encrypted) {
        data.token_encrypted = next;
        const tmp = `${t.file}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
        fs.renameSync(tmp, t.file);
        if (was === 'legacy') migrated += 1; else rewrapped += 1;
      }
    } catch {
      failed.push({ store: 'tunnel tokens', id: t.repo });
    }
  }
  const summary = { from_version: from, to_version: to, rewrapped, migrated, failed: failed.length };
  try { auditLogService.log(user || null, 'key.rotate', 'key', String(to), summary); } catch { /* never break the rotation */ }
  return summary;
}

module.exports = { list, rotate, ROTATE_AFTER_DAYS, STORES };
