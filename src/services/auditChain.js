// OWNER: Anand | docs/ADDONS.md §3 — Tamper-evident audit log
// Switch: AUDIT_CHAIN=1, secret key: AUDIT_CHAIN_KEY (server-side only, at least 16 characters).
//
// Each audit row stores hash = HMAC-SHA256(key, prev_hash + canonical(row)). Editing or deleting a row in
// the middle of the chain breaks every hash after it, and verifyChain() reports the first broken id.
//
// Honest limits (also stated in the UI):
//  - Someone with BOTH the database and AUDIT_CHAIN_KEY can rebuild the chain.
//  - Deleting the newest rows cannot be detected from inside the database. Copy `head_hash` somewhere
//    external and pass it to verifyChain(expectedHead) to catch that.
//  - Rows written before the chain was switched on are chained at migration time; their history before
//    that moment cannot be proven.

const crypto = require('crypto');
const { getDb } = require('../db');

const GENESIS = '0'.repeat(64);
const FIELDS = ['user_id', 'username', 'action', 'resource_type', 'resource_id', 'details', 'ip_address', 'created_at'];
const NO_KEY = 'AUDIT_CHAIN_KEY missing or shorter than 16 characters';

function enabled() {
  return process.env.AUDIT_CHAIN === '1';
}

function getKey() {
  const key = process.env.AUDIT_CHAIN_KEY;
  return key && key.length >= 16 ? key : null;
}

/** Canonical form of an audit row: a fixed-order JSON array of its stored column values. */
function canonical(entry) {
  return JSON.stringify(FIELDS.map((f) => (entry[f] === undefined ? null : entry[f])));
}

/** HMAC-SHA256(key, previousHash + canonical JSON of the entry). Returns a hex string. */
function computeEntryHash(previousHash, entry, key) {
  return crypto.createHmac('sha256', key).update(String(previousHash) + canonical(entry)).digest('hex');
}

function lastHash(db) {
  const row = db.prepare('SELECT hash FROM audit_log WHERE hash IS NOT NULL ORDER BY id DESC LIMIT 1').get();
  return row ? row.hash : GENESIS;
}

/**
 * Add `prev_hash` and `hash` to an entry before it is inserted. Returns the entry.
 * The caller must run this and the INSERT in one transaction so two writers cannot fork the chain.
 * Throws if no usable key is configured (the caller fails open to a plain insert).
 */
function chainEntry(entry) {
  const key = getKey();
  if (!key) throw new Error(NO_KEY);
  const db = getDb();
  const prev = lastHash(db);
  entry.prev_hash = prev;
  entry.hash = computeEntryHash(prev, entry, key);
  return entry;
}

/** One-time migration: chain the rows that have no hash yet, oldest first. Returns how many were chained. */
function migrateExisting() {
  const key = getKey();
  if (!key) throw new Error(NO_KEY);
  const db = getDb();
  const rows = db.prepare('SELECT * FROM audit_log WHERE hash IS NULL ORDER BY id ASC').all();
  const update = db.prepare('UPDATE audit_log SET prev_hash = ?, hash = ? WHERE id = ?');
  let count = 0;
  db.transaction(() => {
    let prev = lastHash(db);
    for (const row of rows) {
      const hash = computeEntryHash(prev, row, key);
      update.run(prev, hash, row.id);
      prev = hash;
      count++;
    }
  })();
  return count;
}

/**
 * Re-compute the whole chain and compare.
 * Returns { intact, checked, first_broken_id, reason, head_hash, head_matches }.
 *  - first_broken_id is null when intact.
 *  - head_matches is null unless `expectedHead` was given.
 */
function verifyChain(expectedHead) {
  const key = getKey();
  if (!key) throw new Error(NO_KEY);
  const db = getDb();
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id ASC').all();
  let prev = GENESIS;
  let started = false;
  let checked = 0;
  let head = null;
  const broken = (id, reason) => ({
    intact: false, checked, first_broken_id: id, reason, head_hash: head, head_matches: null,
  });

  for (const row of rows) {
    if (!row.hash) {
      // Unchained rows are only legitimate BEFORE the chain starts.
      if (started) return broken(row.id, 'row without a hash inside the chain (inserted outside Sentinel?)');
      continue;
    }
    started = true;
    if (row.prev_hash !== prev) return broken(row.id, 'previous hash does not match (an earlier entry was removed or changed)');
    const expected = computeEntryHash(prev, row, key);
    const a = Buffer.from(expected);
    const b = Buffer.from(String(row.hash));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return broken(row.id, 'entry contents do not match its hash (entry was altered)');
    prev = row.hash;
    head = row.hash;
    checked++;
  }

  if (rows.length > 0 && checked === 0) {
    return {
      intact: false,
      checked: 0,
      first_broken_id: rows[0].id,
      reason: 'no chained entries found in audit_log',
      head_hash: null,
      head_matches: expectedHead ? false : null,
    };
  }

  const headMatches = expectedHead ? expectedHead === head : null;
  return {
    intact: headMatches !== false,
    checked,
    first_broken_id: null,
    reason: headMatches === false ? 'newest entries are missing: head hash differs from the one you saved' : null,
    head_hash: head,
    head_matches: headMatches,
  };
}

module.exports = { enabled, computeEntryHash, chainEntry, verifyChain, migrateExisting, GENESIS };
