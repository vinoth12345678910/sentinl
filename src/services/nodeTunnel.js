// The one Cloudflare tunnel of this server: `cloudflared tunnel run`, kept alive.
//
// Unlike a per-app quick tunnel this one carries every app and the dashboard, so it restarts forever with a growing
// pause (2 s, 4 s ... at most 60 s) instead of giving up. The token goes in the environment (not the command line, so
// process listings never show it).

const { spawn } = require('child_process');
const logger = require('./loggerService');

const READY_RE = /Registered tunnel connection/i;
const MAX_PAUSE_MS = 60000;

let child = null;
let timer = null;
let stopping = false;
let state = { status: 'stopped', pid: null, since: null, restarts: 0, error: null };

const bin = () => process.env.CLOUDFLARED_BIN || 'cloudflared';
const pause = (n) => Math.min(MAX_PAUSE_MS, 2000 * 2 ** n);

function launch(token) {
  let tail = '';
  let me;
  try {
    me = spawn(bin(), ['tunnel', '--no-autoupdate', 'run'], {
      env: { ...process.env, TUNNEL_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    state = { ...state, status: 'error', error: err.message };
    return;
  }
  child = me;
  state = { ...state, status: 'starting', pid: me.pid, error: null };
  const onData = (buf) => {
    const text = buf.toString();
    tail = (tail + text).slice(-1500);
    if (READY_RE.test(text) && state.status !== 'running') {
      state = { ...state, status: 'running', since: new Date().toISOString(), restarts: 0, error: null };
      logger.log('cloudflare', 'INFO', '-', 'The Cloudflare tunnel is connected');
    }
  };
  me.stdout.on('data', onData);
  me.stderr.on('data', onData);
  me.on('error', (err) => {
    if (child !== me) return;
    state = { ...state, status: 'error', pid: null, error: err.code === 'ENOENT' ? 'cloudflared is not installed on this server' : err.message };
  });
  me.on('exit', (code) => {
    // A process that was replaced or stopped on purpose is not a crash (its exit arrives after start()/stop() ran).
    if (child !== me) return;
    child = null;
    if (stopping) return;
    const last = tail.trim().split('\n').pop() || '';
    state = { ...state, status: 'restarting', pid: null, error: `cloudflared exited (${code})${last ? `: ${last.slice(0, 160)}` : ''}` };
    const wait = pause(state.restarts);
    state.restarts += 1;
    timer = setTimeout(() => { timer = null; if (!stopping) launch(token); }, wait);
    timer.unref();
  });
}

function start(token) {
  stop();
  stopping = false;
  state = { status: 'starting', pid: null, since: null, restarts: 0, error: null };
  launch(token);
}

function stop() {
  stopping = true;
  if (timer) { clearTimeout(timer); timer = null; }
  if (child) { try { child.kill('SIGTERM'); } catch { /* already gone */ } child = null; }
  state = { status: 'stopped', pid: null, since: null, restarts: 0, error: null };
}

function status() { return { ...state }; }

module.exports = { start, stop, status };
