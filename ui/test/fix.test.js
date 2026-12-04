// Test for the repair path of the doctor script: after --fix repaired the cache cluster, the
// run ends with the cache test (a MISS, then a HIT), also without --probe-cache.
// Run: cd ui && npm test   (needs bash, curl, jq and python3; a stub aws and ssh first on PATH,
// a mock cache-cluster admin API and a mock gateway on 127.0.0.1, and a pseudo-terminal that
// answers the script's "restart?" question; no AWS, nothing outside a temp folder)
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const DOCTOR = path.join(here, '..', '..', 'aigw-doctor.sh');
const PORT = Number(process.env.TEST_PORT || 4599);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigw-fix-test-'));
const restarted = path.join(dir, 'restarted'); // exists once the stub ssh ran the restart
let admin;
let gw;
let requests = []; // what the mock gateway was asked: "<cache type> <key>"
let keys = new Set(); // temporary API keys that exist
let made = 0;
let python = true;
try { execFileSync('python3', ['-c', 'import pty']); } catch { python = false; }

before(async () => {
  fs.mkdirSync(path.join(dir, 'bin'));
  // aws: the sign-in check and the two secrets (cache admin, gateway admin).
  fs.writeFileSync(path.join(dir, 'bin', 'aws'), `#!/bin/sh
case "$1 $2" in
  "sts get-caller-identity") echo "arn:aws:iam::000000000000:user/tester" ;;
  "secretsmanager get-secret-value") echo "admin:pw" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  // ssh: every remote script "runs" without output; the restart brings the cache cluster back.
  fs.writeFileSync(path.join(dir, 'bin', 'ssh'), `#!/bin/sh
script=$(cat)
case "$script" in *"systemctl restart couchbase-server"*) touch '${restarted}'; echo active ;; esac
exit 0
`, { mode: 0o755 });

  // The cache cluster's admin API: down until couchbase-server was restarted.
  admin = http.createServer((req, res) => {
    const send = (code, body) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (!fs.existsSync(restarted)) return send(503, {});
    if (req.url === '/pools/default') return send(200, { nodes: [{ hostname: 'cb.example.test:8091', status: 'healthy', clusterMembership: 'active' }] });
    return send(200, { basicStats: { quotaPercentUsed: 10, diskUsed: 1048576, itemCount: 1 } });
  });
  await new Promise((resolve) => admin.listen(PORT + 7, '127.0.0.1', resolve));

  // The gateway: temporary keys can be made and deleted, a request needs one that exists, and
  // the cache answers HIT only once the cache cluster is back.
  const seen = new Set();
  gw = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (code, body, headers = {}) => res.writeHead(code, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
      if (req.method === 'POST' && req.url === '/v1/apikeys') {
        made += 1;
        keys.add(`tmp-${made}`);
        return send(201, { apiKey: `tmp-${made}`, keyId: `tmp-${made}` });
      }
      if (req.method === 'DELETE' && req.url.startsWith('/v1/apikeys/')) {
        keys.delete(req.url.split('/').pop());
        return send(204, {});
      }
      const key = String(req.headers.authorization || '').replace(/^Bearer /, '');
      if (!keys.has(key) && key !== 'own-key') return send(401, { error: { code: 'unauthorized', message: 'no such key' } });
      if (req.url === '/v1/info') return send(200, { version: '1.0.0' });
      const asked = JSON.parse(raw);
      const type = req.headers['x-cb-cache'] || 'none';
      requests.push(`${type} ${key}`);
      const id = `${type} ${asked.messages[0].content}`;
      const xcache = type === 'none' ? {} : { 'X-Cache': fs.existsSync(restarted) && seen.has(id) ? 'HIT' : 'MISS' };
      seen.add(id);
      return send(200, { choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }, xcache);
    });
  });
  await new Promise((resolve) => gw.listen(PORT + 8, '127.0.0.1', resolve));

  fs.writeFileSync(path.join(dir, 'cache.config.json'), JSON.stringify({
    adminConfig: { adminKey: 'gateway-admin-secret' },
    modelServiceStoreConfig: { couchbaseConnectString: 'couchbases://cb.example.test', defaults: { dbCredKey: '11111111-2222-4333-8444-555555555555_cred', cacheKeyspace: 'cache._default._default' } },
    modelConfig: { models: [
      { id: 'cccc', modelName: 'chat-model', kind: 'text-generation', cacheConfig: { isEnabled: true, standardCache: { isEnabled: true } } },
      { id: 'eeee', modelName: 'plain-model', kind: 'text-generation' },
    ] },
  }));
});

after(() => {
  admin?.close();
  gw?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// run: the doctor on a pseudo-terminal, with the stubs first on PATH.
function run(mode, ...args) {
  fs.rmSync(restarted, { force: true });
  requests = [];
  keys = new Set();
  return new Promise((resolve) => {
    execFile('python3', [path.join(here, 'onpty.py'), '/bin/bash', DOCTOR, '-c', path.join(dir, 'cache.config.json'), mode,
      '--region', 'us-east-1', '--cb-ssh', 'ec2-user@cb.example.test', '--aigw-ssh', 'ec2-user@gw.example.test',
      '--admin-url', `http://127.0.0.1:${PORT + 7}`, '--aigw-url', `http://127.0.0.1:${PORT + 8}`, '--no-log', ...args],
    { env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, NO_COLOR: '1', AIGW_API_KEY: '' }, maxBuffer: 8 * 1024 * 1024 },
    // On a terminal the script colours its output: the colour codes and carriage returns are dropped.
    (err, stdout, stderr) => resolve(`${stdout}${stderr}`.replace(/\x1B\[[0-9;]*m/g, '').replace(/\r/g, '')));
  });
}

test('--fix restarts the cache cluster and then confirms a cache HIT, without --probe-cache', { skip: !python && 'python3 is needed for a pseudo-terminal' }, async () => {
  const out = await run('--fix', '--create-api-key', '--verbose');
  assert.match(out, /admin API still down; restart couchbase-server on .*\? \[y\/N\] y/, out);
  assert.match(out, /== 9\. After the repair: cache test ==/, out);
  assert.match(out, /PASS inference: chat-model standard cache MISS -> HIT/, out);
  // Step 7 sent one plain probe per model; step 9 sent only the cache test, only to the model with a cache.
  assert.deepEqual(requests.map((r) => r.split(' ')[0]), ['none', 'none', 'standard', 'standard']);
  // Step 9 made a key of its own (step 7's was already deleted), used it, and deleted it too.
  assert.deepEqual(requests.map((r) => r.split(' ')[1]), ['tmp-1', 'tmp-1', 'tmp-2', 'tmp-2']);
  assert.equal(keys.size, 0);
  assert.doesNotMatch(out, /(inference|api key|gateway):[^\n]*HTTP 401/); // no request went out with a deleted key
});

test('--check on the same broken cluster repairs nothing and sends no cache test', { skip: !python && 'python3 is needed for a pseudo-terminal' }, async () => {
  const out = await run('--check', '--create-api-key', '--verbose');
  assert.doesNotMatch(out, /9\. After the repair|cache MISS/, out);
  assert.deepEqual(requests.map((r) => r.split(' ')[0]), ['none', 'none']);
  assert.equal(fs.existsSync(restarted), false);
  assert.equal(keys.size, 0);
});
