const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const logger = require('./loggerService');
const deploymentService = require('./deploymentService');

const PIPELINE_TIMEOUT = 600000;
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const BASH_BIN = process.env.BASH_BIN || (process.platform === 'win32' && fs.existsSync(GIT_BASH) ? GIT_BASH : 'bash');
const toPosix = (p) => (process.platform === 'win32' && typeof p === 'string' ? p.replace(/\\/g, '/') : p);

const ENV_FILE_NAMES = { production: '.env.deployment', preview: '.env.preview', fork: '.env.fork' };

// kind: 'production' | 'preview' | 'fork' (see routes/env.js). An unknown kind gets NO env file, never production's.
function getEnvFilePath(repoName, kind = 'production') {
  const name = ENV_FILE_NAMES[kind];
  if (!name) return '';
  const candidate = path.join(config.REPOS_BASE_PATH, repoName, name);
  try {
    if (require('fs').existsSync(candidate)) return candidate;
  } catch {}
  return '';
}

function writeToLog(logFile, msg) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, `${msg}\n`, 'utf-8');
  } catch {}
}

function pipeTagged(readable, writable, deploymentId) {
  let buf = '';
  const tag = `[${deploymentId}] `;
  const emit = (line) => writable.write(line.includes(deploymentId) ? `${line}\n` : `${tag}${line}\n`);
  readable.on('data', (chunk) => {
    buf += chunk.toString('utf8').replace(/\r\n/g, '\n');
    const parts = buf.split('\n');
    buf = parts.pop();
    for (const line of parts) if (line) emit(line);
  });
  readable.on('end', () => { if (buf) emit(buf); });
}

// opts.envKind: which variables the deploy gets ('production' by default).
// opts.sourceSubdir: where the code is cloned under repos/<app>/ ('source' by default; a fork gets its own folder so
//                    its code never mixes with the upstream checkout).
function trigger(repoName, deploymentId, repoUrl, commitHash, hostPort, containerPort, healthPath, branch, opts = {}) {
  const scriptPath = path.join(config.SCRIPTS_PATH, 'pipeline.sh');
  const envFile = getEnvFilePath(repoName, opts.envKind || 'production');
  const logDir = path.join(config.REPOS_BASE_PATH, repoName, 'logs');
  const logFile = path.join(logDir, 'pipeline.log');

  const env = Object.assign({}, process.env, {
    BACKEND_URL: config.BACKEND_URL,
    SENTINEL_API_KEY: config.SENTINEL_API_KEY,
    REPOS_DIR: toPosix(config.REPOS_BASE_PATH),
    BASE_DOMAIN: config.BASE_DOMAIN,
    NODE_BIN: toPosix(process.execPath), // the Pre-flight Guard runs with the same node as the server
    ROLLBACK_TARGET_IMAGE: '', // a normal deploy must never inherit a rollback target
    // Private repositories: the person's GitHub token reaches git through the environment only (never a URL or a file).
    ...require('./githubService').gitAuthEnv(require('./githubService').tokenForApp(repoName, opts.gitUserId), repoUrl),
    // How apps get their address: tunnel (Cloudflare), nginx, or none (no base domain). See scripts/pipeline.sh.
    ROUTING_MODE: require('./domainService').routingMode(),
    // The app's own production branch (empty = main or master), and the real git branch to check out when the
    // deploy's name differs from it (a fork's preview is named "<owner>-<branch>").
    PRODUCTION_BRANCH: (require('./teamService').appSettings(repoName) || {}).production_branch || '',
    GIT_BRANCH: /^[A-Za-z0-9._/-]{1,100}$/.test(opts.gitBranch || '') && !String(opts.gitBranch).startsWith('-') && !String(opts.gitBranch).includes('..') ? opts.gitBranch : '',
    // Only "source" or "source-<slug>": it becomes a folder name inside the app's directory.
    SOURCE_SUBDIR: /^source(-[a-z0-9-]{1,60})?$/.test(opts.sourceSubdir || '') ? opts.sourceSubdir : 'source',
  });

  let timeoutId;

  let child;
  try {
    child = spawn(BASH_BIN, ['./pipeline.sh', repoName, deploymentId, repoUrl, commitHash, hostPort, containerPort, healthPath, toPosix(envFile), branch || ''], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      cwd: config.SCRIPTS_PATH,
    });
  } catch (err) {
    logger.log(repoName, 'ERROR', deploymentId, `Failed to spawn pipeline: ${err.message}`);
    writeToLog(logFile, `[ERROR] Failed to spawn pipeline: ${err.message}`);
    deploymentService.updateState(deploymentId, 'FAILED_AT_SPAWN', `spawn error: ${err.message}`);
    return;
  }

  fs.mkdirSync(logDir, { recursive: true });
  const stream = fs.createWriteStream(logFile, { flags: 'a' });
  pipeTagged(child.stdout, stream, deploymentId);
  pipeTagged(child.stderr, stream, deploymentId);

  let exited = false;

  child.on('error', (err) => {
    logger.log(repoName, 'ERROR', deploymentId, `Pipeline process error: ${err.message}`);
    writeToLog(logFile, `[ERROR] Pipeline process error: ${err.message}`);
    if (!exited) {
      deploymentService.updateState(deploymentId, 'FAILED_AT_SPAWN', `process error: ${err.message}`);
    }
  });

  child.on('exit', (code, signal) => {
    exited = true;
    if (timeoutId) clearTimeout(timeoutId);

    const reason = signal
      ? `killed by signal ${signal}${signal === 'SIGTERM' ? ` (timeout after ${PIPELINE_TIMEOUT / 1000}s)` : ''}`
      : code !== 0 ? `exited with code ${code}` : '';

    if (code === 0) {
      logger.log(repoName, 'INFO', deploymentId, 'Pipeline completed successfully');
    } else {
      logger.log(repoName, 'WARN', deploymentId, `Pipeline exited: ${reason}`);
      writeToLog(logFile, `[WARN] Pipeline exited: ${reason}`);

      const deployment = deploymentService.read(deploymentId);
      if (deployment && (deployment.state === 'PENDING' || deployment.state === 'STARTED')) {
        deploymentService.updateState(deploymentId, 'FAILED_AT_SPAWN', reason);
      }
    }

    stream.end();
  });

  timeoutId = setTimeout(() => {
    if (!exited) {
      logger.log(repoName, 'WARN', deploymentId, `Pipeline timed out after ${PIPELINE_TIMEOUT / 1000}s — sending SIGTERM`);
      writeToLog(logFile, `[WARN] Pipeline timed out after ${PIPELINE_TIMEOUT / 1000}s — sending SIGTERM`);
      const dep = deploymentService.read(deploymentId);
      const timeoutState = !dep || dep.state === 'PENDING' || dep.state === 'STARTED' ? 'FAILED_AT_SPAWN' : 'FAILED';
      deploymentService.updateState(deploymentId, timeoutState, `timed out after ${PIPELINE_TIMEOUT / 1000}s`);
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch {
        try { child.kill('SIGTERM'); } catch {}
      }
    }
  }, PIPELINE_TIMEOUT);

  timeoutId.unref();

  child.unref();

  logger.log(repoName, 'INFO', deploymentId, 'Pipeline triggered');
}

// targetDeploymentId (optional): roll back to that deployment's image instead of the previous one.
function triggerRollback(repoName, deploymentId, hostPort, containerPort, healthPath, targetDeploymentId, onExit) {
  const healthUrl = `http://${process.env.HEALTH_HOST || 'localhost'}:${hostPort}${healthPath || '/health'}`;
  const scriptPath = path.join(config.SCRIPTS_PATH, 'rollback.sh');
  const logDir = path.join(config.REPOS_BASE_PATH, repoName, 'logs');
  const logFile = path.join(logDir, 'rollback.log');

  const env = Object.assign({}, process.env, {
    BACKEND_URL: config.BACKEND_URL,
    SENTINEL_API_KEY: config.SENTINEL_API_KEY,
    REPOS_DIR: toPosix(config.REPOS_BASE_PATH),
  });
  if (targetDeploymentId) {
    env.ROLLBACK_TARGET_IMAGE = `${repoName.toLowerCase()}:${targetDeploymentId}`; // same tag scheme as scripts/build.sh
  } else {
    delete env.ROLLBACK_TARGET_IMAGE; // never inherit one from the server's own environment
  }

  deploymentService.updateState(deploymentId, 'ROLLBACK_STARTED');

  let child;
  try {
    child = spawn(BASH_BIN, ['./rollback.sh', repoName, deploymentId, healthUrl, hostPort, containerPort], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      cwd: config.SCRIPTS_PATH,
    });
  } catch (err) {
    logger.log(repoName, 'ERROR', deploymentId, `Failed to spawn rollback: ${err.message}`);
    deploymentService.updateState(deploymentId, 'FAILED');
    if (onExit) try { onExit(false); } catch {}
    return;
  }

  fs.mkdirSync(logDir, { recursive: true });
  const stream = fs.createWriteStream(logFile, { flags: 'a' });
  pipeTagged(child.stdout, stream, deploymentId);
  pipeTagged(child.stderr, stream, deploymentId);

  let exited = false;

  child.on('error', (err) => {
    logger.log(repoName, 'ERROR', deploymentId, `Rollback process error: ${err.message}`);
    if (!exited) {
      deploymentService.updateState(deploymentId, 'FAILED');
      if (onExit) try { onExit(false); } catch {}
    }
  });

  child.on('exit', (code, signal) => {
    exited = true;
    const reason = signal ? `killed by signal ${signal}` : code !== 0 ? `exited with code ${code}` : '';
    if (code !== 0) {
      logger.log(repoName, 'WARN', deploymentId, `Rollback exited: ${reason}`);
      const dep = deploymentService.read(deploymentId);
      if (dep && dep.state === 'ROLLBACK_STARTED') {
        deploymentService.updateState(deploymentId, 'FAILED', reason);
      }
    }
    stream.end();
    if (onExit) try { onExit(code === 0); } catch {}
  });

  child.unref();

  logger.log(repoName, 'INFO', deploymentId, 'Rollback triggered');
}

module.exports = { trigger, triggerRollback };
