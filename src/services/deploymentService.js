const fs = require('fs');
const path = require('path');
const config = require('../config');
const logger = require('./loggerService');

function getDeploymentDir(repoName) {
  return path.join(config.REPOS_BASE_PATH, repoName, 'deployments');
}

function create(deployment) {
  const dir = getDeploymentDir(deployment.repo_name);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${deployment.deployment_id}.json`);
  fs.writeFileSync(filePath, JSON.stringify(deployment, null, 2));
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
      return JSON.parse(fs.readFileSync(deployPath, 'utf-8'));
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
      const deployment = JSON.parse(fs.readFileSync(deployPath, 'utf-8'));
      deployment.state = newState;
      deployment.updated_at = new Date().toISOString();
      if (failureReason !== undefined && failureReason !== null) {
        deployment.failure_reason = failureReason;
      }
      if (commitHash) {
        deployment.commit_hash = commitHash;
      }
      fs.writeFileSync(deployPath, JSON.stringify(deployment, null, 2));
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
    const deployment = { ...JSON.parse(fs.readFileSync(deployPath, 'utf-8')), ...fields, updated_at: new Date().toISOString() };
    fs.writeFileSync(deployPath, JSON.stringify(deployment, null, 2));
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
      const content = fs.readFileSync(path.join(deployDir, file), 'utf-8');
      all.push(JSON.parse(content));
    }
  }
  all.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  return all;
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

module.exports = { create, read, updateState, patch, listAll, listByApp };
