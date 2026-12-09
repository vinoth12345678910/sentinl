// OWNER: Anand | docs/PLAN.md — Alerts
//
// Slack / Discord alerts for crashes, rolled-back or failed deployments and quarantines.
// Settings are per app, stored in repos/<app>/alerts.json (mode 0600, because webhook URLs are secrets):
//   { slack_url, discord_url, enabled_events: ['crash','rolled_back','deploy_failed','quarantine'], status_page_public }
//
// Design rules:
//  - Sending NEVER throws and never blocks a deploy or a rollback; every send resolves to { sent, failed }.
//  - Webhook URLs must be https and point at the real Slack / Discord hosts (no SSRF to internal addresses).
//  - Text that came from an app (crash reason, log lines) goes through logRedaction first.
//  - Legacy: with no per-app channel configured, ALERT_WEBHOOK_URL still receives the old raw JSON for
//    failed deployments, so existing setups keep working.

const fs = require('fs');
const path = require('path');
const config = require('../config');
const { validateRepoName } = require('../middleware/validateInput');
const { redactLine } = require('./logRedaction');

const EVENTS = ['crash', 'rolled_back', 'deploy_failed', 'quarantine'];
const SEND_TIMEOUT_MS = 5000;
const SLACK_HOSTS = ['hooks.slack.com'];
const DISCORD_HOSTS = ['discord.com', 'discordapp.com'];
const MASK = '…';

class AlertError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AlertError';
    this.code = code; // INVALID | NO_CHANNEL
  }
}

function settingsPath(repoName) {
  if (!validateRepoName(repoName)) throw new AlertError('INVALID', 'Invalid repository name');
  return path.join(config.REPOS_BASE_PATH, repoName, 'alerts.json');
}

function defaults() {
  return { slack_url: '', discord_url: '', enabled_events: EVENTS.slice(), status_page_public: false };
}

function readRaw(repoName) {
  const file = settingsPath(repoName); // throws AlertError for a bad name
  try {
    return { ...defaults(), ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    return defaults();
  }
}

/** Hide the secret part of a webhook URL: "https://hooks.slack.com/…ab12". */
function maskUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/${MASK}${url.slice(-4)}`;
  } catch {
    return '';
  }
}

/** Per-app settings. With { reveal: true } returns the real URLs (internal use only); the API masks them. */
function getAlertSettings(repoName, { reveal = false } = {}) {
  const s = readRaw(repoName);
  if (reveal) return s;
  return {
    slack_url: maskUrl(s.slack_url),
    discord_url: maskUrl(s.discord_url),
    slack_configured: !!s.slack_url,
    discord_configured: !!s.discord_url,
    enabled_events: s.enabled_events,
    status_page_public: !!s.status_page_public,
    available_events: EVENTS,
  };
}

function validateChannelUrl(value, hosts, label) {
  let u;
  try { u = new URL(value); } catch { throw new AlertError('INVALID', `${label} URL is not a valid URL`); }
  if (u.protocol !== 'https:') throw new AlertError('INVALID', `${label} URL must use https`);
  if (!hosts.includes(u.hostname)) throw new AlertError('INVALID', `${label} URL must point at ${hosts.join(' or ')}`);
  if (u.username || u.password || u.port) throw new AlertError('INVALID', `${label} URL must not contain credentials or a port`);
  if (value.length > 500) throw new AlertError('INVALID', `${label} URL is too long`);
  return value;
}

/**
 * Save settings. Only the fields present are changed.
 * A URL that still contains the mask character (the UI sends back what it was shown) keeps the stored value;
 * an empty string removes the channel.
 */
function saveAlertSettings(repoName, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AlertError('INVALID', 'Body must be an object');
  const file = settingsPath(repoName);
  const next = readRaw(repoName);

  for (const [key, hosts, label] of [['slack_url', SLACK_HOSTS, 'Slack'], ['discord_url', DISCORD_HOSTS, 'Discord']]) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'string') throw new AlertError('INVALID', `${key} must be a string`);
    const v = input[key].trim();
    if (v === '') next[key] = '';
    else if (v.includes(MASK)) continue; // unchanged masked value
    else next[key] = validateChannelUrl(v, hosts, label);
  }
  if (input.enabled_events !== undefined) {
    if (!Array.isArray(input.enabled_events) || input.enabled_events.some((e) => !EVENTS.includes(e))) {
      throw new AlertError('INVALID', `enabled_events must be a list of: ${EVENTS.join(', ')}`);
    }
    next.enabled_events = Array.from(new Set(input.enabled_events));
  }
  if (input.status_page_public !== undefined) {
    if (typeof input.status_page_public !== 'boolean') throw new AlertError('INVALID', 'status_page_public must be true or false');
    next.status_page_public = input.status_page_public;
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), { mode: 0o600 });
  return getAlertSettings(repoName);
}

// ---- sending -----------------------------------------------------------------------------------

function baseUrl() {
  return String(process.env.BASE_URL || config.BACKEND_URL || '').replace(/\/+$/, '');
}

function channelsFor(settings, event) {
  if (event && !settings.enabled_events.includes(event)) return [];
  const out = [];
  if (settings.slack_url) out.push({ kind: 'slack', url: settings.slack_url });
  if (settings.discord_url) out.push({ kind: 'discord', url: settings.discord_url });
  return out;
}

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    redirect: 'error', // a webhook that redirects is not one we trust
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

async function deliver(channels, text) {
  let sent = 0;
  let failed = 0;
  await Promise.all(channels.map(async (ch) => {
    try {
      await post(ch.url, ch.kind === 'slack' ? { text } : { content: text.slice(0, 1900) });
      sent++;
    } catch {
      failed++;
    }
  }));
  return { sent, failed };
}

function clean(value, max = 200) {
  return redactLine(String(value == null ? '' : value)).replace(/\s+/g, ' ').slice(0, max);
}

function rollbackLink(repoName, deploymentId) {
  try {
    if (!deploymentId) return null;
    const { token } = require('./safeRollout').createRollbackToken(repoName, deploymentId);
    return `${baseUrl()}/rollback/${token}`;
  } catch {
    return null;
  }
}

function crashText(autopsy) {
  const drill = autopsy.drill ? '[DRILL] ' : '';
  const reason = clean(autopsy.reason);
  const exit = autopsy.exit_code != null ? `, exit code ${autopsy.exit_code}` : '';
  const oom = autopsy.oom_killed ? ', out of memory' : '';
  const lines = [`${drill}[CRASH] ${autopsy.repo_name} crashed (${reason}${exit}${oom}).`];
  if (autopsy.rollback_status === 'success' && autopsy.rolled_back_to) {
    lines.push(`Rolled back to ${clean(autopsy.rolled_back_to, 80)}.`);
  } else if (autopsy.rollback_status === 'pending' && autopsy.rolled_back_to) {
    // The Flight Recorder alerts right after it starts the rollback, so this is the usual case.
    lines.push(`Rolling back to ${clean(autopsy.rolled_back_to, 80)} now.`);
  } else if (autopsy.rollback_status === 'failed') {
    lines.push('Automatic rollback FAILED: check the app now.');
  } else if (autopsy.rollback_status === 'none') {
    lines.push('No rollback was possible.');
  }
  const tip = Array.isArray(autopsy.suggestions) && autopsy.suggestions[0];
  if (tip && tip.title) lines.push(`Likely cause: ${clean(tip.title)}.`);
  lines.push(`Autopsy: ${baseUrl()}/dashboard/apps/${encodeURIComponent(autopsy.repo_name)}/autopsy?id=${encodeURIComponent(autopsy.id)}`);
  // The link rolls back to the last good version, which is the one Sentinel restored (or tried to).
  const link = autopsy.rolled_back_to ? rollbackLink(autopsy.repo_name, autopsy.rolled_back_to) : null;
  if (link) lines.push(`One-click rollback (24h): ${link}`);
  return lines.join('\n');
}

/** "<app> crashed: <reason>. Rolled back to <version>." plus the autopsy link and the signed one-click rollback link. */
async function sendCrashAlert(autopsy) {
  try {
    if (!autopsy || !validateRepoName(autopsy.repo_name)) return { sent: 0, failed: 0 };
    const channels = channelsFor(readRaw(autopsy.repo_name), 'crash');
    if (!channels.length) return { sent: 0, failed: 0 };
    return await deliver(channels, crashText(autopsy));
  } catch {
    return { sent: 0, failed: 1 };
  }
}

/** Failed / rolled-back deployment alert (replaces the old raw webhook). */
async function sendDeploymentAlert(deployment) {
  try {
    if (!deployment || !validateRepoName(deployment.repo_name)) return { sent: 0, failed: 0 };
    const settings = readRaw(deployment.repo_name);
    const event = deployment.state === 'ROLLED_BACK' ? 'rolled_back' : 'deploy_failed';
    const channels = channelsFor(settings, event);
    if (!channels.length) return await legacyWebhook(settings, deployment);
    const label = event === 'rolled_back' ? '[ROLLED BACK]' : '[DEPLOY FAILED]';
    const lines = [`${label} ${deployment.repo_name}: deployment ${clean(deployment.deployment_id, 80)} is ${clean(deployment.state, 40)}.`];
    if (deployment.failure_reason) lines.push(`Reason: ${clean(deployment.failure_reason)}`);
    return await deliver(channels, lines.join('\n'));
  } catch {
    return { sent: 0, failed: 1 };
  }
}

// Old behaviour: raw JSON to ALERT_WEBHOOK_URL, only when the app has no Slack/Discord channel at all.
async function legacyWebhook(settings, deployment) {
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url || settings.slack_url || settings.discord_url) return { sent: 0, failed: 0 };
  try {
    if (new URL(url).protocol !== 'https:') return { sent: 0, failed: 0 };
    await post(url, {
      type: 'deployment_failed',
      deployment_id: deployment.deployment_id,
      repo_name: deployment.repo_name,
      state: deployment.state,
      failure_reason: clean(deployment.failure_reason),
      timestamp: new Date().toISOString(),
    });
    return { sent: 1, failed: 0 };
  } catch {
    return { sent: 0, failed: 1 };
  }
}

/** Called by quarantineService (hook only: it checks that this function exists). */
async function sendQuarantineAlert({ repoName, reason }) {
  try {
    if (!validateRepoName(repoName)) return { sent: 0, failed: 0 };
    const channels = channelsFor(readRaw(repoName), 'quarantine');
    if (!channels.length) return { sent: 0, failed: 0 };
    return await deliver(channels, `[QUARANTINE] ${repoName} was frozen and cut off from the network.\nReason: ${clean(reason) || 'not given'}\nEvidence was saved on the server.`);
  } catch {
    return { sent: 0, failed: 1 };
  }
}

/** Send a test message to the configured channels (ignores event toggles). */
async function sendTestAlert(repoName) {
  const channels = channelsFor(readRaw(repoName), null);
  if (!channels.length) throw new AlertError('NO_CHANNEL', 'Save a Slack or Discord webhook URL first');
  const result = await deliver(channels, `[TEST] Sentinel alerts for ${repoName} are working.`);
  return { ...result, channels: channels.map((c) => c.kind) };
}

module.exports = {
  AlertError, EVENTS,
  getAlertSettings, saveAlertSettings,
  sendCrashAlert, sendDeploymentAlert, sendQuarantineAlert, sendTestAlert,
};
