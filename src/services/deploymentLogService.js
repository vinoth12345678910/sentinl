const fs = require('fs');
const path = require('path');
const config = require('../config');
const { validateRepoName, validateDeploymentId } = require('../middleware/validateInput');

const MAX_LINES = 500;
const MAX_READ_BYTES = 512 * 1024;

function getLogPaths(repoName) {
  const logDir = path.join(config.REPOS_BASE_PATH, repoName, 'logs');
  return [
    path.join(logDir, 'sentinel.log'),
    path.join(logDir, 'pipeline.log'),
    path.join(logDir, 'rollback.log'),
  ];
}

function readBoundedLines(logPath) {
  const st = fs.statSync(logPath);
  if (st.size <= MAX_READ_BYTES) {
    return fs.readFileSync(logPath, 'utf-8').split('\n').filter(Boolean);
  }
  const fd = fs.openSync(logPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(MAX_READ_BYTES);
    fs.readSync(fd, buf, 0, MAX_READ_BYTES, st.size - MAX_READ_BYTES);
    const parts = buf.toString('utf-8').split('\n');
    return parts.slice(1).filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

function readLogs(deploymentId) {
  if (!validateDeploymentId(deploymentId)) return [];
  const reposDir = config.REPOS_BASE_PATH;
  if (!fs.existsSync(reposDir)) return [];

  const repos = fs.readdirSync(reposDir);
  for (const repo of repos) {
    if (!validateRepoName(repo)) continue;
    const deployPath = path.join(reposDir, repo, 'deployments', `${deploymentId}.json`);
    if (!fs.existsSync(deployPath)) continue;

    try {
      const deployment = JSON.parse(fs.readFileSync(deployPath, 'utf-8'));
      const repoName = deployment.repo_name;
      if (!validateRepoName(repoName)) return [];
      const logPaths = getLogPaths(repoName);
      const lines = [];

      for (const logPath of logPaths) {
        if (!fs.existsSync(logPath)) continue;
        for (const line of readBoundedLines(logPath)) {
          if (line.includes(deploymentId)) {
            lines.push(line);
          }
        }
      }

      return lines.slice(-MAX_LINES);
    } catch (e) {
      return [];
    }
  }

  return [];
}

module.exports = { readLogs };
