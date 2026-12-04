// Tests for "Find gateways" (POST /api/find): the Capella control plane is asked first, and
// AWS only for the gateway instance the config fetch needs, in the regions Capella named.
// Run: cd ui && npm test   (needs bash, curl, jq and openssl; a mock control plane over https
// on 127.0.0.1 and a stub "aws" first on PATH: no AWS, nothing outside a temp folder)
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
const PORT = Number(process.env.TEST_PORT || 4599);
const ORG = '11111111-2222-4333-8444-555555555555';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigw-find-test-'));
const awsLog = path.join(dir, 'aws.log');
const awsMode = path.join(dir, 'aws.mode'); // "ok"; "nocreds": the stub's sign-in check fails; "none": no gateway anywhere
let server;
let base;
let cp;
let cpUrl;
let models = []; // what the mock control plane lists
let refuse = false; // the mock control plane refuses the sign-in
// The deploy form: the mock's serverless catalog, what the organization has deployed (null:
// the listing the lookup tests use), and every model-creating POST it received.
const NOVA = 'aaaaaaaa-0000-4000-8000-000000000001';
const EMBED = 'aaaaaaaa-0000-4000-8000-000000000002';
const CATALOG = [
  { id: NOVA, modelName: 'amazon.nova-lite-v1:0', modelType: 'text-generation', modelProvider: 'amazon', modelServingMode: 'serverless', regions: ['eu-west-2', 'us-east-1', 'us-west-2'] },
  { id: EMBED, modelName: 'cohere.embed-english-v3', modelType: 'embedding-generation', modelProvider: 'cohere', modelServingMode: 'serverless', regions: ['us-east-1'] },
  { id: 'aaaaaaaa-0000-4000-8000-000000000003', modelName: 'meta.llama3-8b-instruct-v1:0', modelType: 'text-generation', modelProvider: 'meta', modelServingMode: 'serverless', regions: ['us-west-2'] },
];
let deployed = null;
let posts = [];
let postRefused = false;
let cpCalls = []; // every other request the mock control plane received

const model = (id, name, region, endpoint) => ({
  data: { id, modelConfig: { modelName: name, status: 'healthy', cloudConfig: { region: { name: region } } }, network: { endpoint } },
});

before(async () => {
  // A stub aws: it answers the two calls the gateway search makes and logs the region of each
  // search. It has one gateway instance in every region it is asked about.
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'aws'), `#!/bin/sh
region=""
prev=""
for a in "$@"; do
  [ "$prev" = "--region" ] && region="$a"
  prev="$a"
done
case "$1 $2" in
  "sts get-caller-identity")
    [ "$(cat '${awsMode}' 2>/dev/null)" = "nocreds" ] && { echo "Unable to locate credentials" >&2; exit 255; }
    echo "arn:aws:iam::000000000000:user/tester" ;;
  "ec2 describe-instances")
    echo "$region" >> '${awsLog}'
    [ "$(cat '${awsMode}' 2>/dev/null)" = "none" ] && exit 0
    only=$(cat "$(dirname "$0")/aws.only" 2>/dev/null)
    [ -n "$only" ] && [ "$only" != "$region" ] && exit 0
    printf 'i-0123456789abcdef0\\tcapella-ai-gateway-%s\\tgw.%s.example.test\\t10.0.0.5\\tt3.large\\t2026-01-01T00:00:00+00:00\\n' "$region" "$region" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });

  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
  cp = https.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) }, (req, res) => {
    const url = new URL(req.url, 'https://x');
    const send = (code, body) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.method === 'POST' && url.pathname === '/sessions') return refuse ? send(401, { message: 'bad credentials' }) : send(200, { jwt: 'test-jwt' });
    const org = `/v2/organizations/${ORG}/languagemodels`;
    if (req.method !== 'POST') cpCalls.push(`${req.method} ${url.pathname.slice(org.length) || '/'}`);
    if (req.method === 'GET' && url.pathname === `${org}/deployment-options`) {
      // The real API refuses this listing without a page, and pages it.
      if (!url.searchParams.get('page')) return send(422, { errorType: 'PaginationQueryParamRequired', message: "The query param 'page' is required." });
      const page = Number(url.searchParams.get('page'));
      return send(200, { cursor: { pages: { page, last: 2 } }, data: page === 1 ? CATALOG.slice(0, 2) : CATALOG.slice(2) });
    }
    if (req.method === 'GET' && url.pathname === `${org}/deployment-options/regions`) {
      return send(200, { data: [{ regionName: 'us-east-1', displayName: 'US East (N. Virginia)' }, { regionName: 'us-west-2', displayName: 'US West (Oregon)' }] });
    }
    if (req.method === 'POST' && url.pathname === org) {
      let text = '';
      req.on('data', (c) => { text += c; });
      return req.on('end', () => {
        posts.push({ auth: req.headers.authorization, body: JSON.parse(text) });
        return postRefused ? send(400, { code: 400, message: 'cannot create model with duplicate name' }) : send(202, { id: 'new-model-id' });
      });
    }
    if (url.pathname !== org) return send(404, {});
    if (url.searchParams.get('servingMode') === 'serverless' && deployed) return send(200, { cursor: { pages: { page: 1, last: 1 } }, data: deployed });
    return send(200, { cursor: { pages: { page: 1, last: 1 } }, data: url.searchParams.get('servingMode') ? [] : models });
  });
  await new Promise((resolve) => cp.listen(PORT + 5, '127.0.0.1', resolve));
  cpUrl = `https://127.0.0.1:${cp.address().port}/v2/organizations/${ORG}`;

  const envFile = path.join(dir, '.env');
  // Stage has a console URL, so a control plane URL on its host is known to be Stage.
  fs.writeFileSync(envFile, `AIGW_CONFIG_DIR=${path.join(dir, 'configs')}\nENV_STAGE_UI_URL=https://ui.stage.example.test/\n`);
  const env = { ...process.env, NO_OPEN: '1', PORT: String(PORT + 6), ENV_FILE: envFile, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
    UI_HISTORY_DIR: path.join(dir, 'history'), AIGW_DOCTOR_KEYS_DIR: path.join(dir, 'keys') };
  for (const k of ['CP_USER', 'CP_PASSWORD', 'CP_JWT', 'AIGW_FETCH_REGIONS', 'AWS_PROFILE']) delete env[k];
  server = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'pipe', 'inherit'] });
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
  cp?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// find: one lookup; returns the answer and the regions the stub aws was searched in.
async function find(body, { list = [model('m1', 'model-one', 'eu-west-1', 'https://gw.eu.example.test')], mode = 'ok', refused = false } = {}) {
  models = list;
  refuse = refused;
  fs.writeFileSync(awsMode, mode);
  fs.rmSync(awsLog, { force: true });
  const resp = await fetch(`${base}/api/find`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: ORG, ...body }) });
  const searched = fs.existsSync(awsLog) ? fs.readFileSync(awsLog, 'utf8').split('\n').filter(Boolean).sort() : [];
  return { status: resp.status, data: await resp.json(), searched };
}
const signIn = () => ({ cpUrl, cpUser: 'me@example.test', cpPassword: 'secret', insecureTls: true });

test('Capella is asked first, and AWS only in the region Capella names', async () => {
  const r = await find(signIn());
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.models.length, 1);
  assert.equal(r.data.user, 'me@example.test');
  assert.deepEqual(r.data.endpoints.map((e) => [e.region, e.url]), [['eu-west-1', 'https://gw.eu.example.test']]);
  assert.deepEqual(r.searched, ['eu-west-1']); // not the default us-east-1 and us-east-2
  assert.equal(r.data.gateways.length, 1);
  assert.equal(r.data.gateways[0].region, 'eu-west-1');
  assert.equal(r.data.gateways[0].instance, 'i-0123456789abcdef0');
  assert.equal(r.data.gateways[0].endpoint, 'https://gw.eu.example.test'); // Capella's endpoint, on the AWS instance
  assert.equal(r.data.capellaError, '');
  assert.equal(r.data.awsError, '');
});

test('models in two regions: AWS is asked in both, and nowhere else', async () => {
  const r = await find(signIn(), { list: [model('m1', 'one', 'eu-west-1', 'https://a.example.test'), model('m2', 'two', 'ap-south-1', 'https://b.example.test')] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.searched, ['ap-south-1', 'eu-west-1']);
  assert.deepEqual(r.data.gateways.map((g) => g.region).sort(), ['ap-south-1', 'eu-west-1']);
});

test('a typed Region wins over the region Capella names', async () => {
  const r = await find({ ...signIn(), region: 'us-west-2' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.searched, ['us-west-2']);
  assert.equal(r.data.models.length, 1); // Capella's answer is still returned
  assert.equal(r.data.gateways[0].endpoint, ''); // Capella has no endpoint in that region
});

test('without a Capella sign-in AWS is searched as before, and the answer says Capella was not asked', async () => {
  const r = await find({});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.capellaSkipped, true);
  assert.match(r.data.capellaError, /an organization id alone|login and password/);
  assert.deepEqual(r.searched, ['us-east-1', 'us-east-2']);
  assert.equal(r.data.gateways.length, 2);
  assert.deepEqual(r.data.models, []);
});

test('a refused Capella sign-in falls back to AWS and gives the reason', async () => {
  const r = await find(signIn(), { refused: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.capellaSkipped, false);
  assert.ok(r.data.capellaError.length > 0);
  assert.doesNotMatch(JSON.stringify(r.data), /secret/); // the password is not echoed
  assert.deepEqual(r.searched, ['us-east-1', 'us-east-2']);
  assert.equal(r.data.gateways.length, 2);
});

test('Capella answered but AWS has no credentials: the models are returned with the AWS reason', async () => {
  const r = await find(signIn(), { mode: 'nocreds' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.models.length, 1);
  assert.deepEqual(r.data.gateways, []);
  assert.match(r.data.awsError, /AWS credentials/);
  assert.deepEqual(r.searched, []);
});

test('Stage and Production give no AWS access: Capella alone answers and AWS is not asked', async () => {
  for (const environment of ['stage', 'prod']) {
    const r = await find({ ...signIn(), environment });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.models.length, 1);
    assert.deepEqual(r.data.gateways, []);
    assert.deepEqual(r.searched, []);
    assert.match(r.data.awsError, /gives no AWS access/);
  }
  // Without a Capella answer there is nothing to show, and AWS is still not asked.
  const r = await find({ environment: 'stage' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /Stage gives no AWS access/);
  assert.deepEqual(r.searched, []);
  // The config fetch itself is refused there too.
  const resp = await fetch(`${base}/api/sandboxes`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ environment: 'stage', name: 'stage-gw', from: ORG, gatewayRegion: 'us-east-1', gatewayInstance: 'i-0123456789abcdef0' }) });
  assert.equal(resp.status, 400);
  assert.match((await resp.json()).error, /Stage gives no access to its nodes/);
  assert.deepEqual(fs.existsSync(awsLog), false);
});

test('Stage is recognised by a typed control plane URL too, on the Sandbox tab and without a sign-in', async () => {
  const r = await find({ environment: 'sandbox', cpUrl: `https://api.stage.example.test/v2/organizations/${ORG}` });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /Stage gives no AWS access/);
  assert.deepEqual(r.searched, []);
  // The config fetch reads the environment from the pasted URL as well.
  const resp = await fetch(`${base}/api/sandboxes`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'stage-gw2', from: `https://ui.stage.example.test/?oid=${ORG}`, gatewayRegion: 'us-east-1', gatewayInstance: 'i-0123456789abcdef0' }) });
  assert.equal(resp.status, 400);
  assert.match((await resp.json()).error, /Stage gives no access to its nodes/);
});

test('AWS answers but has no gateway: the reason is said in words, with and without Capella', async () => {
  // No sign-in and nothing in AWS: an error with text, never an empty one.
  let r = await find({}, { mode: 'none' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /no running .* instance is tagged|no AI gateway/);
  assert.deepEqual(r.searched, ['us-east-1', 'us-east-2']);
  // Capella answered: its models are returned, and the AWS reason names what was searched.
  r = await find(signIn(), { mode: 'none' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.models.length, 1);
  assert.deepEqual(r.data.gateways, []);
  assert.match(r.data.awsError, /no running .* instance is tagged|no AI gateway/);
  assert.match(r.data.awsError, /eu-west-1/);
});

test('one of two regions without a gateway: the other is returned and the miss is reported', async () => {
  // The stub has a gateway only where the mode file says so: here AWS is asked twice and one answer is empty.
  fs.writeFileSync(path.join(dir, 'bin', 'aws.only'), 'eu-west-1');
  const r = await find(signIn(), { list: [model('m1', 'one', 'eu-west-1', 'https://a.example.test'), model('m2', 'two', 'ap-south-1', 'https://b.example.test')] });
  fs.rmSync(path.join(dir, 'bin', 'aws.only'));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.gateways.map((g) => g.region), ['eu-west-1']);
  assert.match(r.data.awsError, /ap-south-1: /);
});

test('a sign-in that cannot be used (not an email) counts as Capella not asked', async () => {
  const r = await find({ ...signIn(), cpUser: 'not-an-email' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.capellaSkipped, true);
  assert.match(r.data.capellaError, /must be an email address/);
  assert.deepEqual(r.searched, ['us-east-1', 'us-east-2']);
});

test('nothing from Capella and nothing from AWS is an error that gives both reasons', async () => {
  const r = await find(signIn(), { mode: 'nocreds', refused: true });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /AWS credentials/);
  assert.match(r.data.error, /Capella lookup did not help/);
});

test('an organization with no models in Capella is searched in the default regions', async () => {
  const r = await find(signIn(), { list: [] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.models, []);
  assert.match(r.data.capellaError, /has no language models/); // the script's own words, shown next to the AWS result
  assert.equal(r.data.capellaSkipped, false);
  assert.deepEqual(r.searched, ['us-east-1', 'us-east-2']);
  assert.equal(r.data.gateways.length, 2);
});

test('a bad region or a URL without the organization is refused before any lookup', async () => {
  let r = await find({ ...signIn(), region: 'nowhere' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /invalid region/);
  assert.deepEqual(r.searched, []);
  r = await find({ ...signIn(), from: 'https://console.example.test/' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /organization/);
  assert.deepEqual(r.searched, []);
});

test('the old lookup routes are gone: the page has one way in', async () => {
  for (const route of ['/api/models', '/api/gateways']) {
    const resp = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(resp.status, 404, route);
  }
});

// ---- The deploy form: POST /api/cp/deploy/options and /api/cp/deploy ----

const serverless = (name, catalogId, modelName, region, rpm) => ({
  data: { id: `id-${name}`, name, modelConfig: { modelCatalogId: catalogId, modelName, status: 'healthy', cloudConfig: { provider: 'aws', region: { name: region } },
    ...(rpm ? { parameters: { limits: { requestsPerMinute: rpm } } } : {}) } },
});

// deploy: one call to a deploy route with a clean mock; returns the answer, the POSTs the
// mock control plane received and its other calls.
async function deploy(route, body, { have = [serverless('existing', NOVA, 'amazon.nova-lite-v1:0', 'us-east-1', 100)], refused = false, postFails = false } = {}) {
  deployed = have;
  refuse = refused;
  postRefused = postFails;
  posts = [];
  cpCalls = [];
  try {
    const resp = await fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cpUrl, cpUser: 'me@example.test', cpPassword: 'secret', verifyTls: false, ...body }) });
    return { status: resp.status, data: await resp.json(), posts, calls: cpCalls };
  } finally {
    deployed = null;
    refuse = false;
    postRefused = false;
  }
}
const want = (more = {}) => ({ modelCatalogId: NOVA, region: 'us-west-2', name: 'my-nova', requestsPerMinute: '60', ...more });

test('deploy options: the whole paged catalog, the regions and the deployed models, with GETs only', async () => {
  const r = await deploy('/api/cp/deploy/options', {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.models.map((m) => m.modelName), ['amazon.nova-lite-v1:0', 'cohere.embed-english-v3', 'meta.llama3-8b-instruct-v1:0']); // both pages
  assert.deepEqual(r.data.models[0].regions, ['us-east-1', 'us-west-2']); // not eu-west-2: the catalog has it, the regions listing does not
  assert.deepEqual(r.data.regions.map((x) => x.name), ['us-east-1', 'us-west-2']);
  assert.deepEqual(r.data.deployed, [{ id: 'id-existing', name: 'existing', modelCatalogId: NOVA, modelName: 'amazon.nova-lite-v1:0', region: 'us-east-1', status: 'healthy', requestsPerMinute: 100 }]);
  assert.equal(r.posts.length, 0);
  assert.ok(r.calls.length >= 4 && r.calls.every((c) => c.startsWith('GET ')), r.calls.join(', '));
});

test('show request: the request is built and checked, and nothing is sent to create a model', async () => {
  const r = await deploy('/api/cp/deploy', want());
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.sent, false);
  assert.deepEqual(r.data.request, { method: 'POST', url: `${cpUrl}/languagemodels`, body: {
    servingMode: 'serverless', name: 'my-nova', modelCatalogId: NOVA, config: { provider: 'hostedAWS', region: 'us-west-2' },
    parameters: { limits: { requestsPerMinute: 60 } } } });
  assert.equal(r.data.newGateway, true); // no model of the organization in us-west-2 yet
  assert.equal(r.posts.length, 0);
  // Anything but send: true (the text "true" too) only shows the request.
  for (const send of [undefined, 'true', 1, 'yes']) assert.equal((await deploy('/api/cp/deploy', want({ send }))).posts.length, 0, String(send));
});

test('deploy: with send the control plane receives exactly the request shown, once', async () => {
  const shown = (await deploy('/api/cp/deploy', want())).data.request.body;
  const r = await deploy('/api/cp/deploy', want({ send: true }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.sent, true);
  assert.equal(r.data.id, 'new-model-id');
  assert.equal(r.posts.length, 1);
  assert.deepEqual(r.posts[0].body, shown);
  assert.equal(r.posts[0].auth, 'Bearer test-jwt');
  assert.deepEqual(r.calls.filter((c) => !c.startsWith('GET ')), []); // no DELETE, no pause, nothing else
});

test('deploy: no rate limit leaves the parameters out, and a second region with a model needs no new gateway', async () => {
  const r = await deploy('/api/cp/deploy', want({ modelCatalogId: EMBED, region: 'us-east-1', name: 'embed one', requestsPerMinute: '' }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.request.body, { servingMode: 'serverless', name: 'embed one', modelCatalogId: EMBED, config: { provider: 'hostedAWS', region: 'us-east-1' } });
  assert.equal(r.data.newGateway, false);
});

test('deploy: Stage and Production are refused before the control plane is asked, also with send', async () => {
  const cases = [
    [{ environment: 'stage' }, /not on Stage/],
    [{ environment: 'prod' }, /not on Production/],
    [{ environment: 'sandbox', cpUrl: `https://api.stage.example.test/v2/organizations/${ORG}` }, /not on Stage/], // the URL says Stage
    [{ environment: 'dev', cpUrl: `https://api.cloud.couchbase.com/v2/organizations/${ORG}` }, /not on Production/],
  ];
  for (const [more, reason] of cases) {
    for (const route of ['/api/cp/deploy', '/api/cp/deploy/options']) {
      const r = await deploy(route, want({ send: true, ...more }));
      assert.equal(r.status, 400, `${route} ${JSON.stringify(more)}`);
      assert.match(r.data.error, reason);
      assert.equal(r.posts.length, 0);
      assert.deepEqual(r.calls, []); // not even a read
    }
  }
  assert.equal((await deploy('/api/cp/deploy', want({ environment: 'dev' }))).status, 200); // Dev is allowed
});

test('deploy: input the catalog or the organization does not allow is refused with the reason, and nothing is posted', async () => {
  const cases = [
    [{ modelCatalogId: '' }, /pick a model/],
    [{ modelCatalogId: 'aaaaaaaa-0000-4000-8000-00000000ffff' }, /not in the serverless catalog/],
    [{ region: 'eu-west-1' }, /not offered in eu-west-1 \(it is in us-east-1, us-west-2\)/],
    [{ region: 'eu-west-2' }, /not offered in eu-west-2/], // in the catalog, but not a region this organization can deploy in
    [{ region: 'nowhere' }, /pick the region/],
    [{ region: 'us-east-1' }, /already deployed in us-east-1 as "existing"/],
    [{ name: 'existing' }, /name "existing" is already used/],
    [{ name: '' }, /enter a name/],
    [{ name: '-starts-with-dash' }, /enter a name/],
    [{ name: 'x'.repeat(65) }, /enter a name/],
    [{ name: 'bad/name' }, /enter a name/],
    [{ requestsPerMinute: '0' }, /from 1 to 6000/],
    [{ requestsPerMinute: '6001' }, /from 1 to 6000/],
    [{ requestsPerMinute: '1.5' }, /from 1 to 6000/],
    [{ requestsPerMinute: 'many' }, /from 1 to 6000/],
  ];
  for (const [more, reason] of cases) {
    const r = await deploy('/api/cp/deploy', want({ send: true, ...more }));
    assert.equal(r.status, 400, JSON.stringify(more));
    assert.match(r.data.error, reason, JSON.stringify(more));
    assert.equal(r.posts.length, 0, JSON.stringify(more));
  }
  for (const rpm of ['1', '6000']) assert.equal((await deploy('/api/cp/deploy', want({ requestsPerMinute: rpm }))).status, 200, rpm); // the edges are in
});

test('deploy: a refused sign-in and a refusal by the control plane are reported without the password', async () => {
  const login = await deploy('/api/cp/deploy', want({ send: true }), { refused: true });
  assert.equal(login.status, 400);
  assert.match(login.data.error, /login as me@example.test failed \(HTTP 401\)/);
  assert.equal(login.posts.length, 0);
  const post = await deploy('/api/cp/deploy', want({ send: true }), { postFails: true });
  assert.equal(post.status, 400);
  assert.match(post.data.error, /deploying amazon.nova-lite-v1:0: HTTP 400: cannot create model with duplicate name/);
  for (const r of [login, post]) assert.doesNotMatch(JSON.stringify(r.data), /secret/);
  const shown = await deploy('/api/cp/deploy', want());
  assert.doesNotMatch(JSON.stringify(shown.data), /secret|test-jwt/); // nor in the request shown
});
