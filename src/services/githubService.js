// GitHub: sign in with a device code (works behind NAT, no public callback), list repositories, clone private ones,
// and register push webhooks.
//
//   Device flow     the person gets a short code and enters it at github.com/login/device. Needs only the OAuth app's
//                   Client ID (GITHUB_OAUTH_CLIENT_ID, or saved from the dashboard) with "Device Flow" enabled.
//   Web flow        the classic redirect; needs a public callback URL and the client secret too.
//   Cloning         a person's token reaches git through the environment (http.extraheader), never in a URL, a file
//                   or a log line.

const { encrypt, decrypt } = require('./encryption');
const { getDb } = require('../db');

const apiBase = () => (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
const webBase = () => (process.env.GITHUB_WEB_BASE || 'https://github.com').replace(/\/+$/, '');
const SCOPES = 'repo admin:repo_hook';
const UA = { 'User-Agent': 'Sentinel', Accept: 'application/vnd.github+json' };

class GithubError extends Error {
  constructor(code, message, status) { super(message); this.name = 'GithubError'; this.code = code; this.status = status; } // CONFIG | AUTH | API
}

function savedClientId() {
  try { return require('./settingsService').get('github_client_id'); } catch { return null; }
}
function getClientId() { return process.env.GITHUB_OAUTH_CLIENT_ID || savedClientId() || ''; }
function getClientSecret() { return process.env.GITHUB_OAUTH_CLIENT_SECRET; }
function getRedirectUri() {
  return process.env.GITHUB_OAUTH_REDIRECT_URI || `${process.env.BACKEND_URL || 'http://localhost:3000'}/auth/github/callback`;
}

/** Device flow only needs the Client ID. */
function deviceFlowAvailable() { return !!getClientId(); }
/** The redirect flow also needs the secret (and a callback GitHub can reach). */
function isConfigured() { return !!(getClientId() && getClientSecret()); }

function getAuthorizationUrl(state) {
  const params = new URLSearchParams({ client_id: getClientId(), redirect_uri: getRedirectUri(), scope: SCOPES.replace(' ', ','), state });
  return `${webBase()}/login/oauth/authorize?${params.toString()}`;
}

async function oauthPost(path, body) {
  let res;
  try {
    res = await fetch(`${webBase()}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
  } catch (err) { throw new GithubError('API', `Could not reach GitHub: ${err.message}`); }
  const data = await res.json().catch(() => null);
  if (!res.ok && !(data && data.error)) throw new GithubError('API', `GitHub answered ${res.status}`, res.status);
  return data || {};
}

async function exchangeCodeForToken(code) {
  const data = await oauthPost('/login/oauth/access_token', {
    client_id: getClientId(), client_secret: getClientSecret(), code, redirect_uri: getRedirectUri(),
  });
  if (data.error) throw new GithubError('AUTH', `GitHub OAuth error: ${data.error_description || data.error}`);
  return data.access_token;
}

// ---- device flow ----------------------------------------------------------------------------------------------

/** Ask GitHub for a code. Resolves { device_code, user_code, verification_uri, expires_in, interval }. */
async function startDeviceFlow() {
  if (!deviceFlowAvailable()) throw new GithubError('CONFIG', 'GitHub is not set up yet: an owner has to add the OAuth app\'s Client ID (Settings, GitHub)');
  const data = await oauthPost('/login/device/code', { client_id: getClientId(), scope: SCOPES });
  if (data.error) {
    const hint = data.error === 'device_flow_disabled' ? ' Turn on "Enable Device Flow" in the OAuth app\'s settings on GitHub.' : '';
    throw new GithubError('CONFIG', `GitHub refused: ${data.error_description || data.error}.${hint}`);
  }
  return { device_code: data.device_code, user_code: data.user_code, verification_uri: data.verification_uri || `${webBase()}/login/device`, expires_in: data.expires_in, interval: data.interval || 5 };
}

/** One poll. Resolves { status: 'pending'|'slow_down'|'expired'|'denied'|'connected', token? }. */
async function pollDeviceFlow(deviceCode) {
  const data = await oauthPost('/login/oauth/access_token', {
    client_id: getClientId(), device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });
  if (data.access_token) return { status: 'connected', token: data.access_token };
  switch (data.error) {
    case 'authorization_pending': return { status: 'pending' };
    case 'slow_down': return { status: 'slow_down', interval: data.interval };
    case 'expired_token': return { status: 'expired' };
    case 'access_denied': return { status: 'denied' };
    default: throw new GithubError('AUTH', `GitHub: ${data.error_description || data.error || 'unexpected answer'}`);
  }
}

// ---- API ------------------------------------------------------------------------------------------------------

async function gh(token, path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path.startsWith('http') ? path : `${apiBase()}${path}`, {
      method, headers: { ...UA, Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
    });
  } catch (err) { throw new GithubError('API', `Could not reach GitHub: ${err.message}`); }
  return res;
}

async function getAuthenticatedUser(token) {
  const res = await gh(token, '/user');
  if (!res.ok) throw new GithubError(res.status === 401 ? 'AUTH' : 'API', `GitHub API error: ${res.status}`, res.status);
  return res.json();
}

/** Every repository the person can read: their own, ones they collaborate on and their organizations' (forks included). */
async function listUserRepos(token) {
  const out = [];
  let url = `/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member`;
  for (let page = 0; url && page < 5; page++) {
    const res = await gh(token, url);
    if (!res.ok) throw new GithubError(res.status === 401 ? 'AUTH' : 'API', `GitHub API error: ${res.status}`, res.status);
    out.push(...await res.json());
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '');
    url = next ? next[1] : null;
  }
  return out;
}

/** One repository (to learn its default branch). Null when it cannot be read with this token. */
async function getRepo(token, fullName) {
  const res = await gh(token, `/repos/${fullName}`);
  return res.ok ? res.json() : null;
}

async function findExistingWebhook(token, repoFullName, webhookUrl) {
  const res = await gh(token, `/repos/${repoFullName}/hooks?per_page=100`);
  if (!res.ok) return null;
  const hooks = await res.json();
  return hooks.find((h) => h.config && h.config.url === webhookUrl) || null;
}

/** Register the push webhook (or return the one that is already there). Throws with GitHub's reason. */
async function registerWebhook(token, repoFullName, webhookUrl, secret) {
  const existing = await findExistingWebhook(token, repoFullName, webhookUrl);
  if (existing) return existing;
  const res = await gh(token, `/repos/${repoFullName}/hooks`, {
    method: 'POST',
    body: { name: 'web', active: true, events: ['push'], config: { url: webhookUrl, content_type: 'json', secret, insecure_ssl: '0' } },
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const why = res.status === 404 ? 'repository not found, or your GitHub account may not manage its webhooks' : (err.message || res.status);
    throw new GithubError('API', `Failed to register webhook: ${why}`, res.status);
  }
  return res.json();
}

// ---- stored tokens ----------------------------------------------------------------------------------------------

function storeUserToken(userId, githubId, token, githubUsername) {
  const db = getDb();
  const existing = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
  if (!existing) throw new Error('User not found');
  db.prepare('UPDATE users SET github_id = ?, github_token_encrypted = ?, github_username = ? WHERE id = ?')
    .run(githubId, encrypt(token), githubUsername || null, userId);
}

function getUserToken(userId) {
  const row = getDb().prepare('SELECT github_token_encrypted FROM users WHERE id = ?').get(userId);
  if (!row || !row.github_token_encrypted) return null;
  try { return decrypt(row.github_token_encrypted); } catch { return null; }
}

const tokenChecks = new Map(); // user id -> { at, state }
/**
 * Does GitHub still accept this person's saved token? 'valid' | 'rejected' | 'unknown' (GitHub could not be reached) | 'none'.
 * Cached for 5 minutes so the status page does not ask GitHub every time.
 */
async function tokenState(userId, { force = false } = {}) {
  const token = getUserToken(userId);
  if (!token) return 'none';
  const hit = tokenChecks.get(userId);
  if (!force && hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.state;
  let state = 'unknown';
  try {
    const r = await fetch(`${apiBase()}/user`, { headers: { authorization: `Bearer ${token}`, 'user-agent': 'sentinel', accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(6000) });
    state = r.status === 401 ? 'rejected' : (r.ok ? 'valid' : 'unknown');
  } catch { state = 'unknown'; }
  tokenChecks.set(userId, { at: Date.now(), state });
  return state;
}

function getUserGitHubInfo(userId) {
  return getDb().prepare('SELECT github_id, github_username FROM users WHERE id = ?').get(userId) || null;
}

function clearUserToken(userId) {
  getDb().prepare('UPDATE users SET github_id = NULL, github_token_encrypted = NULL, github_username = NULL WHERE id = ?').run(userId);
}

/**
 * The token to clone an app with: the person it is for (a fork's owner), else the person who created the app, else an
 * owner who has connected GitHub. Null when nobody has: public repositories need none.
 */
function tokenForApp(repoName, preferredUserId) {
  const db = getDb();
  const candidates = [];
  if (preferredUserId) candidates.push(preferredUserId);
  const app = db.prepare('SELECT user_id FROM app_configs WHERE repo_name = ?').get(repoName);
  if (app && app.user_id) candidates.push(app.user_id);
  for (const o of db.prepare("SELECT id FROM users WHERE role IN ('owner','admin') AND github_token_encrypted IS NOT NULL ORDER BY id").all()) candidates.push(o.id);
  for (const id of candidates) { const t = getUserToken(id); if (t) return t; }
  return null;
}

/**
 * Environment that lets `git` read a private repository with this token, without the token ever appearing in a URL,
 * a file (.git/config) or a command line: git reads GIT_CONFIG_COUNT/KEY/VALUE (git 2.31+).
 */
function gitAuthEnv(token, repoUrl) {
  if (!token) return {};
  let origin;
  try { origin = new URL(repoUrl).origin; } catch { return {}; }
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${origin}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    GIT_TERMINAL_PROMPT: '0',
  };
}

module.exports = {
  tokenState,
  GithubError, isConfigured, deviceFlowAvailable, getClientId, getAuthorizationUrl, exchangeCodeForToken,
  startDeviceFlow, pollDeviceFlow, getAuthenticatedUser, listUserRepos, getRepo, findExistingWebhook, registerWebhook,
  storeUserToken, getUserToken, getUserGitHubInfo, clearUserToken, tokenForApp, gitAuthEnv,
};
