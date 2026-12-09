// Key manager API (docs/ROADMAP_ROUND2.md, step 1). Owner only (keys.manage, see services/policy.js).
//
//   GET  /keys          key versions, secrets per version, rotation due or not (never key material)
//   POST /keys/rotate   { confirm: true } -> new master key, every stored secret re-wrapped under it

const express = require('express');
const { apiRateLimiter } = require('../middleware/rateLimiter');
const keyService = require('../services/keyService');

const router = express.Router();

router.get('/keys', apiRateLimiter, (req, res) => {
  try {
    res.json(keyService.list());
  } catch (err) {
    console.error('Keyring list error:', err);
    res.status(500).json({ message: 'Could not read the keyring' });
  }
});

router.post('/keys/rotate', apiRateLimiter, (req, res) => {
  if (!req.body || req.body.confirm !== true) {
    return res.status(400).json({ message: 'Send { "confirm": true } to rotate the master key' });
  }
  try {
    res.json(keyService.rotate(req.user));
  } catch (err) {
    console.error('Keyring rotate error:', err);
    res.status(500).json({ message: 'Rotation failed' });
  }
});

module.exports = router;
