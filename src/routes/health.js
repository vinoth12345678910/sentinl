const express = require('express');
const { version } = require('../../package.json');

const router = express.Router();

router.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

module.exports = router;
