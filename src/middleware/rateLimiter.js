const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = rateLimit;

function logRateLimit(req, res, next) {
  const msg = 'Too many requests';
  console.warn(`[RATE_LIMIT] ${req.method} ${req.originalUrl} from ${req.ip}`);
  res.status(429).json({ message: msg });
}

const webhookRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: logRateLimit,
});

const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.API_RATE_LIMIT_MAX) || 60, // per minute per address; tests raise it
  standardHeaders: true,
  legacyHeaders: false,
  handler: logRateLimit,
});

const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.LOGIN_RATE_LIMIT_MAX) || (Number(process.env.API_RATE_LIMIT_MAX) > 100 ? Number(process.env.API_RATE_LIMIT_MAX) : 20),
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${String((req.body && req.body.username) || '').toLowerCase()}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: logRateLimit,
});

module.exports = { webhookRateLimiter, apiRateLimiter, loginRateLimiter };
