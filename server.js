const app = require('./src/app');
const config = require('./src/config');
const bcrypt = require('bcrypt');
const { getDb } = require('./src/db');
const authService = require('./src/services/authService');

const ADMIN_USERNAME = process.env.ADMIN_USERNAME;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

async function seedAdmin() {
  if (!ADMIN_USERNAME || !ADMIN_PASSWORD) {
    console.log('ADMIN_USERNAME/ADMIN_PASSWORD not set — skipping admin seed');
    return;
  }
  if (ADMIN_PASSWORD.length < 8) {
    console.error('ADMIN_PASSWORD must be at least 8 characters');
    return;
  }
  try {
    const db = getDb();
    const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(ADMIN_USERNAME);
    if (existing) {
      console.log(`Admin user "${ADMIN_USERNAME}" already exists`);
      return;
    }
    const hash = await bcrypt.hash(ADMIN_PASSWORD, 12);
    const apiKey = authService.generateApiKey();
    db.prepare(
      'INSERT INTO users (username, email, password_hash, api_key, role) VALUES (?, ?, ?, ?, ?)'
    ).run(ADMIN_USERNAME, `${ADMIN_USERNAME}@admin.local`, hash, apiKey, 'owner');
    console.log(`Admin user "${ADMIN_USERNAME}" created with role=owner`);
  } catch (err) {
    console.error('Admin seed failed:', err.message);
  }
}

process.on('uncaughtException', (err) => {
  console.error(`FATAL: Uncaught exception - ${err.message}`);
  console.error(err.stack);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error(`ERROR: Unhandled rejection - ${reason.message || reason}`);
  if (reason.stack) console.error(reason.stack);
});

let server;
let monitorChild = null;
let shuttingDown = false;

function startMonitors() {
  if (process.env.ENABLE_MONITORS === '0' || process.env.NODE_ENV === 'test') return;
  const fs = require('fs');
  const path = require('path');
  const { spawn } = require('child_process');
  const script = path.join(config.SCRIPTS_PATH, 'start-monitors.sh');
  if (!fs.existsSync(script)) return;
  const bashBin = process.platform === 'win32' ? (process.env.BASH_BIN || 'bash') : 'bash';
  const env = {
    ...process.env,
    REPOS_DIR: config.REPOS_BASE_PATH,
    DATA_PATH: config.DATA_PATH,
    SCRIPTS_PATH: config.SCRIPTS_PATH,
    BACKEND_URL: config.BACKEND_URL,
    SENTINEL_API_KEY: config.SENTINEL_API_KEY,
  };
  try {
    monitorChild = spawn(bashBin, ['./start-monitors.sh'], {
      cwd: config.SCRIPTS_PATH,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    console.warn(`Background monitor not started: ${err.message}`);
    return;
  }
  monitorChild.stdout.on('data', (d) => {
    for (const line of String(d).split(/\r?\n/).filter(Boolean)) console.log(`[monitor] ${line}`);
  });
  monitorChild.stderr.on('data', (d) => {
    for (const line of String(d).split(/\r?\n/).filter(Boolean)) console.warn(`[monitor] ${line}`);
  });
  monitorChild.on('error', (err) => {
    console.warn(`Background monitor error: ${err.message}`);
    monitorChild = null;
  });
  monitorChild.on('exit', (code) => {
    monitorChild = null;
    if (!shuttingDown && code !== 0) {
      setTimeout(startMonitors, 5000).unref();
    }
  });
  monitorChild.unref();
}

function shutdown(signal) {
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);
  if (monitorChild) { try { monitorChild.kill('SIGTERM'); } catch {} monitorChild = null; }
  try { require('./src/services/tunnelService').stopAllForShutdown(); } catch { /* none running */ }
  try { require('./src/services/nodeTunnel').stop(); } catch { /* not running */ }
  try { require('./src/services/centralService').stopHeartbeat(); } catch { /* not running */ }
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
  setTimeout(() => {
    console.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

function cleanupStaleDeployments() {
  try {
    // A pipeline is killed after 10 minutes, so a deployment idle for 15 in any running stage has lost its process.
    const cleaned = require('./src/services/deploymentService').failStale({ idleMs: 15 * 60000 });
    if (cleaned > 0) {
      console.log(`Cleaned ${cleaned} stale deployment(s)`);
    }
  } catch (err) {
    console.error('Stale deployment cleanup failed:', err.message);
  }
}

// Load the master encryption key before serving: a missing or broken key must stop the start,
// not surface later as "cannot decrypt" on the first env var read.
try {
  const info = require('./src/services/encryption').keyInfo();
  console.log(`Encryption keyring: ${info.file}${info.created ? ' (created now; back this file up)' : ''}, active key version ${info.active}${info.source === 'env' ? ' (ENCRYPTION_KEY)' : ''}`);
} catch (err) {
  console.error(`FATAL: ${err.message}`);
  process.exit(1);
}

seedAdmin().then(() => {
  cleanupStaleDeployments();
  setInterval(cleanupStaleDeployments, 300000);
  // Canary rollouts in progress (also after a restart): probe, widen, promote or abort.
  require('./src/services/canaryService').startWatcher();
  require('./src/services/tunnelService').startAll().catch(() => {});
  // Docker install: give apps deployed before nginx was in the image their server block, then start the tunnel
  require('./src/services/domainService').reconcileNginx().catch(() => []).then(() => require('./src/services/cloudflareService').startOnBoot()).catch(() => {});
  try { require('./src/services/centralService').startHeartbeat(); } catch { /* not linked */ }
  require('./src/services/nodeLogService').startCollector();

  // Re-apply quarantine containment on boot in case the host or Docker daemon restarted.
  try { require('./src/services/quarantineService').reapplyAll(); } catch { /* docker unavailable */ }

  startMonitors();

  server = app.listen(config.PORT, (err) => {
    if (err) {
      console.error(`FATAL: Failed to start server on port ${config.PORT} - ${err.message}`);
      process.exit(1);
    }
    console.log(`Sentinel backend running on port ${config.PORT}`);
    if (process.send) process.send('ready');
  });
});
