// Tests for the Playground's checks: the rate limit test with clients, and sending a model by
// its modelName, name or id.
// Run: cd ui && npm test   (a mock gateway on 127.0.0.1; no AWS, nothing outside a temp folder)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
const PORT = Number(process.env.TEST_PORT || 4599);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigw-play-test-'));
const config = path.join(dir, 'configs', 'sb1.config.json');
let server;
let base;
let gw;
let gwUrl;
let bucket; // the mock gateway's token bucket: 60 a minute, so 10 at once and 1 a second
let caches = []; // the X-cb-cache header of each request
let asked = []; // the "model" value of each request the mock gateway got
let ports = []; // the client port of each request: one per connection

before(async () => {
  gw = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (code, body, headers = {}) => res.writeHead(code, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
      const model = JSON.parse(raw).model;
      asked.push(model);
      ports.push(req.socket.remotePort);
      caches.push(req.headers['x-cb-cache']);
      if (model === 'broken') return send(500, { error: { code: 'internal_error', message: 'boom' } });
      // "no-usage" answers without token usage; "lb-model" is refused by a bare 429.
      if (model === 'no-usage') return send(200, { choices: [{ message: { content: 'OK' } }] });
      if (model === 'lb-model') return send(429, { message: 'Too Many Requests' });
      const now = Date.now() / 1000;
      bucket.tokens = Math.min(10, bucket.tokens + (now - bucket.at));
      bucket.at = now;
      if (bucket.tokens < 1) return send(429, { error: { code: 'deployment_rate_limit_exceeded', message: 'slow down' } }, { 'Retry-After': '1' });
      bucket.tokens -= 1;
      return send(200, { choices: [{ message: { content: `asked as ${model}` } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } });
    });
  });
  await new Promise((resolve) => gw.listen(PORT + 3, '127.0.0.1', resolve));
  gwUrl = `http://127.0.0.1:${gw.address().port}`;

  fs.mkdirSync(path.join(dir, 'configs'));
  fs.writeFileSync(config, JSON.stringify({ modelConfig: { models: [
    { id: 'id-1234', name: 'my-deployment', modelName: 'vendor.model-v1', kind: 'text-generation', rateLimit: { requestsPerMinute: 60 } },
    { modelName: 'bare-model', kind: 'text-generation' },
  ] } }));
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, `AIGW_CONFIG_DIR=${path.join(dir, 'configs')}\n`);
  server = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, NO_OPEN: '1', PORT: String(PORT + 4), ENV_FILE: envFile,
      UI_HISTORY_DIR: path.join(dir, 'history'), AIGW_DOCTOR_KEYS_DIR: path.join(dir, 'keys'),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  base = await new Promise((resolve, reject) => {
    let out = '';
    server.stdout.on('data', (chunk) => {
      out += chunk;
      const m = out.match(/http:\/\/[\w.]+:\d+/);
      if (m) resolve(m[0]);
    });
    server.on('exit', () => reject(new Error('the UI server did not start')));
  });
});

after(() => {
  server?.kill();
  gw.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function post(route, body) {
  bucket = { tokens: 10, at: Date.now() / 1000 };
  asked = [];
  caches = [];
  ports = [];
  const resp = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: resp.status, data: await resp.json() };
}
// A request for the sandbox's model with a pasted key, and one for a custom endpoint.
const sandbox = (extra) => ({ sandbox: 'sb1', config, aigwUrl: gwUrl, keySource: 'paste', apiKey: 'k', model: 'vendor.model-v1', prompt: 'hi', ...extra });
const custom = (extra) => ({ custom: true, aigwUrl: gwUrl, apiKey: 'k', verifyTls: false, model: 'vendor.model-v1', prompt: 'hi', requestType: 'ratelimit', ...extra });

test('a model is sent by its modelName, its name or its id', async () => {
  for (const [modelAs, sent] of [[undefined, 'vendor.model-v1'], ['modelName', 'vendor.model-v1'], ['name', 'my-deployment'], ['id', 'id-1234']]) {
    const r = await post('/api/playground', sandbox({ modelAs }));
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(asked, [sent]);
    assert.equal(r.data.request.model, sent);
    assert.equal(r.data.content, `asked as ${sent}`);
  }
  const none = await post('/api/playground', sandbox({ model: 'bare-model', modelAs: 'id' }));
  assert.equal(none.status, 400);
  assert.match(none.data.error, /gives bare-model no "id"/);
  assert.deepEqual(asked, []);
});

test('rate limit test within the limit: all answered, and that is a pass', async () => {
  const r = await post('/api/playground/rate', sandbox({ requestType: 'ratelimit', rateClients: 4, rateRequests: '1', rateWindow: 1 }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const s = r.data.rate;
  assert.deepEqual([s.verdict, s.total, s.ok, s.limited, s.expected, s.rpm, s.burst], ['pass', 4, 4, 0, 0, 60, 10]);
  assert.match(s.message, /^rate limit not reached, as expected: 4 clients sent 4 requests over 1s \(1 request each\) and all were answered; the limit of 60 requests\/min allows 10 at once, then 1\.0 a second$/);
  assert.deepEqual(r.data.rows.map((x) => x.client), [1, 2, 3, 4]);
});

test('rate limit test over the limit: totals, the first 429 and the expected refusals', async () => {
  const r = await post('/api/playground/rate', sandbox({ requestType: 'ratelimit', modelAs: 'id', rateClients: 15, rateRequests: '2', rateWindow: 0 }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const s = r.data.rate;
  assert.equal(s.verdict, 'pass');
  assert.equal(s.total, 30);
  assert.equal(s.ok + s.limited, 30);
  // The bucket holds 10 and refills 1 a second: about 19 of 30 are refused; wide bounds for a slow machine.
  assert.ok(s.limited >= 10 && s.limited <= 20, `refused ${s.limited}`);
  assert.ok(s.expected >= 10 && s.expected <= 20, `expected ${s.expected}`);
  assert.match(s.message, /^rate limit enforced: 15 clients sent 30 requests over 0s \(2 requests each\), \d+ answered and \d+ got 429 deployment_rate_limit_exceeded \(first 429 after \d+\.\ds: request \d+ of 30, from client \d+; Retry-After 1s\); the limit of 60 requests\/min allows 10 at once, then 1\.0 a second, which gives about \d+ refusal/);
  assert.equal(r.data.rows.length, 30);
  assert.ok(asked.every((m) => m === 'id-1234')); // the test sends the model as chosen
  const refusedRow = r.data.rows.find((x) => x.status === 429);
  assert.deepEqual([refusedRow.code, refusedRow.retryAfter], ['deployment_rate_limit_exceeded', '1']);
});

test('refusals far from what the typed limit gives are a warning, not a pass', async () => {
  // The mock holds 60 a minute (10 at once); against a typed limit of 240 (40 at once) it refuses far too many.
  const r = await post('/api/playground/rate', custom({ rateClients: 60, rateRequests: '1', rateWindow: 0, rateLimit: '240' }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.rate.verdict, 'warn', r.data.rate.message);
  assert.match(r.data.rate.message, /^the rate limit refused \d+ of 60 requests, where its rule gives \d+ to \d+ \(more than the rule gives: the limit is enforced lower than configured\)/);
});

test('the clients share one API key and each has a connection of its own', async () => {
  const r = await post('/api/playground/rate', sandbox({ requestType: 'ratelimit', rateClients: 4, rateRequests: '2', rateWindow: 5 }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.rows.length, 8);
  // 8 requests over 4 connections: a client's second request reuses its own, and no two clients
  // share one, although each client is done before the next starts (a shared pool would reuse it).
  assert.equal(new Set(ports).size, 4, JSON.stringify(ports));
});

test('a custom endpoint has no config: the limit is typed, or the result says none is known', async () => {
  const typed = await post('/api/playground/rate', custom({ rateClients: 15, rateRequests: '1', rateWindow: 0, rateLimit: '60' }));
  assert.deepEqual([typed.data.rate.verdict, typed.data.rate.rpm, typed.data.rate.expected >= 4], ['pass', 60, true], JSON.stringify(typed.data.rate));
  const unknown = await post('/api/playground/rate', custom({ rateClients: 3, rateRequests: '1', rateWindow: 0 }));
  // Nothing was predicted, so nothing is confirmed: not a pass.
  assert.deepEqual([unknown.data.rate.verdict, unknown.data.rate.expected, unknown.data.rate.rpm], ['warn', null, 0]);
  assert.match(unknown.data.rate.hint, /no limit is known/);
});

test('the traffic choices are checked before anything is sent', async () => {
  for (const [extra, error] of [
    [{ rateClients: 0 }, /Clients must be/], [{ rateClients: 201 }, /Clients must be/], [{ rateClients: 5, rateWindow: 121 }, /Spread must be/],
    [{ rateClients: 100, rateRequests: '2' }, /can send 200 requests; the test sends at most 150/],
    [{ rateClients: 76, rateRequests: 'mix' }, /76 clients with 1 or 2 request\(s\) each can send 152 requests/], [{ rateClients: 5, rateLimit: 'x' }, /Limit must be/],
    [{ rateClients: 5, requestType: 'batch' }, /chat or embeddings/], [{ rateClients: 5, rateRequests: '3' }, /Requests per client must be 1, 2 or mix/],
  ]) {
    const r = await post('/api/playground/rate', custom({ rateRequests: '1', rateWindow: 0, ...extra }));
    assert.equal(r.status, 400, JSON.stringify(extra));
    assert.match(r.data.error, error);
    assert.deepEqual(asked, []);
  }
});

test('token usage is its own check and a bare 429 is a refusal: neither turns the rate verdict into a failure', async () => {
  const noUsage = await post('/api/playground/rate', custom({ model: 'no-usage', rateClients: 2, rateRequests: '1', rateWindow: 0, rateLimit: '600' }));
  assert.equal(noUsage.data.rate.verdict, 'pass', JSON.stringify(noUsage.data.rate));
  assert.match(noUsage.data.rate.usageMissing, /2 of the 2 answered request\(s\) carried no prompt token usage/);
  assert.match(noUsage.data.rate.message, /^rate limit not reached, as expected/);
  const lb = await post('/api/playground/rate', custom({ model: 'lb-model', rateClients: 2, rateRequests: '1', rateWindow: 0, rateLimit: '600' }));
  assert.deepEqual([lb.data.rate.verdict, lb.data.rate.limited, lb.data.rate.usageMissing], ['warn', 2, '']);
  assert.match(lb.data.rate.message, /^2 of 2 requests were refused, but 2 of those were not HTTP 429 deployment_rate_limit_exceeded/);
});

test('a rate limit test first waits for the limit to recover from an earlier Playground request', async () => {
  await post('/api/playground', sandbox({}));
  // 10 at once exactly fill the limit of 60 a minute, but only once the earlier request's token is back.
  const resp = await fetch(`${base}/api/playground/rate`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sandbox({ requestType: 'ratelimit', rateClients: 10, rateRequests: '1', rateWindow: 0 })) });
  const data = await resp.json();
  assert.ok(data.waitedMs > 5000, `waited ${data.waitedMs} ms`);
  assert.deepEqual([data.rate.verdict, data.rate.ok, data.rate.limited, data.rate.expected], ['pass', 10, 0, 0], JSON.stringify(data.rate));
});

// The arguments the server starts the doctor with, from the run's saved record.
async function runArgs(body) {
  const before = new Set(fs.existsSync(path.join(dir, 'history', 'sb1')) ? fs.readdirSync(path.join(dir, 'history', 'sb1')) : []);
  const r = await post('/api/run', { sandbox: 'sb1', config, mode: 'dry-run', inferenceOnly: true, aigwUrl: gwUrl, ...body });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  for (let i = 0; i < 200; i += 1) {
    const file = fs.readdirSync(path.join(dir, 'history', 'sb1')).find((f) => !before.has(f) && f.endsWith('.jsonl'));
    const text = file ? fs.readFileSync(path.join(dir, 'history', 'sb1', file), 'utf8') : '';
    if (/"type":"exit"/.test(text)) return JSON.parse(text.split('\n')[0]).args.join(' ');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the run did not finish');
}

test('the run form\'s traffic choices reach the script only with the rate limit test ticked and clients chosen', async () => {
  const chosen = await runArgs({ probeRateLimit: true, rateClients: '30', rateRequests: '2', rateWindow: '5', probeModelRefs: true });
  assert.match(chosen, /--rate-clients 30 --rate-requests 2 --rate-window 5/);
  assert.match(chosen, /--probe-model-refs/);
  assert.match(chosen, /--probe-rate-limit/);
  const defaults = await runArgs({ probeRateLimit: true, rateClients: '10', rateRequests: '', rateWindow: '0' });
  assert.match(defaults, /--rate-clients 10 --rate-window 0/);
  assert.doesNotMatch(defaults, /--rate-requests|--probe-model-refs/);
  const unticked = await runArgs({ probeRateLimit: false, rateClients: '30', rateRequests: '2', rateWindow: '5' });
  assert.doesNotMatch(unticked, /--rate-|--probe-rate-limit/);
  const burst = await runArgs({ probeRateLimit: true, rateClients: '', rateRequests: '2', rateWindow: '5' });
  assert.match(burst, /--probe-rate-limit/);
  assert.doesNotMatch(burst, /--rate-/);
  for (const bad of [{ rateClients: '999' }, { rateClients: '010' }, { rateClients: '5', rateWindow: '08' }, { rateClients: '5', rateRequests: '3' }]) {
    const r = await post('/api/run', { sandbox: 'sb1', config, mode: 'dry-run', inferenceOnly: true, probeRateLimit: true, ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.match(r.data.error, /invalid rate(Clients|Window|Requests)/);
  }
});

test('the rate limit test is sent with the cache off, and a refused choice does not fetch a key first', async () => {
  const r = await post('/api/playground/rate', custom({ cacheType: 'semantic', rateClients: 2, rateRequests: '1', rateWindow: 0, rateLimit: '600' }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(caches, ['none', 'none']);
  // A Capella key would be created through a control plane that is not there: the cap is refused before that.
  const capped = await post('/api/playground/rate', sandbox({ keySource: 'capella', requestType: 'ratelimit', rateClients: 100, rateRequests: '2', rateWindow: 0 }));
  assert.equal(capped.status, 400);
  assert.match(capped.data.error, /can send 200 requests/);
});

test('traffic at the edge of the limit agrees with it; failed requests and a limit turned off are not a pass', async () => {
  // Typed 54 a minute (9 at once) while the gateway allows 10 at once: 10 clients at once are all answered.
  const edge = await post('/api/playground/rate', custom({ rateClients: 10, rateRequests: '1', rateWindow: 0, rateLimit: '54' }));
  assert.deepEqual([edge.data.rate.verdict, edge.data.rate.limited, edge.data.rate.band[0]], ['pass', 0, 0], JSON.stringify(edge.data.rate));
  assert.match(edge.data.rate.message, /^rate limit not reached: 10 clients sent 10 requests .* at the edge of the limit/);
  const broken = await post('/api/playground/rate', custom({ model: 'broken', rateClients: 2, rateRequests: '1', rateWindow: 0, rateLimit: '600' }));
  assert.equal(broken.data.rate.verdict, 'warn');
  assert.match(broken.data.rate.message, /^inconclusive: of 2 requests 0 were answered and 0 refused, but others failed \(2 x HTTP 500\)/);
  // The config turns deployment rate limits off: the model's limit is not used for a prediction.
  const off = path.join(dir, 'configs', 'off.config.json');
  fs.writeFileSync(off, JSON.stringify({ features: { deploymentRateLimit: false }, modelConfig: { models: [
    { id: 'id-off', modelName: 'off-model', kind: 'text-generation', rateLimit: { requestsPerMinute: 6 } }] } }));
  const noLimit = await post('/api/playground/rate', { sandbox: 'off', config: off, aigwUrl: gwUrl, keySource: 'paste', apiKey: 'k', model: 'off-model', prompt: 'hi', requestType: 'ratelimit', rateClients: 3, rateRequests: '1', rateWindow: 0 });
  assert.deepEqual([noLimit.data.rate.verdict, noLimit.data.rate.rpm, noLimit.data.rate.expected], ['warn', 0, null], JSON.stringify(noLimit.data));
  assert.match(noLimit.data.rate.hint, /features\.deploymentRateLimit is false in the config/);
});
