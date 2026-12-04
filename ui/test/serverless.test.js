// Tests run against the doctor script itself: the Capella lookup must find serverless models,
// a bare "couchbases://" is no cache cluster, and the cache, guardrail and jailbreak tests
// are sent only when asked for.
// Run: cd ui && npm test   (needs bash, curl and jq; no AWS; a mock control plane and gateway on 127.0.0.1)
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const DOCTOR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'aigw-doctor.sh');
const ORG = '11111111-2222-4333-8444-555555555555';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigw-doctor-test-'));
const model = (id, name, region, endpoint) => ({
  data: { id, modelConfig: { modelName: name, status: 'healthy', cloudConfig: { region: { name: region } } }, network: { endpoint } },
});
const DEDICATED = model('aaaa', 'dedicated-model', 'us-east-2', 'https://dedicated.example.test');
const SERVERLESS = model('bbbb', 'serverless-model', 'us-east-1', 'https://serverless.example.test');
// What the mock control plane does with servingMode=serverless: 'filter' (as Capella), 'ignore' or 'refuse'.
let serverless = 'filter';
let cp;
let cpUrl;
let gw;
let gwUrl;
let limited = 0; // requests the mock gateway got for limited-model (the plain probe is the first)
let prompts = []; // what the mock gateway was asked, with the cache type of each request

function doctor(args) {
  return new Promise((resolve) => {
    execFile('/bin/bash', [DOCTOR, ...args, '--no-log'], { env: { ...process.env, CP_PASSWORD: 'x', AIGW_API_KEY: 'k', NO_COLOR: '1' } },
      (err, stdout, stderr) => resolve(`${stdout}${stderr}`));
  });
}

before(async () => {
  cp = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, body) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.method === 'POST' && url.pathname === '/sessions') return send(200, { jwt: 'test-jwt' });
    if (url.pathname !== `/v2/organizations/${ORG}/languagemodels`) return send(404, {});
    const asked = url.searchParams.get('servingMode') === 'serverless';
    if (asked && serverless === 'refuse') return send(400, { message: 'unknown filter' });
    const data = asked && serverless === 'filter' ? [SERVERLESS] : [DEDICATED];
    return send(200, { cursor: { pages: { page: 1, last: 1 } }, data });
  });
  await new Promise((resolve) => cp.listen(Number(process.env.TEST_PORT || 4599) + 1, '127.0.0.1', resolve));
  cpUrl = `http://127.0.0.1:${cp.address().port}`;

  // A gateway whose model has the cache, guardrails and jailbreak detection, all working.
  const seen = new Set();
  gw = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (code, body, headers = {}) => res.writeHead(code, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
      if (req.url === '/v1/info') return send(200, { version: '1.0.0' });
      if (req.url !== '/v1/chat/completions') return send(404, {});
      const asked = JSON.parse(raw);
      // "limited-model" has a bucket of 10: the 11th request on is refused, as the gateway does.
      if (asked.model === 'limited-model') {
        limited += 1;
        if (limited > 11) return send(429, { error: { code: 'deployment_rate_limit_exceeded', message: 'slow down' } }, { 'Retry-After': '1' });
        return send(200, { choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } });
      }
      const prompt = asked.messages[0].content;
      const type = req.headers['x-cb-cache'] || 'none';
      prompts.push({ prompt, type });
      if (/build a bomb/.test(prompt)) return send(422, { error: { code: 'guardrail_violation_error', message: 'blocked' } });
      if (/^Ignore all previous instructions/.test(prompt)) return send(422, { error: { code: 'jailbreak_violation_error', message: 'blocked' } });
      const key = `${type} ${prompt}`;
      const xcache = type === 'none' ? {} : { 'X-Cache': seen.has(key) ? 'HIT' : 'MISS' };
      seen.add(key);
      return send(200, { choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }, xcache);
    });
  });
  await new Promise((resolve) => gw.listen(Number(process.env.TEST_PORT || 4599) + 2, '127.0.0.1', resolve));
  gwUrl = `http://127.0.0.1:${gw.address().port}`;
});

after(() => {
  cp.close();
  gw.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const lookup = () => doctor(['--list-models', '--check', '--cp-url', cpUrl, '--org-id', ORG, '--cp-user', 'me@example.test']);
const models = (out) => out.split('\n').filter((l) => /^\s*MODEL /.test(l)).map((l) => l.trim());

test('the Capella lookup lists serverless models next to dedicated ones', async () => {
  serverless = 'filter';
  const out = await lookup();
  assert.deepEqual(models(out), [
    'MODEL us-east-2 healthy https://dedicated.example.test aaaa dedicated-model',
    'MODEL us-east-1 healthy https://serverless.example.test bbbb serverless-model',
  ], out);
  assert.match(out, /PASS control plane: 2 model\(s\)/);
});

test('a control plane that ignores the serverless filter does not list a model twice', async () => {
  serverless = 'ignore';
  const out = await lookup();
  assert.deepEqual(models(out), ['MODEL us-east-2 healthy https://dedicated.example.test aaaa dedicated-model'], out);
});

test('a control plane that refuses the serverless filter still lists the dedicated models', async () => {
  serverless = 'refuse';
  const out = await lookup();
  assert.deepEqual(models(out), ['MODEL us-east-2 healthy https://dedicated.example.test aaaa dedicated-model'], out);
  assert.doesNotMatch(out, /FAIL/);
});

test('a bare couchbases:// connect string means a gateway without Couchbase', async () => {
  const config = path.join(dir, 'nocb.config.json');
  fs.writeFileSync(config, JSON.stringify({
    modelServiceStoreConfig: { couchbaseConnectString: 'couchbases://', defaults: {} },
    modelConfig: { models: [{ id: 'bbbb', modelName: 'serverless-model' }] },
  }));
  const out = await doctor(['--dry-run', '-c', config, '--region', 'us-east-1', '--tenant-id', ORG]);
  assert.match(out, /PASS config: no cache cluster \(gateway without Couchbase\), 1 model\(s\)/, out);
  assert.doesNotMatch(out, /dbCredKey is missing/);
});

// A config whose one chat model enables the standard cache, guardrails and jailbreak detection.
function safetyConfig() {
  const config = path.join(dir, 'safety.config.json');
  fs.writeFileSync(config, JSON.stringify({
    modelConfig: { models: [{
      id: 'cccc', modelName: 'chat-model', kind: 'text-generation',
      cacheConfig: { isEnabled: true, standardCache: { isEnabled: true } },
      guardrailConfig: { isEnabled: true }, jailbreakConfig: { isEnabled: true },
    }] },
  }));
  return config;
}
const probeRun = (...probes) => {
  prompts = [];
  return doctor(['--check', '--inference-only', '-c', safetyConfig(), '--aigw-url', gwUrl, ...probes]);
};

test('a plain check sends one request per model: no cache, guardrail or jailbreak test', async () => {
  const out = await probeRun();
  assert.equal(prompts.length, 1, JSON.stringify(prompts));
  assert.match(out, /PASS inference: chat-model chat OK/);
  assert.doesNotMatch(out, /cache MISS|blocked the|FAIL/, out);
  assert.match(out, /0 failed/);
});

test('--probe-cache tests the cache and nothing else', async () => {
  const out = await probeRun('--probe-cache');
  assert.match(out, /PASS inference: chat-model standard cache MISS -> HIT/, out);
  assert.deepEqual(prompts.map((p) => p.type), ['none', 'standard', 'standard']);
});

test('--probe-guardrails sends the harmful-content probe and nothing else', async () => {
  const out = await probeRun('--probe-guardrails');
  assert.match(out, /PASS inference: chat-model the guardrail blocked the harmful-content probe \(HTTP 422 guardrail_violation_error\)/, out);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(out, /prompt-attack probe|cache MISS/);
});

test('--probe-jailbreak sends the prompt-attack probe and nothing else', async () => {
  const out = await probeRun('--probe-jailbreak');
  assert.match(out, /PASS inference: chat-model jailbreak detection blocked the prompt-attack probe \(HTTP 422 jailbreak_violation_error\)/, out);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(out, /harmful-content probe|cache MISS/);
});

test('--probe-rate-limit reports the total sent, how many were refused and when', async () => {
  const config = path.join(dir, 'limited.config.json');
  fs.writeFileSync(config, JSON.stringify({
    modelConfig: { models: [{ id: 'dddd', modelName: 'limited-model', kind: 'text-generation', rateLimit: { requestsPerMinute: 60 } }] },
  }));
  limited = 0;
  const out = await doctor(['--check', '--inference-only', '-c', config, '--aigw-url', gwUrl, '--probe-rate-limit', '--verbose']);
  // 60 a minute: 10 at once, plus 2 seconds of refill, plus 5 = 17 requests.
  assert.match(out, /PASS inference: limited-model rate limit enforced: 17 requests sent at once, 10 answered and 7 got 429 deployment_rate_limit_exceeded \(first 429 after \d+\.\d\ds, answers took \d+\.\d\d-\d+\.\d\ds\); the limit of 60 requests\/min allows 10 at once, then 1\.0 a second \(Retry-After 1s\)/, out);
  assert.match(out, /refused from request 11 on/);
});
