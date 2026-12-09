// Server-wide domain settings: the base domain and the Cloudflare connection.
//
//   GET    /settings/domain                  base domain, how apps are routed, Cloudflare status (no secrets)  (any signed-in user)
//   PUT    /settings/domain                  { base_domain } use a domain without Cloudflare (nginx routing)    (settings.manage)
//   POST   /settings/cloudflare              { api_token, base_domain } connect: tunnel + wildcard DNS          (settings.manage)
//   POST   /settings/cloudflare/sync         push the current routes again                                      (settings.manage)
//   DELETE /settings/cloudflare              disconnect; ?cleanup=1 also removes the DNS record and tunnel      (settings.manage)

const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const { apiRateLimiter } = require('../middleware/rateLimiter');
const settingsService = require('../services/settingsService');
const cloudflareService = require('../services/cloudflareService');
const domainService = require('../services/domainService');
const accessService = require('../services/accessService');
const auditLogService = require('../services/auditLogService');

const router = express.Router();
const CF_STATUS = { INVALID: 400, AUTH: 400, CONFLICT: 409, NOT_CONNECTED: 409, API: 502 }; // never 401: that would sign the person out

function describe(user) {
  const base = settingsService.baseDomain();
  const cf = cloudflareService.status();
  const canManage = user && accessService.can(user, 'settings.manage');
  const cloudflare = canManage || !cf ? cf : { ...cf, tunnel_id: undefined, tunnel_hostname: undefined, hostnames: undefined };
  return {
    base_domain: base || null,
    base_domain_from_env: !!process.env.BASE_DOMAIN,
    routing: domainService.routingMode(),
    cloudflare,
    example: base ? `https://my-app.${base}` : null,
  };
}

function cfFail(res, err) {
  if (err instanceof cloudflareService.CloudflareError) return res.status(CF_STATUS[err.code] || 400).json({ message: err.message });
  return res.status(500).json({ message: 'Cloudflare setup failed' });
}

router.get('/settings/domain', authMiddleware, apiRateLimiter, (req, res) => res.json(describe(req.user)));

router.put('/settings/domain', authMiddleware, apiRateLimiter, (req, res) => {
  if (process.env.BASE_DOMAIN) return res.status(409).json({ message: 'BASE_DOMAIN is set in the server environment; change it there' });
  const raw = req.body && req.body.base_domain;
  if (raw === null || raw === '') {
    settingsService.del('base_domain');
    auditLogService.log(req.user, 'settings.domain', 'settings', 'base_domain', { base_domain: null });
    return res.json(describe(req.user));
  }
  const base = settingsService.cleanDomain(raw);
  if (!base) return res.status(400).json({ message: 'Enter your domain like mycompany.com' });
  settingsService.set('base_domain', base);
  auditLogService.log(req.user, 'settings.domain', 'settings', 'base_domain', { base_domain: base });
  res.json(describe(req.user));
});

// The GitHub OAuth app's Client ID (not a secret): with it, people connect GitHub by typing a code, no public callback.
router.put('/settings/github', authMiddleware, apiRateLimiter, (req, res) => {
  if (process.env.GITHUB_OAUTH_CLIENT_ID) return res.status(409).json({ message: 'GITHUB_OAUTH_CLIENT_ID is set in the server environment; change it there' });
  const id = req.body && typeof req.body.client_id === 'string' ? req.body.client_id.trim() : '';
  if (id === '') {
    settingsService.del('github_client_id');
  } else {
    if (!/^[A-Za-z0-9._-]{8,64}$/.test(id)) return res.status(400).json({ message: 'That does not look like a GitHub OAuth Client ID (for example Ov23liAbC123dEf456Gh)' });
    settingsService.set('github_client_id', id);
  }
  auditLogService.log(req.user, 'settings.github', 'settings', 'github_client_id', { set: !!id });
  res.json({ client_id_set: !!id });
});

router.post('/settings/cloudflare', authMiddleware, apiRateLimiter, async (req, res) => {
  const { api_token: token, base_domain: base } = req.body || {};
  try {
    await cloudflareService.connect({ token, baseDomain: base });
    // The token is never written to the audit log.
    auditLogService.log(req.user, 'settings.cloudflare_connect', 'settings', 'cloudflare', { base_domain: settingsService.baseDomain() });
    res.status(201).json(describe(req.user));
  } catch (err) { cfFail(res, err); }
});

router.post('/settings/cloudflare/sync', authMiddleware, apiRateLimiter, async (req, res) => {
  try {
    const r = await cloudflareService.syncRoutes({ force: true });
    res.json({ ...r, ...describe(req.user) });
  } catch (err) { cfFail(res, err); }
});

router.delete('/settings/cloudflare', authMiddleware, apiRateLimiter, async (req, res) => {
  try {
    await cloudflareService.disconnect({ cleanup: req.query.cleanup === '1' });
    auditLogService.log(req.user, 'settings.cloudflare_disconnect', 'settings', 'cloudflare', { cleanup: req.query.cleanup === '1' });
    res.json(describe());
  } catch (err) { cfFail(res, err); }
});

module.exports = router;
