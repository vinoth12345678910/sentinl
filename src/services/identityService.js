// Who is making this request? One place for every way of signing in.
//
//   Authorization: Bearer <access token>   -> the user is re-loaded from the database on EVERY request, so a role
//                                             change or a removed member takes effect immediately (the role claim
//                                             inside the token is never trusted).
//   x-api-key: <SENTINEL_API_KEY>           -> the pipeline / admin key: user id 0, role owner
//   x-api-key: <a user's own api key>       -> that user
//
// Returns { user } or { error } (the message for a 401).

const crypto = require('crypto');
const config = require('../config');
const authService = require('./authService');
const accessService = require('./accessService');
const { getDb } = require('../db');

const INVALID_TOKEN = 'Invalid or expired token';

function authenticate(req, { allowQueryToken = false } = {}) {
  const authHeader = req.headers['authorization'];
  const apiKey = req.headers['x-api-key'];

  let token = null;
  if (authHeader && authHeader.startsWith('Bearer ')) token = authHeader.slice(7);
  else if (allowQueryToken && req.query && typeof req.query.token === 'string') token = req.query.token;

  if (token) {
    const decoded = authService.verifyAccessToken(token);
    if (!decoded) return { error: INVALID_TOKEN };
    const user = accessService.loadUser(decoded.id);
    if (!user) return { error: INVALID_TOKEN }; // the member was removed
    return { user };
  }

  if (apiKey) {
    // Constant-time comparison: always compare same-length buffers
    const keyBuf = Buffer.from(String(apiKey));
    const adminKeyBuf = Buffer.from(config.SENTINEL_API_KEY);
    if (keyBuf.length === adminKeyBuf.length && crypto.timingSafeEqual(keyBuf, adminKeyBuf)) {
      return { user: { id: 0, username: 'admin', role: 'owner', org_id: accessService.orgId() } };
    }
    const keyHash = authService.hashToken(apiKey);
    const row = getDb().prepare('SELECT id FROM users WHERE api_key = ? OR api_key = ?').get(keyHash, apiKey);
    if (row) {
      const user = accessService.loadUser(row.id);
      if (user) return { user };
    }
  }

  return { error: 'Authentication required' };
}

module.exports = { authenticate };
