// Tests for the environment tabs' server rules: which environment a gateway belongs to, the
// saved environment URLs, and what an environment without node access refuses.
// Run: cd ui && npm test   (Node 18 or later; no AWS, no gateway, nothing outside a temp folder)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
const ORG = '11111111-2222-4333-8444-555555555555';
const OTHER_ORG = '99999999-2222-4333-8444-555555555555';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigw-ui-test-'));
const envFile = path.join(dir, '.env');
const config = (name) => path.join(dir, 'configs', `${name}.config.json`);
let server;
let base;

before(async () => {
  fs.mkdirSync(path.join(dir, 'configs'));
  for (const name of ['sb1', 'dv1', 'st1']) fs.writeFileSync(config(name), JSON.stringify({ modelConfig: { models: [] } }));
  fs.writeFileSync(envFile, [
    `AIGW_CONFIG_DIR=${path.join(dir, 'configs')}`,
    'SANDBOXES=sb2',
    'SCOPE=all',
    'API_KEY_SOURCE=create',
    `DV1_CP_URL=https://api.dev.example.test/v2/organizations/${ORG}`,
    `ENV_DEV_UI_URL=https://dev.example.test/product-hub/models?oid=${ORG}`,
    `ENV_STAGE_UI_URL=https://stage.example.test/databases?oid=${ORG}`,
    'ENV_PROD_FM_URL=fm.example.test',
    'ST1_ENV=stage',
    `ST1_TENANT_ID=${OTHER_ORG}`,
    '',
  ].join('\n'));
  server = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, NO_OPEN: '1', PORT: process.env.TEST_PORT || '4599', ENV_FILE: envFile,
      UI_HISTORY_DIR: path.join(dir, 'history'), AIGW_DOCTOR_KEYS_DIR: path.join(dir, 'keys'),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  // The server prints the address it listens on (the next free port when the first is taken).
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
  fs.rmSync(dir, { recursive: true, force: true });
});

async function post(route, body) {
  const resp = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: resp.status, data: await resp.json() };
}

async function list() {
  const data = await (await fetch(`${base}/api/sandboxes`)).json();
  return { envs: Object.fromEntries(data.environments.map((e) => [e.id, e])), gateways: Object.fromEntries(data.sandboxes.map((s) => [s.name, s])) };
}

const refused = (r) => r.status === 400 && /gives no access to its nodes/.test(r.data.error);

test('four environments, with the control plane derived from the console URL', async () => {
  const { envs } = await list();
  assert.deepEqual(Object.keys(envs), ['sandbox', 'dev', 'stage', 'prod']);
  assert.equal(envs.dev.cpUrl, `https://api.dev.example.test/v2/organizations/${ORG}`);
  assert.equal(envs.dev.orgId, ORG);
  assert.equal(envs.prod.uiUrl, 'https://cloud.couchbase.com/');
  assert.deepEqual([envs.sandbox.nodeAccess, envs.dev.nodeAccess, envs.stage.nodeAccess, envs.prod.nodeAccess], [true, true, false, false]);
});

test('a value in .env that is not an https URL is reported, not used', async () => {
  const { envs } = await list();
  assert.equal(envs.prod.fmUrl, '');
  assert.deepEqual(envs.prod.invalid, ['ENV_PROD_FM_URL']);
});

test('a gateway is in the environment .env names, else the one its host names, else sandbox', async () => {
  const { gateways } = await list();
  assert.equal(gateways.st1.env, 'stage');
  assert.equal(gateways.dv1.env, 'dev');
  assert.equal(gateways.sb1.env, 'sandbox');
});

test('without node access a gateway is models-only with a Capella key, in its own organization', async () => {
  const { gateways } = await list();
  assert.equal(gateways.st1.values.scope, 'inference');
  assert.equal(gateways.st1.values.keySource, 'capella'); // the global "create" needs the gateway's admin secret
  assert.equal(gateways.st1.values.cpUrl, `https://api.stage.example.test/v2/organizations/${OTHER_ORG}`);
  assert.equal(gateways.dv1.values.scope, 'all');
  assert.equal(gateways.dv1.values.keySource, 'create');
});

test('environment URLs are saved to .env; unusable ones are refused', async () => {
  const ok = await post('/api/environments/save', { id: 'stage', fmUrl: 'https://fm.stage.example.test/#/gateways' });
  assert.equal(ok.status, 200);
  assert.match(fs.readFileSync(envFile, 'utf8'), /^ENV_STAGE_FM_URL='https:\/\/fm\.stage\.example\.test\/#\/gateways'$/m);
  assert.equal((await list()).envs.stage.fmUrl, 'https://fm.stage.example.test/#/gateways');
  for (const bad of ['http://stage.example.test/', 'https://fm.example.test/\nX=1', 'https://user:pw@fm.example.test/', 'stage.example.test']) {
    assert.equal((await post('/api/environments/save', { id: 'stage', fmUrl: bad })).status, 400, bad);
  }
  assert.equal((await post('/api/environments/save', { id: 'qa', uiUrl: 'https://qa.example.test/' })).status, 400);
});

test('a Stage gateway refuses infra runs, build installs, terminals and the Couchbase console', async () => {
  const run = { sandbox: 'st1', config: config('st1'), mode: 'check' };
  assert.ok(refused(await post('/api/run', { ...run, inferenceOnly: false })));
  assert.ok(refused(await post('/api/run', { ...run, inferenceOnly: true, installBuild: { url: 'https://builds.example.test/x.gz', install: true } })));
  assert.ok(refused(await post('/api/terminals', { sandbox: 'st1', node: 'aigw' })));
  assert.ok(refused(await post('/api/console', { sandbox: 'st1' })));
});

test('a custom run is judged by what it points at, not by the tab it names', async () => {
  const build = { installBuild: { url: 'https://builds.example.test/x.gz', install: true } };
  const custom = { sandbox: '', mode: 'check', inferenceOnly: false, config: config('sb1') };
  // The Sandbox tab (or no tab at all) with a Stage control plane URL.
  assert.ok(refused(await post('/api/run', { ...custom, environment: 'sandbox', cpUrl: `https://api.stage.example.test/v2/organizations/${ORG}`, ...build })));
  assert.ok(refused(await post('/api/run', { ...custom, cpUrl: 'https://api.stage.example.test' })));
  // A Stage gateway's config file.
  assert.ok(refused(await post('/api/run', { ...custom, environment: 'sandbox', config: config('st1') })));
  assert.ok(refused(await post('/api/terminals', { sandbox: '', environment: 'sandbox', config: config('st1'), node: 'aigw' })));
  // The Production tab.
  assert.ok(refused(await post('/api/run', { ...custom, environment: 'prod' })));
});

test('what an environment allows passes the guard', async () => {
  // A missing config stops these before anything is started, with its own message.
  const gone = path.join(dir, 'configs', 'gone.json');
  for (const body of [
    { sandbox: 'st1', config: gone, mode: 'check', inferenceOnly: true },
    { sandbox: 'sb1', config: gone, mode: 'check', inferenceOnly: false },
    { sandbox: '', environment: 'dev', config: gone, mode: 'check', inferenceOnly: false },
  ]) {
    const r = await post('/api/run', body);
    assert.equal(r.status, 400);
    assert.match(r.data.error, /config not found/);
  }
});

test('adding a gateway writes its environment; reserved names are refused on both add paths', async () => {
  const added = await post('/api/sandboxes', { name: 'pr1', environment: 'prod', configJson: '{"modelConfig":{"models":[]}}' });
  assert.equal(added.status, 200);
  assert.match(fs.readFileSync(envFile, 'utf8'), /^PR1_ENV=prod$/m);
  assert.equal((await list()).gateways.pr1.env, 'prod');
  assert.equal((await post('/api/sandboxes', { name: 'zz1', environment: 'qa', configJson: '{"modelConfig":{}}' })).status, 400);
  const upload = await post('/api/sandboxes', { name: 'env-dev', configJson: '{"modelConfig":{}}' });
  assert.match(upload.data.error, /cannot start with "env"/);
  const fetched = await post('/api/sandboxes', { name: 'env-dev', from: ORG, gatewayRegion: 'us-east-1', gatewayInstance: 'i-0123456789abcdef0' });
  assert.match(fetched.data.error, /cannot start with "env"/);
});

test('a sandbox does not take its domain from a Dev control plane URL', async () => {
  const r = await post('/api/links', { sandbox: 'sb2' });
  assert.equal(r.status, 400, JSON.stringify(r.data));
});

test('ENV_<ID>_NODE_ACCESS=yes turns the node actions back on', async () => {
  fs.appendFileSync(envFile, 'ENV_STAGE_NODE_ACCESS=yes\n');
  assert.equal((await list()).envs.stage.nodeAccess, true);
  const r = await post('/api/run', { sandbox: 'st1', config: path.join(dir, 'configs', 'gone.json'), mode: 'check', inferenceOnly: false });
  assert.match(r.data.error, /config not found/);
});
