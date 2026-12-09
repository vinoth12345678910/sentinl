const fs = require('fs');
const path = require('path');
const config = require('../config');
const logger = require('./loggerService');

function getDeploymentDir(repoName) {
  return path.join(config.REPOS_BASE_PATH, repoName, 'deployments');
}

// Write to a temp file and rename it into place, so a reader (the dashboard, a pipeline script) never sees half a record.
function writeJson(filePath, value) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, filePath);
}

function create(deployment) {
  const dir = getDeploymentDir(deployment.repo_name);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${deployment.deployment_id}.json`);
  writeJson(filePath, deployment);
  logger.log(deployment.repo_name, 'INFO', deployment.deployment_id, 'Deployment record created');
  return deployment;
}

function read(deploymentId) {
  const reposDir = config.REPOS_BASE_PATH;
  if (!fs.existsSync(reposDir)) return null;
  const repos = fs.readdirSync(reposDir);
  for (const repo of repos) {
    const deployPath = path.join(reposDir, repo, 'deployments', `${deploymentId}.json`);
    if (fs.existsSync(deployPath)) {
      try {
        return JSON.parse(fs.readFileSync(deployPath, 'utf-8'));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function isFailureState(state) {
  return state && (state.startsWith('FAILED') || state === 'ROLLED_BACK');
}

// Slack/Discord per app (and the legacy ALERT_WEBHOOK_URL when an app has none) live in alertService.
// Fire and forget: an alert problem must never affect a deployment.
function sendAlertWebhook(deployment) {
  try {
    const res = require('./alertService').sendDeploymentAlert(deployment);
    if (res && typeof res.catch === 'function') res.catch(() => {});
  } catch {}
}

function updateState(deploymentId, newState, failureReason, commitHash) {
  const reposDir = config.REPOS_BASE_PATH;
  if (!fs.existsSync(reposDir)) return null;
  const repos = fs.readdirSync(reposDir);
  for (const repo of repos) {
    const deployPath = path.join(reposDir, repo, 'deployments', `${deploymentId}.json`);
    if (fs.existsSync(deployPath)) {
      let deployment;
      try {
        deployment = JSON.parse(fs.readFileSync(deployPath, 'utf-8'));
      } catch {
        return null;
      }
      deployment.state = newState;
      deployment.updated_at = new Date().toISOString();
      if (failureReason !== undefined && failureReason !== null) {
        deployment.failure_reason = failureReason;
      }
      if (commitHash) {
        deployment.commit_hash = commitHash;
      }
      writeJson(deployPath, deployment);
      logger.log(deployment.repo_name, 'INFO', deploymentId, `State updated to ${newState}${failureReason ? `: ${failureReason}` : ''}`);

      if (isFailureState(newState)) {
        sendAlertWebhook(deployment);
      }

      return deployment;
    }
  }
  return null;
}

/** Merge extra fields into a stored deployment (for example the approval details). Returns the updated record. */
function patch(deploymentId, fields) {
  const reposDir = config.REPOS_BASE_PATH;
  if (!fs.existsSync(reposDir)) return null;
  for (const repo of fs.readdirSync(reposDir)) {
    const deployPath = path.join(reposDir, repo, 'deployments', `${deploymentId}.json`);
    if (!fs.existsSync(deployPath)) continue;
    let existing;
    try {
      existing = JSON.parse(fs.readFileSync(deployPath, 'utf-8'));
    } catch {
      return null;
    }
    const deployment = { ...existing, ...fields, updated_at: new Date().toISOString() };
    writeJson(deployPath, deployment);
    return deployment;
  }
  return null;
}

function listAll() {
  const reposDir = config.REPOS_BASE_PATH;
  if (!fs.existsSync(reposDir)) return [];
  const all = [];
  const repos = fs.readdirSync(reposDir);
  for (const repo of repos) {
    const deployDir = path.join(reposDir, repo, 'deployments');
    if (!fs.existsSync(deployDir)) continue;
    const files = fs.readdirSync(deployDir).filter(f => f.endsWith('.json'));
    for (const file of files) {
      // One damaged file must not take the whole list (and the stale-deployment sweep) down.
      try { all.push(JSON.parse(fs.readFileSync(path.join(deployDir, file), 'utf-8'))); } catch { /* skip it */ }
    }
  }
  all.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  return all;
}

// States a pipeline passes through while it runs. If one has not moved for a long time its process is gone
// (server restart, crash, kill) and the record would otherwise stay "in progress" forever.
// CANARY (a rollout that waits on purpose) and AWAITING_APPROVAL (waits for a person) are deliberately not here.
const RUNNING_STATES = ['PENDING', 'STARTED', 'CLONED', 'BUILT', 'DEPLOYED', 'VERIFYING', 'HEALTHY', 'SSL_PROVISIONING', 'ROLLBACK_STARTED', 'ROLLING_BACK'];

/** Fails every running deployment idle for more than idleMs. Returns how many were failed. */
function failStale({ idleMs = 600000, now = Date.now() } = {}) {
  let failed = 0;
  for (const dep of listAll()) {
    if (!RUNNING_STATES.includes(dep.state)) continue;
    const idle = now - new Date(dep.updated_at || dep.created_at).getTime();
    if (!(idle > idleMs)) continue;
    const state = dep.state === 'PENDING' || dep.state === 'STARTED' ? 'FAILED_AT_SPAWN' : 'FAILED';
    updateState(dep.deployment_id, state, `timed out (no pipeline activity in state ${dep.state})`);
    failed++;
  }
  return failed;
}

function listByApp(repoName) {
  const dir = getDeploymentDir(repoName);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  const deployments = files.map(f => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8')); } catch { return null; }
  }).filter(Boolean);
  deployments.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  return deployments;
}

module.exports = { create, read, updateState, patch, listAll, listByApp, failStale, RUNNING_STATES };
