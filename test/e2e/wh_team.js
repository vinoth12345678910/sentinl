// Signed GitHub-style push webhook to Sentinel for the Team test repo.
// usage: WHS=<webhook secret> node wh_team.js <ref> <after> [flags: deleted,nosig,badsig,badurl,stranger,badhash]
const crypto = require('crypto'); const http = require('http');
const [ref, after, flags = ''] = process.argv.slice(2); const f = new Set(flags.split(',').filter(Boolean));
const repo = { name: 'Team', full_name: f.has('stranger') ? 'someone-else/Team' : 'vinoth12345678910/Team', clone_url: f.has('badurl') ? 'https://evil.example/Team.git' : 'https://github.com/vinoth12345678910/Team.git' };
const payload = { ref, after: f.has('badhash') ? 'zzzz' : after, repository: repo, pusher: { name: 'team-test' }, ...(f.has('deleted') ? { deleted: true } : {}) };
const body = Buffer.from(JSON.stringify(payload));
const headers = { 'content-type': 'application/json', 'content-length': body.length };
if (!f.has('nosig')) headers['x-hub-signature-256'] = f.has('badsig') ? 'sha256=' + '0'.repeat(64) : 'sha256=' + crypto.createHmac('sha256', process.env.WHS).update(body).digest('hex');
const r = http.request({ host: 'localhost', port: 3100, path: '/webhook', method: 'POST', headers }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => console.log(res.statusCode)); });
r.on('error', () => console.log('000')); r.end(body);
