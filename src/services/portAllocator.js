// Picks a host port for an app or preview.
//
// A port is only handed out when ALL of these hold:
//   - it is not Sentinel's own port,
//   - no other app or preview in the database already uses it,
//   - nothing on this machine is listening on it right now (checked by trying to bind it).
// Starts at 4000 so it can never land on the usual dev/Sentinel port 3000.

const net = require('net');
const config = require('../config');
const appConfigService = require('./appConfigService');

const START = 4000;
const MAX_TRIES = 2000;

function isFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen({ port, host: '0.0.0.0', exclusive: true });
  });
}

/** Ports already promised to apps and previews, except those of `exceptRepo`'s main port. */
function reservedPorts(exceptRepo) {
  const used = new Set([config.PORT]);
  for (const c of appConfigService.getAllAppConfigs()) {
    if (c.host_port && c.repo_name !== exceptRepo) used.add(Number(c.host_port));
    for (const p of Object.values(c.previews || {})) if (p && p.host_port) used.add(Number(p.host_port));
  }
  return used;
}

async function allocatePort(repoName, { start = START, isPortFree = isFree } = {}) {
  const used = reservedPorts(repoName);
  for (let port = Math.max(start, START), i = 0; i < MAX_TRIES && port <= 65535; port++, i++) {
    if (used.has(port)) continue;
    if (await isPortFree(port)) return port;
  }
  throw new Error('No free host port available');
}

module.exports = { allocatePort, isFree, reservedPorts, START };
