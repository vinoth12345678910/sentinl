// Safe-by-default startup settings. Called once from src/config.js, before anything reads process.env.
//
// 1. Secrets that must survive a restart (sign-in tokens, audit-chain key): taken from the environment when set,
//    otherwise generated ONCE and kept in <DATA_PATH>/secrets.json (mode 600). Without this every restart signed
//    everyone out and the audit chain could not be verified across restarts.
// 2. Safety switches that used to be off: turned on unless the operator set them explicitly.
//      SAFE_ROLLOUT=1   a new version must pass health checks before it replaces the live one
//      AUDIT_CHAIN=1    tamper-evident audit log
//      GUARD_MODE=block a commit with a leaked secret (or no Dockerfile) does not deploy
//      GUARD_ENV_DRIFT=1 warn about environment variables the code reads that are not set (local check, advisory only)
//    (GUARD_CVE=1, which asks osv.dev about your dependencies, stays opt-in: it sends package names and versions off the server.)
//    To opt out, set the variable yourself (for example SAFE_ROLLOUT=0 or GUARD_MODE=warn).
//
// Every child process (pipeline scripts) inherits these through process.env.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// SENTINEL_API_KEY (the pipeline's key) and GITHUB_WEBHOOK_SECRET are required to start; generating them here means a
// fresh install (Docker, npm) needs no configuration at all. The operator's own values always win.
const GENERATED_SECRETS = ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'AUDIT_CHAIN_KEY', 'SENTINEL_API_KEY', 'GITHUB_WEBHOOK_SECRET'];
const SAFE_DEFAULTS = { SAFE_ROLLOUT: '1', AUDIT_CHAIN: '1', GUARD_MODE: 'block', GUARD_ENV_DRIFT: '1' };

function secretsFile(dataPath) { return path.join(dataPath, 'secrets.json'); }

function readStore(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

function writeStore(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Returns { generated: [names created now], file }. Mutates process.env. */
function applyDefaults({ dataPath, env = process.env } = {}) {
  const dir = dataPath || env.DATA_PATH || path.join(__dirname, '..', '..', 'data');
  const file = secretsFile(dir);
  const generated = [];
  let store = null;

  for (const name of GENERATED_SECRETS) {
    if (env[name]) continue; // the operator's own value always wins
    if (!store) store = readStore(file);
    if (typeof store[name] !== 'string' || store[name].length < 32) {
      store[name] = crypto.randomBytes(32).toString('hex');
      generated.push(name);
    }
    env[name] = store[name];
  }
  if (generated.length) {
    try { writeStore(file, store); } catch (err) {
      // Could not persist (read-only disk?): the secrets still work for this run, but a restart will change them.
      console.error(`WARN: could not save generated secrets to ${file}: ${err.message}`);
    }
  }

  for (const [name, value] of Object.entries(SAFE_DEFAULTS)) {
    if (env[name] === undefined || env[name] === '') env[name] = value;
  }
  return { generated, file };
}

module.exports = { applyDefaults, GENERATED_SECRETS, SAFE_DEFAULTS };
