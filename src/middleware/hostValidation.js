// Refuses requests whose Host header is not one of ours (DNS-rebinding and host-header attacks).
//
// Allowed: localhost and 127.0.0.1 (any port), the base domain and the dashboard host ("sentinel.<base domain>")
// once a domain is set up, and anything in ALLOWED_HOSTS (comma-separated, for example an IP or an extra name).

const settingsService = require('../services/settingsService');

const LOCAL = ['localhost', '127.0.0.1', '[::1]'];

function allowedNames() {
  const names = new Set(LOCAL);
  for (const h of (process.env.ALLOWED_HOSTS || '').split(',')) if (h.trim()) names.add(h.trim().toLowerCase());
  let base = '';
  try { base = settingsService.baseDomain(); } catch { base = ''; }
  if (base) { names.add(base); names.add(`sentinel.${base}`); }
  return names;
}

function hostValidation(req, res, next) {
  const host = req.headers['host'];
  if (!host) {
    return res.status(400).json({ message: 'Host header required' });
  }
  const lower = host.toLowerCase();
  // "host:port" -> "host" (an IPv6 literal keeps its brackets)
  const hostname = lower.startsWith('[') ? lower.slice(0, lower.indexOf(']') + 1) : lower.split(':')[0];
  const names = allowedNames();
  // A bare IP address is fine: DNS rebinding needs a NAME, and a fresh server is first opened as http://<its ip>:3000.
  const isIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(hostname) || /^\[[0-9a-f:.]+\]$/.test(hostname);
  if (!isIp && !names.has(lower) && !names.has(hostname)) {
    return res.status(400).json({ message: 'Invalid host header' });
  }
  next();
}

module.exports = hostValidation;
module.exports.allowedNames = allowedNames;
