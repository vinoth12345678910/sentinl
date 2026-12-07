// Server-wide settings kept in the database (table `settings`), changeable from the dashboard, CLI or API.
//
//   get / set / del        plain values (the base domain, routing mode, ...)
//   getSecret / setSecret  secrets (Cloudflare API token, tunnel token): stored envelope-encrypted, never returned by
//                          the API
//   baseDomain()           the domain apps get subdomains of: BASE_DOMAIN from the environment wins, otherwise the
//                          saved one, otherwise "" (no domain: apps are reached by port or a quick tunnel)

const { getDb } = require('../db');
const { encrypt, decrypt } = require('./encryption');

function get(key, fallback = null) {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

function set(key, value) {
  getDb().prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(key, String(value));
}

function del(key) {
  getDb().prepare('DELETE FROM settings WHERE key = ?').run(key);
}

function getJson(key, fallback = null) {
  try { const v = get(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
}

function setJson(key, value) { set(key, JSON.stringify(value)); }

function setSecret(key, plain) { set(key, encrypt(String(plain))); }

function getSecret(key) {
  const v = get(key);
  if (!v) return null;
  try { return decrypt(v); } catch { return null; }
}

/** A hostname: letters, digits, dashes and dots, at least one dot, no wildcard. Lower-cased. null if invalid. */
function cleanDomain(raw) {
  const d = String(raw || '').trim().toLowerCase().replace(/\.$/, '');
  if (d.length > 253) return null;
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d) ? d : null;
}

/** The domain apps get subdomains of ("" when none is set). */
function baseDomain() {
  const fromEnv = cleanDomain(process.env.BASE_DOMAIN);
  if (fromEnv) return fromEnv;
  return cleanDomain(get('base_domain')) || '';
}

module.exports = { get, set, del, getJson, setJson, getSecret, setSecret, cleanDomain, baseDomain };
