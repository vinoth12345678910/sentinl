// Encryption for stored secrets (environment variables, GitHub tokens): a small software KMS.
// docs/ROADMAP_ROUND2.md, step 1 (key manager) and MVP item 4 (key fix).
//
// Envelope encryption
//   Every secret gets its OWN random data key (DEK). The secret is encrypted with the DEK (AES-256-GCM), and the DEK
//   is encrypted ("wrapped") with a master key (KEK). Stored form:
//
//     ek1:<kek version>:<wrapped DEK, hex>:<iv, hex>:<tag, hex>:<ciphertext, hex>
//
//   Rotating the master key only re-wraps the small DEKs; the secrets themselves are not re-encrypted.
//
// The keyring (master keys, with versions)
//   <DATA_PATH>/keyring.json, or ENCRYPTION_KEYRING_FILE. Mode 600, never in git or in a release tar.
//   { active: 2, keys: [{ v: 1, hex, created_at, retired_at, origin }, { v: 2, ... }] }
//   Created on the first start. Its version 1 is the key the app used before the keyring existed, so old secrets
//   still decrypt:
//     ENCRYPTION_KEY set     -> v1 is that key (first 32 characters, exactly as before). It is NOT copied to disk;
//                               the variable must stay set while any secret still uses v1.
//     data/master.key exists -> v1 is that key (copied into the keyring).
//     neither                -> v1 is new random bytes.
//   Old-format secrets (iv:tag:ciphertext, no "ek1:" prefix) were encrypted directly with v1.
//
// Never makes a random key per start (the old bug that lost every secret on restart). A keyring that is unreadable or
// malformed stops the start instead of being replaced. Software KMS on one server, not an HSM: whoever has root on
// the server can read the keyring.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const PREFIX = 'ek1';

let ring = null; // { file, active, keys: [{ v, key: Buffer|null, hex, created_at, retired_at, origin }] }
const usage = {}; // { [v]: { encrypt, decrypt, last_used_at } } since this process started

function dataDir() { return process.env.DATA_PATH || path.join(__dirname, '..', '..', 'data'); }
function ringPath() { return process.env.ENCRYPTION_KEYRING_FILE ? path.resolve(process.env.ENCRYPTION_KEYRING_FILE) : path.join(dataDir(), 'keyring.json'); }
function legacyKeyFile() { return process.env.ENCRYPTION_KEY_FILE ? path.resolve(process.env.ENCRYPTION_KEY_FILE) : path.join(dataDir(), 'master.key'); }

function envKey() {
  const raw = process.env.ENCRYPTION_KEY;
  if (!raw) return null;
  if (raw.length < KEY_BYTES) {
    throw new Error(`ENCRYPTION_KEY must be at least ${KEY_BYTES} characters (got ${raw.length}). Or unset it to use the keyring file instead.`);
  }
  // Same derivation as before (first 32 characters as UTF-8 bytes), so secrets saved with it still decrypt.
  const key = Buffer.from(raw.slice(0, KEY_BYTES), 'utf-8').subarray(0, KEY_BYTES);
  if (key.length !== KEY_BYTES) throw new Error(`ENCRYPTION_KEY must give ${KEY_BYTES} bytes`);
  return key;
}

function hexKey(hex, where) {
  if (!/^[a-f0-9]{64}$/i.test(String(hex || '').trim())) {
    throw new Error(`${where} is malformed (expected 64 hex characters). Restore it from a backup; a new key would make stored secrets unreadable.`);
  }
  return Buffer.from(String(hex).trim(), 'hex');
}

function warnIfOpen(file) {
  if (process.platform === 'win32') return;
  try {
    if (fs.statSync(file).mode & 0o077) console.warn(`WARNING: ${file} is readable by other users; run: chmod 600 ${file}`);
  } catch { /* reported by the read itself */ }
}

function writeRing(file, data, { create = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = `${JSON.stringify(data, null, 2)}\n`;
  if (create) {
    fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 }); // never overwrite: if it exists, someone made it first
    return;
  }
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file); // atomic: a crash never leaves half a keyring
}

function serialize(r) {
  return {
    active: r.active,
    keys: r.keys.map((k) => ({ v: k.v, hex: k.origin === 'env' ? null : k.hex, created_at: k.created_at, retired_at: k.retired_at || null, origin: k.origin })),
  };
}

function parseRing(file, text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`Keyring ${file} is not valid JSON. Restore it from a backup.`); }
  if (!data || !Array.isArray(data.keys) || !data.keys.length || !Number.isInteger(data.active)) {
    throw new Error(`Keyring ${file} is malformed. Restore it from a backup.`);
  }
  const keys = data.keys.map((k) => {
    if (!Number.isInteger(k.v) || k.v < 1) throw new Error(`Keyring ${file} has a key without a valid version.`);
    if (k.origin === 'env') {
      const key = envKey();
      if (!key) throw new Error(`Keyring ${file}: key version ${k.v} is ENCRYPTION_KEY, but ENCRYPTION_KEY is not set. Set it again (secrets still use it) or restore the old .env.`);
      return { ...k, key, hex: null };
    }
    return { ...k, key: hexKey(k.hex, `Keyring ${file} (key version ${k.v})`) };
  });
  if (!keys.some((k) => k.v === data.active)) throw new Error(`Keyring ${file}: the active version ${data.active} is missing.`);
  return { file, active: data.active, keys, created: false };
}

function firstKey() {
  const env = envKey();
  if (env) return { key: env, hex: null, origin: 'env' };
  const legacy = legacyKeyFile();
  if (fs.existsSync(legacy)) {
    const key = hexKey(fs.readFileSync(legacy, 'utf8'), `Key file ${legacy}`);
    return { key, hex: key.toString('hex'), origin: 'master.key' };
  }
  const key = crypto.randomBytes(KEY_BYTES);
  return { key, hex: key.toString('hex'), origin: 'generated' };
}

/** Load (and on the first start create) the keyring. Safe to call many times; throws on a bad keyring. */
function loadKeyring() {
  if (ring) return ring;
  const file = ringPath();
  if (fs.existsSync(file)) {
    warnIfOpen(file);
    ring = parseRing(file, fs.readFileSync(file, 'utf8'));
    return ring;
  }
  const first = firstKey();
  const r = { file, active: 1, keys: [{ v: 1, ...first, created_at: new Date().toISOString(), retired_at: null }], created: true };
  try {
    writeRing(file, serialize(r), { create: true });
    ring = r;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    ring = parseRing(file, fs.readFileSync(file, 'utf8')); // another process created it first
  }
  return ring;
}

function keyFor(v) {
  const k = loadKeyring().keys.find((x) => x.v === v);
  if (!k) throw new Error(`Key version ${v} is not in the keyring`);
  return k.key;
}

function touch(v, op) {
  const u = usage[v] || (usage[v] = { encrypt: 0, decrypt: 0, last_used_at: null });
  u[op] += 1;
  u.last_used_at = new Date().toISOString();
}

function gcmEncrypt(key, plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv(ALGORITHM, key, iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { iv, tag: c.getAuthTag(), ct };
}
function gcmDecrypt(key, iv, tag, ct) {
  if (!Buffer.isBuffer(iv) || iv.length !== 12) throw new Error('Invalid IV length');
  if (!Buffer.isBuffer(tag) || tag.length !== 16) throw new Error('Invalid auth tag length');
  const d = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: 16 });
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

function wrapDek(v, dek) {
  const w = gcmEncrypt(keyFor(v), dek);
  return Buffer.concat([w.iv, w.tag, w.ct]).toString('hex');
}
function unwrapDek(v, hex) {
  const b = Buffer.from(hex, 'hex');
  if (b.length !== 12 + 16 + KEY_BYTES) throw new Error('Invalid wrapped data key');
  return gcmDecrypt(keyFor(v), b.subarray(0, 12), b.subarray(12, 28), b.subarray(28));
}

/** Encrypt with a fresh data key, wrapped by the active master key. */
function encrypt(text, { version } = {}) {
  const r = loadKeyring();
  const v = version || r.active;
  const dek = crypto.randomBytes(KEY_BYTES);
  const body = gcmEncrypt(dek, Buffer.from(String(text), 'utf-8'));
  touch(v, 'encrypt');
  return [PREFIX, v, wrapDek(v, dek), body.iv.toString('hex'), body.tag.toString('hex'), body.ct.toString('hex')].join(':');
}

function decryptLegacy(encoded) {
  const parts = encoded.split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted format');
  const iv = Buffer.from(parts[0], 'hex');
  const tag = Buffer.from(parts[1], 'hex');
  if (iv.length !== 12 && iv.length !== 16) throw new Error('Invalid IV length');
  if (tag.length !== 16) throw new Error('Invalid auth tag length');
  const d = crypto.createDecipheriv(ALGORITHM, keyFor(1), iv, { authTagLength: 16 });
  d.setAuthTag(tag);
  let out = d.update(parts[2], 'hex', 'utf-8');
  out += d.final('utf-8');
  touch(1, 'decrypt');
  return out;
}

function decrypt(encoded) {
  const s = String(encoded || '');
  if (!s.startsWith(`${PREFIX}:`)) return decryptLegacy(s);
  const parts = s.split(':');
  if (parts.length !== 6) throw new Error('Invalid encrypted format');
  const v = Number(parts[1]);
  if (!Number.isInteger(v)) throw new Error('Invalid key version');
  const dek = unwrapDek(v, parts[2]);
  const out = gcmDecrypt(dek, Buffer.from(parts[3], 'hex'), Buffer.from(parts[4], 'hex'), Buffer.from(parts[5], 'hex'));
  touch(v, 'decrypt');
  return out.toString('utf-8');
}

/** Which master key a stored value uses: a version number, or 'legacy' (old format, uses version 1). */
function versionOf(encoded) {
  const s = String(encoded || '');
  if (!s.startsWith(`${PREFIX}:`)) return 'legacy';
  const v = Number(s.split(':')[1]);
  return Number.isInteger(v) ? v : 'legacy';
}

/**
 * Re-wrap a stored value under master key `toVersion` (default: the active one). Only the data key is re-wrapped;
 * old-format values are converted to envelope format. Returns the new stored string (unchanged if already there).
 */
function rewrap(encoded, toVersion) {
  const target = toVersion || loadKeyring().active;
  const s = String(encoded || '');
  if (!s.startsWith(`${PREFIX}:`)) return encrypt(decryptLegacy(s), { version: target });
  const parts = s.split(':');
  if (parts.length !== 6) throw new Error('Invalid encrypted format');
  const from = Number(parts[1]);
  if (from === target) return s;
  const dek = unwrapDek(from, parts[2]);
  touch(from, 'decrypt');
  touch(target, 'encrypt');
  parts[1] = String(target);
  parts[2] = wrapDek(target, dek);
  return parts.join(':');
}

/** Add a new master key version and make it active. The old one is kept (retired) until nothing uses it. */
function rotate() {
  const r = loadKeyring();
  const v = Math.max(...r.keys.map((k) => k.v)) + 1;
  const key = crypto.randomBytes(KEY_BYTES);
  const now = new Date().toISOString();
  const next = {
    ...r,
    active: v,
    keys: [...r.keys.map((k) => (k.v === r.active ? { ...k, retired_at: now } : k)), { v, key, hex: key.toString('hex'), created_at: now, retired_at: null, origin: 'rotation' }],
  };
  writeRing(r.file, serialize(next));
  ring = { ...next, created: false };
  return v;
}

/** The keyring without key material, for the Keys page and the startup log. */
function keyringInfo() {
  const r = loadKeyring();
  return {
    file: r.file,
    created: !!r.created,
    active: r.active,
    keys: r.keys.map((k) => ({
      version: k.v, active: k.v === r.active, created_at: k.created_at, retired_at: k.retired_at || null, origin: k.origin,
      uses_since_start: usage[k.v] ? { encrypt: usage[k.v].encrypt, decrypt: usage[k.v].decrypt } : { encrypt: 0, decrypt: 0 },
      last_used_at: usage[k.v] ? usage[k.v].last_used_at : null,
    })),
  };
}

/** Kept for the startup log: where the active key lives. */
function keyInfo() {
  const r = loadKeyring();
  const active = r.keys.find((k) => k.v === r.active);
  return { source: active.origin === 'env' ? 'env' : 'file', file: r.file, created: !!r.created, active: r.active };
}

/** Tests only: forget the loaded keyring and the usage counters. */
function _reset() { ring = null; for (const k of Object.keys(usage)) delete usage[k]; }

module.exports = { encrypt, decrypt, rewrap, versionOf, rotate, loadKeyring, keyringInfo, keyInfo, loadKey: loadKeyring, _reset };
