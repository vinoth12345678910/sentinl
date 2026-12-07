// Short-lived signed tokens between the central account service (control-plane/) and a Sentinel server.
//
//   token = base64url(header) . base64url(payload) . base64url(Ed25519 signature)
//
// The control plane signs; a server verifies with the public key it pinned when it was linked, so a token can only
// come from the control plane that server was linked to. Every token names its audience (the server), a purpose
// (login / link), the state the server generated for this attempt, and expires after a minute.

const crypto = require('crypto');

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const fromB64 = (s) => Buffer.from(String(s), 'base64url');

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

function sign(payload, privateKeyPem) {
  const head = b64(JSON.stringify({ alg: 'EdDSA', typ: 'SNTL' }));
  const body = b64(JSON.stringify(payload));
  const sig = crypto.sign(null, Buffer.from(`${head}.${body}`), crypto.createPrivateKey(privateKeyPem));
  return `${head}.${body}.${b64(sig)}`;
}

/** The payload when the signature is valid, otherwise null. Does not check expiry or audience: see check(). */
function verify(token, publicKeyPem) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const head = JSON.parse(fromB64(parts[0]).toString());
    if (head.alg !== 'EdDSA') return null;
    const ok = crypto.verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), crypto.createPublicKey(publicKeyPem), fromB64(parts[2]));
    return ok ? JSON.parse(fromB64(parts[1]).toString()) : null;
  } catch { return null; }
}

const used = new Map(); // jti -> expiry (a token works once)

/**
 * Verify and check a token: signature, audience, purpose, state, expiry, single use.
 * Returns { ok: true, payload } or { ok: false, reason }.
 */
function check(token, { publicKey, audience, purpose, state, now = Date.now() }) {
  const p = verify(token, publicKey);
  if (!p) return { ok: false, reason: 'bad signature' };
  if (p.aud !== audience) return { ok: false, reason: 'wrong server' };
  if (p.purpose !== purpose) return { ok: false, reason: 'wrong purpose' };
  if (!state || p.state !== state) return { ok: false, reason: 'wrong state' };
  if (!Number.isFinite(p.exp) || p.exp * 1000 < now) return { ok: false, reason: 'expired' };
  if (!p.jti || !p.sub) return { ok: false, reason: 'malformed' };
  for (const [k, e] of used) if (e < now) used.delete(k);
  if (used.has(p.jti)) return { ok: false, reason: 'already used' };
  used.set(p.jti, p.exp * 1000);
  return { ok: true, payload: p };
}

function randomId(bytes = 16) { return crypto.randomBytes(bytes).toString('hex'); }

module.exports = { generateKeyPair, sign, verify, check, randomId };
