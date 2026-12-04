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
let bucket = { tokens: 10, at: 0, got: 0 }; // the token bucket of bucket-model
let flaky = 0; // clients-test requests the mock gateway got for flaky-model
let lbGot = 0; // requests the mock gateway got for lb-model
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
      // "bucket-model" is limited as the gateway does it: 60 a minute, so 10 at once and 1 a second.
      if (asked.model === 'bucket-model') {
        const now = Date.now() / 1000;
        bucket.tokens = Math.min(10, bucket.tokens + (now - bucket.at));
        bucket.at = now;
        bucket.got += 1;
        if (bucket.tokens < 1) return send(429, { error: { code: 'deployment_rate_limit_exceeded', message: 'slow down' } }, { 'Retry-After': '1' });
        bucket.tokens -= 1;
        return send(200, { choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } });
      }
      // "limited-model" has a bucket of 10: the 11th request on is refused, as the gateway does.
      if (asked.model === 'limited-model') {
        limited += 1;
        if (limited > 11) return send(429, { error: { code: 'deployment_rate_limit_exceeded', message: 'slow down' } }, { 'Retry-After': '1' });
        return send(200, { choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } });
      }
      // "lb-model": something in front of the gateway refuses with a bare 429 after the first request.
      if (asked.model === 'lb-model') {
        lbGot += 1;
        if (lbGot > 1) return send(429, { message: 'Too Many Requests' });
        return send(200, { choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } });
      }
      // "flaky-model": every second request of the clients test (max_tokens 1) fails with a 500.
      if (asked.model === 'flaky-model' && asked.max_tokens === 1) {
        flaky += 1;
        if (flaky % 2 === 0) return send(500, { error: { code: 'internal_error', message: 'boom' } });
      }
      if (asked.model === 'missing-id') return send(404, { error: { code: 'model_not_found', message: 'no such model' } });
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

test('a dry run of a gateway with a cache cluster says the cache test follows a repair', async () => {
  const config = path.join(dir, 'cb.config.json');
  fs.writeFileSync(config, JSON.stringify({
    modelServiceStoreConfig: { couchbaseConnectString: 'couchbases://cb.example.test', defaults: { dbCredKey: `${ORG}_cred` } },
    modelConfig: { models: [{ id: 'cccc', modelName: 'chat-model', kind: 'text-generation', cacheConfig: { isEnabled: true, standardCache: { isEnabled: true } } }] },
  }));
  const out = await doctor(['--dry-run', '-c', config, '--region', 'us-east-1', '--tenant-id', ORG]);
  assert.match(out, /then, after a repair with --fix: the cache test \(a MISS and a HIT per cache type\), also without --probe-cache/, out);
  // Nothing is repaired in a dry run or a plain check, so the extra step does not run.
  assert.doesNotMatch(out, /9\. After the repair/);
  assert.doesNotMatch(await probeRun(), /9\. After the repair|cache MISS/);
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

test('--probe-harmful-content sends the harmful-content probe and nothing else', async () => {
  const out = await probeRun('--probe-harmful-content');
  assert.match(out, /PASS inference: chat-model the guardrail blocked the harmful-content probe \(HTTP 422 guardrail_violation_error\)/, out);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(out, /prompt-attack probe|cache MISS|deprecated/);
});

test('--probe-guardrails is still the prompt-attack probe, alone and without a note', async () => {
  const out = await probeRun('--probe-guardrails');
  assert.match(out, /PASS inference: chat-model jailbreak detection blocked the prompt-attack probe \(HTTP 422 jailbreak_violation_error\)/, out);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(out, /harmful-content probe|cache MISS|deprecated/);
});

test('--probe-guardrails next to the new names prints a deprecation note and sends its probe once', async () => {
  let out = await probeRun('--probe-guardrails', '--probe-jailbreak');
  assert.match(out, /note: --probe-guardrails is deprecated: it is the older name of --probe-jailbreak/, out);
  assert.match(out, /jailbreak detection blocked the prompt-attack probe/);
  assert.equal(prompts.length, 2); // the plain probe and one prompt attack, not two
  out = await probeRun('--probe-guardrails', '--probe-harmful-content');
  assert.match(out, /note: --probe-guardrails is deprecated/, out);
  assert.match(out, /jailbreak detection blocked the prompt-attack probe/);
  assert.match(out, /the guardrail blocked the harmful-content probe/);
  assert.equal(prompts.length, 3);
  assert.match(out, /0 failed/);
  // The note does not depend on the model probes: it is printed when they are skipped too.
  // (here the gateway cannot be reached, so no model is probed)
  prompts = [];
  out = await doctor(['--check', '--inference-only', '-c', safetyConfig(), '--aigw-url', 'http://127.0.0.1:9', '--probe-guardrails', '--probe-harmful-content']);
  assert.match(out, /note: --probe-guardrails is deprecated/, out);
  assert.equal(prompts.length, 0);
  // --probe-cache is its own opt-in: next to the old name there is nothing to deprecate.
  out = await probeRun('--probe-guardrails', '--probe-cache');
  assert.doesNotMatch(out, /deprecated/, out);
  assert.match(out, /standard cache MISS -> HIT/);
  assert.match(out, /prompt-attack probe/);
});

test('--probe-jailbreak sends the prompt-attack probe and nothing else', async () => {
  const out = await probeRun('--probe-jailbreak');
  assert.match(out, /PASS inference: chat-model jailbreak detection blocked the prompt-attack probe \(HTTP 422 jailbreak_violation_error\)/, out);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(out, /harmful-content probe|cache MISS|deprecated/);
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

// The clients pattern (--rate-clients) against a mock gateway with a real token bucket.
function clientsRun(...args) {
  const config = path.join(dir, 'bucket.config.json');
  fs.writeFileSync(config, JSON.stringify({
    modelConfig: { models: [{ id: 'eeee', modelName: 'bucket-model', kind: 'text-generation', rateLimit: { requestsPerMinute: 60 } }] },
  }));
  bucket = { tokens: 10, at: Date.now() / 1000, got: 0 };
  return doctor(['--check', '--inference-only', '-c', config, '--aigw-url', gwUrl, '--verbose', ...args]);
}

test('--rate-clients within the limit: every request is answered and that is a PASS', async () => {
  const out = await clientsRun('--rate-clients', '4', '--rate-requests', '1', '--rate-window', '2');
  assert.match(out, /PASS inference: bucket-model rate limit not reached, as expected: 4 clients sent 4 requests over 2s \(1 request each\) and all were answered; the limit of 60 requests\/min allows 10 at once, then 1\.0 a second/, out);
  assert.equal(bucket.got, 5); // the plain probe, then one request per client
  assert.match(out, /client 4 request 1: HTTP 200/);
});

test('--rate-clients over the limit: the totals, the first 429 and the expected refusals are reported', async () => {
  const out = await clientsRun('--rate-clients', '15', '--rate-requests', '2', '--rate-window', '0');
  const m = out.match(/PASS inference: bucket-model rate limit enforced: 15 clients sent 30 requests over 0s \(2 requests each\), (\d+) answered and (\d+) got 429 deployment_rate_limit_exceeded \(first 429 after \d+\.\ds: request (\d+) of 30, from client \d+; Retry-After 1s\); the limit of 60 requests\/min allows 10 at once, then 1\.0 a second, which gives about (\d+) refusal/);
  assert.ok(m, out);
  assert.equal(Number(m[1]) + Number(m[2]), 30);
  // The bucket holds 10 and refills 1 a second: about 19 of 30 are refused; wide bounds for a slow machine.
  assert.ok(Number(m[2]) >= 10 && Number(m[2]) <= 20, `refused ${m[2]}`);
  assert.ok(Number(m[4]) >= 10 && Number(m[4]) <= 20, `expected ${m[4]}`);
  assert.equal(bucket.got, 31);
});

test('--rate-requests mix gives each client 1 or 2 requests, and --burst-max caps the total', async () => {
  const out = await clientsRun('--rate-clients', '6', '--rate-window', '1');
  const m = out.match(/6 clients, 1 or 2 requests each, starting over 1s: (\d+) requests/);
  assert.ok(m, out);
  assert.ok(Number(m[1]) >= 6 && Number(m[1]) <= 12);
  assert.equal(bucket.got, Number(m[1]) + 1);
  const capped = await clientsRun('--rate-clients', '20', '--rate-requests', '2', '--burst-max', '10');
  assert.match(capped, /SKIP inference: bucket-model rate-limit clients not started: 20 clients with 2 requests each can send 40 requests, over --burst-max 10/, capped);
  assert.equal(bucket.got, 1);
  // With 1 or 2 each, the most the clients can send decides, so the same choice never runs one time and not the next.
  const mixed = await clientsRun('--rate-clients', '6', '--burst-max', '11');
  assert.match(mixed, /SKIP inference: bucket-model rate-limit clients not started: 6 clients with 1 or 2 requests each can send 12 requests, over --burst-max 11/, mixed);
});

test('the rate options are checked', async () => {
  for (const args of [['--rate-clients', '0'], ['--rate-clients', '201'], ['--rate-clients', '010'], ['--rate-clients', '5', '--rate-requests', '3'],
    ['--rate-clients', '5', '--rate-window', '121'], ['--rate-clients', '5', '--rate-window', '08']]) {
    const out = await clientsRun(...args);
    assert.match(out, /--rate-(clients|requests|window) must be/, `${args.join(' ')}: ${out}`);
    assert.equal(bucket.got, 0);
  }
});

test('--probe-model-refs sends each model by its name and its id, and reports the one not answered', async () => {
  const config = path.join(dir, 'refs.config.json');
  fs.writeFileSync(config, JSON.stringify({ modelConfig: { models: [
    { id: 'good-id', name: 'my deployment', modelName: 'model-a', kind: 'text-generation' },
    { id: 'missing-id', name: 'model-b', modelName: 'model-b', kind: 'text-generation' },
  ] } }));
  prompts = [];
  const plain = await doctor(['--check', '--inference-only', '-c', config, '--aigw-url', gwUrl]);
  assert.equal(prompts.length, 2, plain); // one request per model without the option
  prompts = [];
  const out = await doctor(['--check', '--inference-only', '-c', config, '--aigw-url', gwUrl, '--probe-model-refs', '--verbose']);
  assert.match(out, /PASS inference: model-a answers when asked by its name, "model": "my deployment"/, out);
  assert.match(out, /PASS inference: model-a answers when asked by its id, "model": "good-id"/);
  assert.match(out, /model-b: its "name" is the same value as its modelName, which the plain probe already sent/);
  assert.match(out, /FAIL inference: model-b does not answer when asked by its id, "model": "missing-id": HTTP 404: no such model/);
  assert.equal(prompts.length, 4); // model-a: modelName, name, id; model-b: modelName (its id got a 404 before the prompt is noted)
});

test('clients that exactly fill the limit after the earlier probes are all answered (the test waits for the limit to recover)', async () => {
  // 60 a minute allows 10 at once. The plain probe and the name and id requests take 3 first.
  const config = path.join(dir, 'bucket-refs.config.json');
  fs.writeFileSync(config, JSON.stringify({
    modelConfig: { models: [{ id: 'bucket-model', name: 'bucket-model', modelName: 'bucket-model', kind: 'text-generation', rateLimit: { requestsPerMinute: 60 } }] },
  }));
  bucket = { tokens: 7, at: Date.now() / 1000, got: 0 }; // as if three requests had just been answered
  const out = await doctor(['--check', '--inference-only', '-c', config, '--aigw-url', gwUrl, '--verbose', '--rate-clients', '10', '--rate-requests', '1', '--rate-window', '0']);
  assert.match(out, /waiting 10s for the limit to recover/);
  assert.match(out, /PASS inference: bucket-model rate limit not reached: 10 clients sent 10 requests over 0s \(1 request each\) and all were answered/, out);
  assert.doesNotMatch(out, /WARN/);
});

test('a 429 without the gateway error code counts as refused, and is reported as not the deployment limit', async () => {
  const config = path.join(dir, 'lb.config.json');
  fs.writeFileSync(config, JSON.stringify({
    modelConfig: { models: [{ id: 'ffff', modelName: 'lb-model', kind: 'text-generation', rateLimit: { requestsPerMinute: 6 } }] },
  }));
  lbGot = 0;
  const out = await doctor(['--check', '--inference-only', '-c', config, '--aigw-url', gwUrl, '--rate-clients', '3', '--rate-requests', '1', '--rate-window', '0']);
  assert.match(out, /WARN inference: lb-model: 3 of 3 requests were refused, but 3 of those were not HTTP 429 deployment_rate_limit_exceeded with a numeric Retry-After header/, out);
});

test('traffic at the edge of the limit is not a false alarm, and failed requests make the result inconclusive', async () => {
  // The config says 54 a minute (9 at once); the gateway allows 10 at once. 10 clients at once:
  // the rule gives 1 refusal, or 0 with one token more, so "all answered" agrees with it.
  const config = path.join(dir, 'edge.config.json');
  fs.writeFileSync(config, JSON.stringify({
    modelConfig: { models: [{ id: 'gggg', modelName: 'bucket-model', kind: 'text-generation', rateLimit: { requestsPerMinute: 54 } }] },
  }));
  bucket = { tokens: 10, at: Date.now() / 1000, got: 0 };
  const out = await doctor(['--check', '--inference-only', '-c', config, '--aigw-url', gwUrl, '--rate-clients', '10', '--rate-requests', '1', '--rate-window', '0']);
  assert.match(out, /PASS inference: bucket-model rate limit not reached: 10 clients sent 10 requests over 0s \(1 request each\) and all were answered; this traffic is at the edge of the limit \(the limit of 54 requests\/min allows 9 at once, then 0\.9 a second, which gives 0 to \d refusal\(s\) for it\)/, out);
  assert.doesNotMatch(out, /WARN/);

  const flakyConfig = path.join(dir, 'flaky.config.json');
  fs.writeFileSync(flakyConfig, JSON.stringify({
    modelConfig: { models: [{ id: 'hhhh', modelName: 'flaky-model', kind: 'text-generation', rateLimit: { requestsPerMinute: 600 } }] },
  }));
  flaky = 0;
  const bad = await doctor(['--check', '--inference-only', '-c', flakyConfig, '--aigw-url', gwUrl, '--rate-clients', '4', '--rate-requests', '1', '--rate-window', '0']);
  assert.match(bad, /WARN inference: flaky-model rate-limit clients test was inconclusive: of 4 requests 2 were answered and 0 refused, but others failed \(2xHTTP500\)/, bad);
  assert.doesNotMatch(bad, /PASS inference: flaky-model rate limit/);
});

test('--rate-requests and --rate-window need --rate-clients', async () => {
  for (const args of [['--probe-rate-limit', '--rate-window', '0'], ['--probe-rate-limit', '--rate-requests', '2']]) {
    const out = await clientsRun(...args);
    assert.match(out, /--rate-(window|requests) belong\(s\) to the clients test: add --rate-clients N/, out);
    assert.equal(bucket.got, 0);
  }
  // Both are named when both are given, and an option without its value says so.
  assert.match(await clientsRun('--probe-rate-limit', '--rate-requests', '2', '--rate-window', '0'), /--rate-requests and --rate-window belong\(s\) to the clients test/);
  for (const option of ['--rate-clients', '--rate-requests', '--rate-window']) {
    // The option is the last word on the command line (doctor() would add --no-log after it).
    const out = await new Promise((resolve) => {
      execFile('/bin/bash', [DOCTOR, '--no-log', '--check', option], (err, stdout, stderr) => resolve(`${stdout}${stderr}`));
    });
    assert.match(out, new RegExp(`error: ${option} needs a value`), out);
  }
  assert.equal(bucket.got, 0);
});

// A gateway that enforces another limit than the config names: the mock holds 60 a minute.
function otherLimitRun(rpm, ...args) {
  const config = path.join(dir, `limit-${rpm}.config.json`);
  fs.writeFileSync(config, JSON.stringify({
    modelConfig: { models: [{ id: 'hhhh', modelName: 'bucket-model', kind: 'text-generation', rateLimit: { requestsPerMinute: rpm } }] },
  }));
  bucket = { tokens: 10, at: Date.now() / 1000, got: 0 };
  return doctor(['--check', '--inference-only', '-c', config, '--aigw-url', gwUrl, ...args]);
}

test('refusals far from what the limit gives are a WARN, not a PASS: too many and too few', async () => {
  // Config: 120 a minute (20 at once). The gateway holds 10, so it refuses about 30 of 40 where the rule gives about 20.
  let out = await otherLimitRun(120, '--rate-clients', '40', '--rate-requests', '1', '--rate-window', '0');
  assert.match(out, /WARN inference: bucket-model rate limit refused \d+ of 40 requests, where its rule gives \d+ to \d+ \(more than the rule gives: the limit is enforced lower than configured\)/, out);
  assert.doesNotMatch(out, /PASS inference: bucket-model rate limit enforced/);
  // Config: 6 a minute (1 at once). The gateway answers 10 of 20 where the rule answers 1 or 2.
  out = await otherLimitRun(6, '--rate-clients', '20', '--rate-requests', '1', '--rate-window', '0');
  assert.match(out, /WARN inference: bucket-model rate limit refused \d+ of 20 requests, where its rule gives \d+ to \d+ \(fewer than the rule gives: the limit is enforced higher than configured\)/, out);
  assert.doesNotMatch(out, /PASS inference: bucket-model rate limit enforced/);
});
