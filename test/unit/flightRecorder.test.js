// Run: node test/unit/flightRecorder.test.js
// Tests runtimeLogService, flightRecorder (detect/capture/save/handleCrash), and HTTP/SSE routes.
const assert = require('assert');
const cp = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-fr-'));
const REPOS = path.join(TMP, 'repos'); fs.mkdirSync(REPOS);
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
const SCRIPTS = path.join(TMP, 'scripts'); fs.mkdirSync(SCRIPTS);
fs.writeFileSync(path.join(SCRIPTS, 'rollback.sh'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });

Object.assign(process.env, {
  REPOS_BASE_PATH: REPOS,
  DATA_PATH: DATA,
  SCRIPTS_PATH: SCRIPTS,
  GITHUB_WEBHOOK_SECRET: 'x',
  SENTINEL_API_KEY: 'test-key-aaaaaaaaaaaaaaaa',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

const appConfigService = require('../../src/services/appConfigService');
const pipelineService = require('../../src/services/pipelineService');
const alertService = require('../../src/services/alertService');
const runtimeLogService = require('../../src/services/runtimeLogService');
const flightRecorder = require('../../src/services/flightRecorder');
const dbMod = require('../../src/db');
const { encrypt } = require('../../src/services/encryption');
const app = require('../../src/app');

const KEY = process.env.SENTINEL_API_KEY;
let base; let server; let failed = 0;
const results = [];
function t(name, fn) { results.push([name, fn]); }
const api = (method, url, { auth = true, body } = {}) =>
  fetch(base + url, {
    method,
    headers: Object.assign(
      auth ? { 'x-api-key': KEY } : {},
      body !== undefined ? { 'Content-Type': 'application/json' } : {},
    ),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

function withSpawnSyncStub(handler, fn) {
  const real = cp.spawnSync;
  cp.spawnSync = (cmd, args, opts) => {
    const out = handler(cmd, args, opts);
    return out !== undefined ? out : real(cmd, args, opts);
  };
  try { return fn(); } finally { cp.spawnSync = real; }
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

function seedDeployment(repo, id, state, commitHash, createdAt) {
  const dir = path.join(REPOS, repo, 'deployments');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    deployment_id: id,
    repo_name: repo,
    branch: 'main',
    commit_hash: commitHash,
    state,
    created_at: createdAt,
    updated_at: createdAt,
    failure_reason: null,
  }));
}

let goodSha; let badSha;

// ---- runtimeLogService ----

t('getRecentLogs merges stdout+stderr and redacts patterns + app env secrets', () => {
  const secretVal = 'super-secret-db-pass-9876';
  dbMod.getDb().prepare('INSERT OR REPLACE INTO app_env_vars (repo_name, key, value_encrypted) VALUES (?, ?, ?)')
    .run('myapp', 'DB_PASS', encrypt(secretVal));

  const lines = withSpawnSyncStub((cmd, args) => {
    if (cmd !== 'docker') return undefined;
    assert.deepStrictEqual(args, ['logs', '--timestamps', '--tail', '10', 'myapp']);
    return {
      status: 0,
      stdout: `2026-12-04T10:00:01.000Z boot ok\n2026-12-04T10:00:02.000Z key=AKIAABCDEFGHIJKLMNOP\n2026-12-04T10:00:04.000Z secret=${secretVal}\n`,
      stderr: '2026-12-04T10:00:03.000Z Error: crash with password=hunter2\n',
    };
  }, () => runtimeLogService.getRecentLogs('myapp', 10));

  assert.strictEqual(lines.length, 4);
  assert.strictEqual(lines[0], '[2026-12-04 10:00:01] boot ok');
  assert.ok(lines[2].startsWith('[2026-12-04 10:00:03] Error: crash'), 'stdout and stderr should be chronologically sorted');
  assert.ok(!lines.join('\n').includes('AKIAABCDEFGHIJKLMNOP'));
  assert.ok(!lines.join('\n').includes(secretVal));
  assert.ok(!lines.join('\n').includes('hunter2'));
});

t('getRecentLogs rejects unsafe repo names and returns [] on docker error', () => {
  assert.throws(() => runtimeLogService.getRecentLogs('../bad'), /Invalid repository name/);
  const lines = withSpawnSyncStub(
    (cmd) => (cmd === 'docker' ? { status: 1, stdout: '', stderr: 'no such container' } : undefined),
    () => runtimeLogService.getRecentLogs('myapp'),
  );
  assert.deepStrictEqual(lines, []);
});

t('streamLogs streams redacted chunks and kills child on disconnect', () => {
  const fakeChild = makeFakeChild();
  const realSpawn = cp.spawn;
  cp.spawn = () => fakeChild;

  const chunks = [];
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.writeHead = (code) => { res.statusCode = code; res.headersSent = true; };
  res.write = (c) => chunks.push(c);
  res.end = () => { res.writableEnded = true; };

  try {
    const stop = runtimeLogService.streamLogs('myapp', res);
    fakeChild.stdout.emit('data', Buffer.from('hello '));
    fakeChild.stdout.emit('data', Buffer.from('world\npassword=topsecret123\n'));
    fakeChild.stderr.emit('data', Buffer.from('boom\n'));
    res.emit('close');
    stop(); // idempotent
  } finally {
    cp.spawn = realSpawn;
  }

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(fakeChild.killed, true);
  const text = chunks.join('');
  assert.ok(text.includes('"type":"connected"'));
  assert.ok(text.includes('hello world'));
  assert.ok(text.includes('boom'));
  assert.ok(!text.includes('topsecret123'));
});

// ---- detectCrash ----

t('detectCrash identifies oom, restart_loop, exit_code, health_fail, and healthy', () => {
  fs.writeFileSync(path.join(REPOS, 'myapp', 'active_container.txt'), 'myapp\n');

  const check = (stdout, opts) => withSpawnSyncStub(
    (cmd) => (cmd === 'docker' ? { status: 0, stdout, stderr: '' } : undefined),
    () => flightRecorder.detectCrash('myapp', opts),
  );

  assert.deepStrictEqual(
    check('{"Running":false,"OOMKilled":true,"ExitCode":137,"Status":"exited"}\t0'),
    { reason: 'oom', exit_code: 137, oom_killed: true },
  );
  assert.deepStrictEqual(
    check('{"Running":true,"OOMKilled":false,"ExitCode":1,"Status":"restarting","Restarting":true}\t1'),
    { reason: 'restart_loop', exit_code: 1, oom_killed: false },
  );
  assert.deepStrictEqual(
    check('{"Running":true,"OOMKilled":false,"ExitCode":0,"Status":"running"}\t4'),
    { reason: 'restart_loop', exit_code: 0, oom_killed: false },
  );
  assert.deepStrictEqual(
    check('{"Running":false,"OOMKilled":false,"ExitCode":1,"Status":"exited"}\t0'),
    { reason: 'exit_code', exit_code: 1, oom_killed: false },
  );
  assert.deepStrictEqual(
    check('{"Running":true,"OOMKilled":false,"ExitCode":0,"Status":"running"}\t0', { healthFailed: true }),
    { reason: 'health_fail', exit_code: 0, oom_killed: false },
  );
  assert.strictEqual(
    check('{"Running":true,"OOMKilled":false,"ExitCode":0,"Status":"running"}\t0'),
    null,
  );
});

t('detectCrash returns null when no active_container.txt exists or app is quarantined', () => {
  assert.strictEqual(flightRecorder.detectCrash('unstarted'), null);

  const marker = path.join(REPOS, 'myapp', 'quarantined.txt');
  fs.writeFileSync(marker, 'quarantined\n');
  try {
    const res = withSpawnSyncStub(
      (cmd) => (cmd === 'docker' ? { status: 0, stdout: '{"Running":false,"OOMKilled":true,"ExitCode":137}\t0', stderr: '' } : undefined),
      () => flightRecorder.detectCrash('myapp'),
    );
    assert.strictEqual(res, null);
  } finally {
    fs.unlinkSync(marker);
  }
});

// ---- captureAutopsy + SQLite + commit diff ----

t('captureAutopsy collects redacted logs + real git diff and round-trips through SQLite', () => {
  const aut = withSpawnSyncStub((cmd, args) => {
    if (cmd === 'docker' && args[0] === 'logs') {
      return { status: 0, stdout: 'line1\nAKIAABCDEFGHIJKLMNOP\n', stderr: 'FATAL: OOM\n' };
    }
    return undefined;
  }, () => flightRecorder.captureAutopsy('myapp', 'deploy-myapp-2', { reason: 'oom', exit_code: 137, oom_killed: true, drill: true }));

  assert.ok(aut.id.startsWith('aut_'));
  assert.strictEqual(aut.reason, 'oom');
  assert.strictEqual(aut.oom_killed, true);
  assert.strictEqual(aut.drill, true);
  assert.ok(!aut.log_tail.join('\n').includes('AKIAABCDEFGHIJKLMNOP'));
  assert.strictEqual(aut.commit.good, goodSha);
  assert.strictEqual(aut.commit.bad, badSha);
  assert.deepStrictEqual(aut.commit.changed_files, ['server.js']);
  assert.ok(aut.commit.diff_stat.includes('server.js'));

  const saved = flightRecorder.saveAutopsy(aut);
  const fetched = flightRecorder.getAutopsy(saved.id);
  assert.deepStrictEqual(fetched, saved);
  assert.strictEqual(flightRecorder.listAutopsies('myapp')[0].id, saved.id);
});

// ---- handleCrash ----

t('handleCrash saves autopsy, triggers rollback to previous version, updates rollback_status, and tolerates alert stub', () => {
  const rollbacks = [];
  const realRollback = pipelineService.triggerRollback;
  pipelineService.triggerRollback = (repo, depId, hp, cpPort, hPath, targetId, onExit) => {
    rollbacks.push({ repo, depId, targetId });
    if (onExit) onExit(true);
  };

  let saved;
  try {
    saved = withSpawnSyncStub((cmd, args) => {
      if (cmd === 'docker' && args[0] === 'logs') return { status: 0, stdout: 'crashed\n', stderr: '' };
      if (cmd === 'docker' && args[0] === 'images') return { status: 0, stdout: 'myapp:deploy-myapp-1\nmyapp:deploy-myapp-2\n', stderr: '' };
      return undefined;
    }, () => flightRecorder.handleCrash('myapp', 'deploy-myapp-2', { reason: 'exit_code', exit_code: 1, oom_killed: false }));
  } finally {
    pipelineService.triggerRollback = realRollback;
  }

  assert.strictEqual(rollbacks.length, 1);
  assert.strictEqual(rollbacks[0].targetId, 'deploy-myapp-1');
  const latest = flightRecorder.getAutopsy(saved.id);
  assert.strictEqual(latest.rolled_back_to, 'deploy-myapp-1');
  assert.strictEqual(latest.rollback_status, 'success');
  assert.strictEqual(latest.alert_sent, false); // alertService is still a stub
});

t('handleCrash with recovered=true (Docker already restarted the app) records the autopsy and alerts, but does NOT roll back', () => {
  const rollbacks = [];
  const realRollback = pipelineService.triggerRollback;
  pipelineService.triggerRollback = (repo, depId) => { rollbacks.push({ repo, depId }); };
  let saved;
  try {
    saved = withSpawnSyncStub((cmd, args) => {
      if (cmd === 'docker' && args[0] === 'logs') return { status: 0, stdout: 'crashed once\n', stderr: '' };
      if (cmd === 'docker' && args[0] === 'images') return { status: 0, stdout: 'myapp:deploy-myapp-1\nmyapp:deploy-myapp-2\n', stderr: '' };
      return undefined;
    }, () => flightRecorder.handleCrash('myapp', 'deploy-myapp-2', { reason: 'oom', exit_code: 137, oom_killed: true, recovered: true }));
  } finally {
    pipelineService.triggerRollback = realRollback;
  }
  assert.strictEqual(rollbacks.length, 0, 'a crash the platform recovered from must not replace the running version');
  const latest = flightRecorder.getAutopsy(saved.id);
  assert.strictEqual(latest.reason, 'oom');
  assert.strictEqual(latest.rolled_back_to, null);
  assert.strictEqual(latest.rollback_status, 'none');
});

t('handleCrash marks alert_sent true when alertService.sendCrashAlert succeeds', () => {
  const realAlert = alertService.sendCrashAlert;
  const realRollback = pipelineService.triggerRollback;
  const alerted = [];
  alertService.sendCrashAlert = (aut) => { alerted.push(aut); };
  pipelineService.triggerRollback = (_r, _d, _h, _c, _p, _t, onExit) => { if (onExit) onExit(true); };

  let saved;
  try {
    saved = withSpawnSyncStub((cmd, args) => {
      if (cmd === 'docker' && args[0] === 'logs') return { status: 0, stdout: 'drill\n', stderr: '' };
      return undefined;
    }, () => flightRecorder.handleCrash('myapp', 'deploy-myapp-2', { reason: 'exit_code', exit_code: 137, drill: true }));
  } finally {
    alertService.sendCrashAlert = realAlert;
    pipelineService.triggerRollback = realRollback;
  }

  assert.strictEqual(alerted.length, 1);
  assert.strictEqual(alerted[0].drill, true);
  assert.strictEqual(flightRecorder.getAutopsy(saved.id).alert_sent, true);
});

// ---- HTTP + SSE API routes ----

t('logs and autopsy endpoints enforce auth and input validation', async () => {
  assert.strictEqual((await api('GET', '/apps/myapp/logs', { auth: false })).status, 401);
  assert.strictEqual((await api('GET', '/apps/myapp/autopsies', { auth: false })).status, 401);
  assert.strictEqual((await api('GET', '/autopsies/aut_123', { auth: false })).status, 401);
  assert.strictEqual((await api('GET', '/apps/bad%20name/logs')).status, 400);
  assert.strictEqual((await api('GET', '/autopsies/..%2Fetc')).status, 400);
  assert.strictEqual((await api('GET', '/autopsies/aut_doesnotexist')).status, 404);
});

t('GET /apps/:repo/logs returns redacted runtime logs', async () => {
  const real = cp.spawnSync;
  cp.spawnSync = (cmd, args, opts) => (cmd === 'docker' ? { status: 0, stdout: 'ok\npassword=secret999\n', stderr: '' } : real(cmd, args, opts));
  try {
    const r = await api('GET', '/apps/myapp/logs?tail=50');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.repo_name, 'myapp');
    assert.strictEqual(r.body.logs[0], 'ok');
    assert.ok(!r.body.logs[1].includes('secret999'));
  } finally {
    cp.spawnSync = real;
  }
});

t('POST /apps/:repo/crashes creates autopsy retrievable via list and detail endpoints', async () => {
  const realRollback = pipelineService.triggerRollback;
  pipelineService.triggerRollback = (_r, _d, _h, _c, _p, _t, onExit) => { if (onExit) onExit(true); };
  const realSync = cp.spawnSync;
  cp.spawnSync = (cmd, args, opts) => (cmd === 'docker' && args[0] === 'logs' ? { status: 0, stdout: 'boom\n', stderr: '' } : realSync(cmd, args, opts));
  try {
    const created = await api('POST', '/apps/myapp/crashes', {
      body: { deployment_id: 'deploy-myapp-2', reason: 'oom', exit_code: 137, oom_killed: true },
    });
    assert.strictEqual(created.status, 201);
    assert.ok(created.body.id.startsWith('aut_'));

    const list = await api('GET', '/apps/myapp/autopsies');
    assert.strictEqual(list.status, 200);
    assert.ok(list.body.some((a) => a.id === created.body.id));

    const detail = await api('GET', `/autopsies/${created.body.id}`);
    assert.strictEqual(detail.status, 200);
    assert.strictEqual(detail.body.reason, 'oom');

    // AI explain is off by default (returns unavailable without calling Anthropic)
    const off = await api('POST', `/autopsies/${created.body.id}/explain`);
    assert.strictEqual(off.status, 200);
    assert.strictEqual(off.body.status, 'unavailable');

    // AI explain works and persists when AI_ROOT_CAUSE=1 + ANTHROPIC_API_KEY
    const realFetch = global.fetch;
    process.env.AI_ROOT_CAUSE = '1';
    process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
    global.fetch = async (url, opts) => {
      if (String(url).includes('anthropic.com')) {
        return { ok: true, json: async () => ({ content: [{ type: 'text', text: 'Likely OOM after server.js change.' }] }) };
      }
      return realFetch(url, opts);
    };
    try {
      const explained = await api('POST', `/autopsies/${created.body.id}/explain`);
      assert.strictEqual(explained.status, 200);
      assert.strictEqual(explained.body.status, 'ok');
      assert.strictEqual(explained.body.ai_root_cause, 'Likely OOM after server.js change.');
      assert.strictEqual(flightRecorder.getAutopsy(created.body.id).ai_root_cause, 'Likely OOM after server.js change.');
    } finally {
      global.fetch = realFetch;
      delete process.env.AI_ROOT_CAUSE;
      delete process.env.ANTHROPIC_API_KEY;
    }
  } finally {
    pipelineService.triggerRollback = realRollback;
    cp.spawnSync = realSync;
  }
});

t('GET /apps/:repo/logs/stream streams SSE events and closes cleanly', async () => {
  const fakeChild = makeFakeChild();
  const realSpawn = cp.spawn;
  cp.spawn = () => fakeChild;
  try {
    const data = await new Promise((resolve, reject) => {
      const req = http.get(`${base}/apps/myapp/logs/stream`, { headers: { 'x-api-key': KEY } }, (res) => {
        assert.strictEqual(res.statusCode, 200);
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('hello-sse')) {
            req.destroy();
            resolve(buf);
          }
        });
        setTimeout(() => {
          fakeChild.stdout.emit('data', Buffer.from('hello-sse\n'));
        }, 30);
      });
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
    });
    assert.ok(data.includes('"type":"connected"'));
    assert.ok(data.includes('hello-sse'));
  } finally {
    cp.spawn = realSpawn;
  }
});

(async () => {
  // Seed a real 2-commit git repo in repos/myapp/source so commit diff is tested for real.
  const srcDir = path.join(REPOS, 'myapp', 'source');
  fs.mkdirSync(srcDir, { recursive: true });
  const git = (...args) => cp.execFileSync('git', ['-C', srcDir, ...args], { encoding: 'utf8' }).trim();
  git('init');
  git('config', 'user.email', 'test@sentinel.local');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(srcDir, 'server.js'), 'console.log("v1");\n');
  git('add', '.');
  git('commit', '-m', 'v1');
  goodSha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(srcDir, 'server.js'), 'throw new Error("boom");\n');
  git('add', '.');
  git('commit', '-m', 'v2');
  badSha = git('rev-parse', 'HEAD');

  appConfigService.createAppConfig('myapp', 'https://github.com/x/myapp');
  appConfigService.updateAppConfig('myapp', { host_port: 8080, container_port: 3000, health_path: '/health' });
  seedDeployment('myapp', 'deploy-myapp-1', 'SUCCESS', goodSha, '2026-01-01T00:00:00Z');
  seedDeployment('myapp', 'deploy-myapp-2', 'SUCCESS', badSha, '2026-01-02T00:00:00Z');
  fs.writeFileSync(path.join(REPOS, 'myapp', 'active_image.txt'), 'myapp:deploy-myapp-2\n');
  fs.writeFileSync(path.join(REPOS, 'myapp', 'previous_image.txt'), 'myapp:deploy-myapp-1\n');

  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  for (const [name, fn] of results) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n     ${e.message}`); }
  }
  server.close();
  dbMod.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  if (failed) { console.error(`${failed} test(s) failed`); process.exit(1); }
  console.log('all flightRecorder tests passed');
  process.exit(0);
})();
