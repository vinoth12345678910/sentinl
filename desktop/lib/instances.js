// The list of Sentinel servers the desktop app knows, kept in one JSON file (mode 600) in the app's data folder.
// No passwords or tokens are stored here: each server is opened in its own browser session, so signing in to one
// server never signs you in to another.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** https://host[:port] only (http only for localhost / private-network addresses). Returns the origin or null. */
function normalizeUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { return null; }
  const local = /^(localhost$|127\.\d{1,3}\.\d{1,3}\.\d{1,3}$|10\.\d{1,3}\.\d{1,3}\.\d{1,3}$|192\.168\.\d{1,3}\.\d{1,3}$|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$|\[::1\]$)/.test(u.hostname) || u.hostname.endsWith('.local');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  if (u.username || u.password) return null;
  return u.origin;
}

function load(file) {
  try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(d.instances) ? d.instances : []; } catch { return []; }
}

function save(file, instances) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ instances }, null, 2), { mode: 0o600 });
}

function add(file, { name, url }) {
  const origin = normalizeUrl(url);
  if (!origin) throw new Error('Enter the address like https://sentinel.example.com (http only works for local addresses)');
  const list = load(file);
  if (list.some((i) => i.url === origin)) throw new Error('That server is already in the list');
  const item = { id: crypto.randomBytes(6).toString('hex'), name: String(name || new URL(origin).hostname).trim().slice(0, 60), url: origin };
  save(file, [...list, item]);
  return item;
}

function remove(file, id) { save(file, load(file).filter((i) => i.id !== id)); }

/** Is a Sentinel server answering at this address? */
async function ping(url, fetchImpl = fetch) {
  try {
    const r = await fetchImpl(`${url}/health`, { signal: AbortSignal.timeout(4000) });
    return r.ok;
  } catch { return false; }
}

module.exports = { normalizeUrl, load, save, add, remove, ping };
