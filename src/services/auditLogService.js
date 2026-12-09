const { getDb } = require('../db');

function sqlNow() {
  return new Date().toISOString().slice(0, 19).replace('T', ' '); // same format as datetime('now')
}

function insertPlain(db, entry) {
  db.prepare(`
    INSERT INTO audit_log (user_id, username, action, resource_type, resource_id, details, ip_address)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(entry.user_id, entry.username, entry.action, entry.resource_type, entry.resource_id, entry.details, entry.ip_address);
}

// AUDIT_CHAIN=1: store a hash chained to the previous row. Fails open to a plain insert so an audit
// problem never breaks the request that is being audited.
function insertChained(db, entry) {
  const auditChain = require('./auditChain');
  db.transaction(() => {
    // First chained row: chain the rows that already exist so the chain covers the whole table.
    if (!db.prepare('SELECT 1 FROM audit_log WHERE hash IS NOT NULL LIMIT 1').get()) auditChain.migrateExisting();
    entry.created_at = sqlNow();
    auditChain.chainEntry(entry);
    db.prepare(`
      INSERT INTO audit_log (user_id, username, action, resource_type, resource_id, details, ip_address, created_at, prev_hash, hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(entry.user_id, entry.username, entry.action, entry.resource_type, entry.resource_id, entry.details,
      entry.ip_address, entry.created_at, entry.prev_hash, entry.hash);
  })();
}

// The caller's IP comes from the request being handled (trailService.middleware), so every audit row
// gets one without each route passing it. opts.ip overrides it (null = no IP).
function requestIp(opts) {
  if (opts && opts.ip !== undefined) return opts.ip;
  try { return require('./trailService').currentIp(); } catch { return null; }
}

function log(user, action, resourceType, resourceId, details, opts) {
  try {
    try { require('./trailService').markAudited(); } catch { /* outside a request */ }
    const db = getDb();
    const entry = {
      user_id: user ? user.id : null,
      username: user ? user.username : 'system',
      action,
      resource_type: resourceType || null,
      resource_id: resourceId !== undefined && resourceId !== null ? String(resourceId) : null,
      details: details ? JSON.stringify(details) : null,
      ip_address: requestIp(opts),
    };
    if (process.env.AUDIT_CHAIN === '1') {
      try { insertChained(db, entry); return; } catch (err) {
        console.error(`audit chain error: ${err.message}`);
        const hasChain = db.prepare('SELECT 1 FROM audit_log WHERE hash IS NOT NULL LIMIT 1').get();
        if (hasChain) return;
      }
    }
    insertPlain(db, entry);
  } catch {}
}

function list(options) {
  const db = getDb();
  const { limit, offset, userId, action, resourceType } = options || {};
  let sql = 'SELECT * FROM audit_log WHERE 1=1';
  const params = [];

  if (userId) { sql += ' AND user_id = ?'; params.push(userId); }
  if (action) { sql += ' AND action = ?'; params.push(action); }
  if (resourceType) { sql += ' AND resource_type = ?'; params.push(resourceType); }

  const rawLimit = Number.isFinite(Number(limit)) ? parseInt(limit, 10) : 100;
  const rawOffset = Number.isFinite(Number(offset)) ? parseInt(offset, 10) : 0;
  sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
  params.push(Math.min(Math.max(rawLimit, 1), 500), Math.max(rawOffset, 0));

  const rows = db.prepare(sql).all(...params);
  return rows.map(r => {
    let parsed = null;
    if (r.details) {
      try { parsed = JSON.parse(r.details); } catch { parsed = { raw: r.details }; }
    }
    return { ...r, details: parsed };
  });
}

function getStats() {
  const db = getDb();
  const total = db.prepare('SELECT COUNT(*) as count FROM audit_log').get()?.count || 0;
  const last24h = db.prepare("SELECT COUNT(*) as count FROM audit_log WHERE created_at >= datetime('now', '-1 day')").get()?.count || 0;
  const actions = db.prepare('SELECT action, COUNT(*) as count FROM audit_log GROUP BY action ORDER BY count DESC LIMIT 10').all();
  return { total, last24h, actions };
}

module.exports = { log, list, getStats };
