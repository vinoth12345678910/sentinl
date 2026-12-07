// Run: node desktop/test/instances.test.js — the desktop app's server list (no Electron needed)
const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path'); const http = require('http');
const inst = require('../lib/instances');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sntl-desk-')); const file = path.join(dir, 'x', 'instances.json');
let n = 0; const ok = (m) => { n++; console.log(`ok   ${m}`); };
assert.strictEqual(inst.normalizeUrl('sentinel.example.com'), 'https://sentinel.example.com'); ok('a bare host becomes https');
assert.strictEqual(inst.normalizeUrl('https://a.example.com/path?x=1'), 'https://a.example.com'); ok('only the origin is kept');
assert.strictEqual(inst.normalizeUrl('http://a.example.com'), null); ok('plain http to the internet is refused');
assert.strictEqual(inst.normalizeUrl('http://192.168.1.5:3000'), 'http://192.168.1.5:3000'); ok('plain http works on a private network');
for (const bad of ['', 'javascript:alert(1)', 'file:///etc/passwd', 'https://user:pw@a.example.com', 'ftp://a.example.com']) assert.strictEqual(inst.normalizeUrl(bad), null, bad); ok('script, file, ftp and credential URLs are refused');
const a = inst.add(file, { name: 'prod', url: 'https://p.example.com' });
assert.throws(() => inst.add(file, { url: 'p.example.com' }), /already/); ok('the same server is not added twice');
assert.strictEqual(inst.load(file).length, 1); assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600); ok('saved with mode 600');
inst.remove(file, a.id); assert.strictEqual(inst.load(file).length, 0); ok('remove works');
fs.writeFileSync(file, '{bad'); assert.deepStrictEqual(inst.load(file), []); ok('a damaged file reads as an empty list');
const srv = http.createServer((q, r) => { r.writeHead(q.url === '/health' ? 200 : 404); r.end('{}'); });
srv.listen(0, '127.0.0.1', async () => {
  const u = `http://127.0.0.1:${srv.address().port}`;
  assert.strictEqual(await inst.ping(u), true); assert.strictEqual(await inst.ping('http://127.0.0.1:1'), false); ok('ping tells a live server from a dead one');
  srv.close(); fs.rmSync(dir, { recursive: true, force: true }); console.log(`\nall ${n} desktop tests passed`);
});
