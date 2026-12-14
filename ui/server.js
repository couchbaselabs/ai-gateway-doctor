// Local web UI for aigw-doctor.sh: lists the sandboxes set up in .env,
// starts runs from a form, and streams each run's output to the browser over
// Server-Sent Events. Each sandbox keeps its own current (or last) run.
//
// It listens on 127.0.0.1 only, because the doctor runs with this machine's AWS
// credentials. Only dry-run and check modes are offered (apart from installing a gateway
// build, which the page confirms first): --fix asks for confirmation
// on the terminal, which a browser cannot answer.
//
// Secrets from .env (CP_PASSWORD, AIGW_API_KEY and their per-sandbox forms) never go to
// the browser; they reach the doctor only through its environment.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(HERE, '..', 'aigw-doctor.sh');
const PUBLIC_DIR = path.join(HERE, 'public');
const ENV_FILE = path.resolve(process.env.ENV_FILE || path.join(HERE, '.env'));
const HOST = '127.0.0.1';
const FIRST_PORT = Number(process.env.PORT || 4545);
const PORT_TRIES = 20; // if the port is taken, try the next ones
let PORT = FIRST_PORT; // the port actually listened on
const MAX_BODY = 64 * 1024;
const MAX_CONFIG_BODY = 2 * 1024 * 1024; // adding a sandbox may upload its config.json
const DEFAULT_CONFIG_DIR = '~/.aigw-doctor/configs';
const CUSTOM = '_custom'; // runs started without picking a sandbox
// Every run's events are kept as JSON lines, one file per run, so finished runs can be
// reopened after a restart. The files hold what the page shows, which has no secrets.
const HISTORY_DIR = path.resolve(expandHome(process.env.UI_HISTORY_DIR || '~/.aigw-doctor/ui-history'));
const HISTORY_KEEP = 50; // runs kept per sandbox

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};

// Form fields that map to doctor options. Each value must match its pattern.
const OPTIONS = {
  region: ['--region', /^[a-z]{2}(-[a-z]+)+-\d$/],
  tenantId: ['--tenant-id', /^[0-9a-fA-F-]{8,64}$/],
  cbInstance: ['--cb-instance', /^i-[0-9a-f]{8,17}$/],
  aigwInstance: ['--aigw-instance', /^i-[0-9a-f]{8,17}$/],
  aigwUrl: ['--aigw-url', /^https?:\/\/[\w.-]+(:\d+)?\/?$/],
  cpUser: ['--cp-user', /^[\w.+-]+@[\w.-]+$/],
  cpUrl: ['--cp-url', /^https:\/\/[\w.-]+(:\d+)?(\/v\d+\/organizations\/[0-9a-fA-F-]+)?\/?$/],
  orgId: ['--org-id', /^[0-9a-fA-F-]{8,64}$/],
  models: ['--models', /^[\w.:/@,-]+$/],
  threshold: ['--threshold', /^\d{1,2}$/],
  embeddingDimensions: ['--embedding-dimensions', /^[1-9]\d{0,4}$/],
  // The clients pattern of the rate limit test; sent only with "Test rate limits" ticked.
  rateClients: ['--rate-clients', /^([1-9]\d?|1\d\d|200)$/], // no leading zero: the script would read it as octal
  rateRequests: ['--rate-requests', /^(1|2|mix)$/],
  rateWindow: ['--rate-window', /^(0|[1-9]\d?|1[01]\d|120)$/],
};
const FLAGS = {
  inferenceOnly: '--inference-only',
  createApiKey: '--create-api-key',
  skipInference: '--skip-inference',
  capellaApiKey: '--capella-api-key',
  probeCache: '--probe-cache',
  probeJailbreak: '--probe-jailbreak',
  probeHarmfulContent: '--probe-harmful-content',
  probeModelRefs: '--probe-model-refs',
  probeRateLimit: '--probe-rate-limit',
  probeBatch: '--probe-batch',
};

// .env keys and the form field each fills. "<SANDBOX>_<KEY>" sets one sandbox
// (my-sandbox -> MY_SANDBOX_REGION); the bare key is the default for every sandbox.
const ENV_FIELDS = {
  CONFIG: 'config',
  REGION: 'region',
  TENANT_ID: 'tenantId',
  ORG_ID: 'orgId',
  CP_URL: 'cpUrl',
  CP_USER: 'cpUser',
  AIGW_URL: 'aigwUrl',
  AIGW_INSTANCE: 'aigwInstance',
  CB_INSTANCE: 'cbInstance',
  MODELS: 'models',
  THRESHOLD: 'threshold',
  EMBEDDING_DIMENSIONS: 'embeddingDimensions',
  API_KEY_FILE: 'apiKeyFile',
  API_KEY_SOURCE: 'keySource',
  SCOPE: 'scope',
  MODE: 'mode',
  FM_URL: 'fmUrl', // Fleet Manager, where the gateway config can be downloaded
  UI_URL: 'uiUrl', // the sandbox's Capella console
};
const SECRETS = ['CP_PASSWORD', 'AIGW_API_KEY'];

const runs = new Map(); // sandbox -> current or last run
const watchers = new Map(); // sandbox -> streams following the sandbox's latest run
const history = new Map(); // sandbox -> run summaries, newest first

function expandHome(p) {
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

// ---------- history ----------

function historyDir(sandbox) {
  return path.join(HISTORY_DIR, sandbox.replace(/[^\w.-]/g, '_'));
}

// summarize: a run's summary from its events (counts exclude the repeated summary block).
function summarize(id, events) {
  const sum = { id, startedAt: null, endedAt: null, exit: null, counts: { pass: 0, warn: 0, fail: 0 }, logPath: '', gateway: '' };
  let inSummary = false;
  for (const e of events) {
    if (e.type === 'start') sum.startedAt = e.startedAt;
    else if (e.type === 'exit') Object.assign(sum, { endedAt: e.endedAt, exit: { code: e.code, signal: e.signal } });
    else if (e.type === 'line') {
      if (/^== Summary ==/.test(e.text)) inSummary = true;
      const m = !inSummary && e.text.match(/^ {3}(PASS|WARN|FAIL) /);
      if (m) sum.counts[m[1].toLowerCase()] += 1;
      const log = e.text.match(/^\s*Full log: (.+)$/);
      if (log) sum.logPath = log[1].trim();
      const gw = e.text.match(/^ {3}PASS gateway: AI Gateway (.+)$/);
      if (gw) sum.gateway = gw[1].trim();
    }
  }
  return sum;
}

function readEvents(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
}

// loadHistory: rebuild every sandbox's run list from disk at startup. A run that was
// still going when the server stopped is shown as ended without an exit.
function loadHistory() {
  if (!fs.existsSync(HISTORY_DIR)) return;
  for (const dir of fs.readdirSync(HISTORY_DIR)) {
    const full = path.join(HISTORY_DIR, dir);
    if (!fs.statSync(full).isDirectory()) continue;
    const files = fs.readdirSync(full).filter((f) => f.endsWith('.jsonl')).sort().reverse();
    let sandbox = null;
    const list = [];
    for (const f of files) {
      const events = readEvents(path.join(full, f));
      const start = events.find((e) => e.type === 'start');
      if (!start) continue;
      sandbox = start.sandbox;
      list.push(summarize(f.slice(0, -'.jsonl'.length), events));
    }
    if (sandbox) history.set(sandbox, list);
  }
}

// prune keeps the newest HISTORY_KEEP runs of a sandbox.
function prune(sandbox) {
  const list = history.get(sandbox) || [];
  for (const old of list.splice(HISTORY_KEEP)) fs.rmSync(path.join(historyDir(sandbox), `${old.id}.jsonl`), { force: true });
}

// ---------- .env ----------

// readEnv parses KEY=VALUE lines (optional "export ", quotes and # comments). It is read
// on every request, so edits apply without a restart.
function readEnv() {
  if (!fs.existsSync(ENV_FILE)) return {};
  const env = {};
  for (const raw of fs.readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    const quoted = value.match(/^(["'])(.*?)\1(\s+#.*)?$/);
    if (quoted) value = quoted[2]; // a quoted value may be followed by a comment
    else value = value.replace(/\s+#.*$/, '');
    env[m[1]] = value;
  }
  return env;
}

function envPrefix(name) {
  return name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

function envValue(env, sandbox, key) {
  if (sandbox && sandbox !== CUSTOM) {
    const v = env[`${envPrefix(sandbox)}_${key}`];
    if (v !== undefined && v !== '') return v;
  }
  return env[key] ?? '';
}

// ---------- environments (Sandbox, Dev, Stage, Production) ----------

// The deployment environments a gateway can belong to. Their URLs come from .env
// (ENV_<ID>_UI_URL, ENV_<ID>_FM_URL), not from here: only production's public console is
// built in. nodeAccess: whether the gateway and cache nodes can be reached (Session
// Manager or ssh); without it only the models are checked. ENV_<ID>_NODE_ACCESS=yes|no
// overrides it.
const ENVIRONMENTS = [
  { id: 'sandbox', label: 'Sandbox', nodeAccess: true },
  { id: 'dev', label: 'Dev', nodeAccess: true },
  { id: 'stage', label: 'Stage', nodeAccess: false },
  { id: 'prod', label: 'Production', nodeAccess: false, uiUrl: 'https://cloud.couchbase.com/' },
];

// envUrl: an environment URL as it may be saved and linked: https, a host, no login in it,
// and no character that would break its .env line (spaces, quotes, backslashes, control
// characters). Returns '' for anything else.
function envUrl(value) {
  const text = String(value ?? '').trim();
  if (!text || /[\s"'\\\x00-\x1f\x7f]/.test(text)) return '';
  try {
    const u = new URL(text);
    return u.protocol === 'https:' && u.hostname && !u.username && !u.password ? text : '';
  } catch {
    return '';
  }
}

// consoleParts: the host of a console (or API) URL, the API host that serves it (api.<host>,
// with a leading ui. or fm. dropped, as --from does in the script) and its organization id.
function consoleParts(url) {
  let host;
  try {
    const u = new URL(String(url || ''));
    if (u.protocol !== 'https:') return null;
    host = u.hostname.toLowerCase();
  } catch {
    return null;
  }
  const orgId = (String(url).match(/[?&]oid=([0-9a-fA-F-]{8,64})/) || String(url).match(/\/organizations\/([0-9a-fA-F-]{8,64})/) || [])[1] || '';
  return { host, apiHost: host.startsWith('api.') ? host : `api.${host.replace(/^(ui|fm)\./, '')}`, orgId };
}

// environmentList: the four environments with the URLs .env gives them and what follows
// from the console URL: the control plane URL and, when the URL names it, the organization.
function environmentList(env) {
  return ENVIRONMENTS.map((e) => {
    const key = `ENV_${e.id.toUpperCase()}`;
    // A value in .env that cannot be used is named, so the page can say so.
    const invalid = [`${key}_UI_URL`, `${key}_FM_URL`].filter((k) => env[k] && !envUrl(env[k]));
    const uiUrl = envUrl(env[`${key}_UI_URL`]) || e.uiUrl || '';
    const parts = consoleParts(uiUrl);
    const cpBase = parts ? `https://${parts.apiHost}` : '';
    const access = String(env[`${key}_NODE_ACCESS`] || '').toLowerCase();
    return {
      id: e.id,
      label: e.label,
      uiUrl,
      fmUrl: envUrl(env[`${key}_FM_URL`]),
      orgId: parts?.orgId || '',
      cpBase,
      cpUrl: cpBase && parts.orgId ? `${cpBase}/v2/organizations/${parts.orgId}` : cpBase,
      invalid,
      nodeAccess: /^(yes|true|1)$/.test(access) ? true : /^(no|false|0)$/.test(access) ? false : e.nodeAccess,
    };
  });
}

// entryEnvironment: the environment of a listed gateway: <NAME>_ENV in .env, else the
// environment whose control plane host its own URLs name, else sandbox.
function entryEnvironment(env, name, values, envs) {
  const set = String(env[`${envPrefix(name)}_ENV`] || '').toLowerCase();
  const named = envs.find((e) => e.id === set || (e.id === 'prod' && set === 'production'));
  if (named) return named;
  const hosts = [values.cpUrl, values.uiUrl].map((u) => consoleParts(u)?.apiHost).filter(Boolean);
  return envs.find((e) => e.id !== 'sandbox' && e.cpBase && hosts.includes(consoleParts(e.cpBase).apiHost)) || envs[0];
}

// requestEnvironments: every environment a request touches. The listed gateway's own (else
// the tab the page names, for a custom run), and whatever the request itself points at: the
// environment whose control plane host its URLs name (cpUrl, from, uiUrl), and that of a
// listed gateway whose config file it uses. The tab alone is not trusted: a custom run in
// the Sandbox tab with a Stage control plane URL is a Stage request.
function requestEnvironments(body) {
  const env = readEnv();
  const envs = environmentList(env);
  const list = sandboxList(env);
  const entry = list.find((s) => s.name === body.sandbox);
  const found = new Set();
  const named = envs.find((e) => e.id === (entry ? entry.env : String(body.environment || '')));
  if (named) found.add(named);
  const hosts = [body.cpUrl, body.from, body.uiUrl, entry?.values.cpUrl].map((u) => consoleParts(String(u || '').trim())?.apiHost).filter(Boolean);
  for (const e of envs) if (e.cpBase && hosts.includes(consoleParts(e.cpBase).apiHost)) found.add(e);
  let config = '';
  try {
    config = body.config ? fs.realpathSync(path.resolve(expandHome(String(body.config).trim()))) : '';
  } catch { /* no such file: the run itself reports it */ }
  for (const s of list) {
    if (!config || !s.values.config) continue;
    let own = '';
    try {
      own = fs.realpathSync(path.resolve(expandHome(s.values.config)));
    } catch { /* a listed config that is gone */ }
    if (own === config) found.add(envs.find((e) => e.id === s.env));
  }
  return found.size ? [...found] : [envs[0]];
}

// needNodeAccess: refuse what reaches the gateway or cache node when any environment the
// request touches gives no access to them. The page hides those actions; this is the rule.
function needNodeAccess(body, what) {
  const e = requestEnvironments(body).find((x) => !x.nodeAccess);
  if (!e) return;
  throw new Error(`${e.label} gives no access to its nodes, so ${what} is not available there (ENV_${e.id.toUpperCase()}_NODE_ACCESS=yes in .env changes that)`);
}

// sandboxList: every *.config.json in AIGW_CONFIG_DIR plus the names in SANDBOXES, each
// with its form defaults and which secrets .env holds for it (never the secrets).
function sandboxList(env) {
  const envs = environmentList(env);
  const names = new Map();
  const dir = env.AIGW_CONFIG_DIR && expandHome(env.AIGW_CONFIG_DIR);
  if (dir && fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir).sort()) {
      if (f.endsWith('.config.json')) names.set(f.slice(0, -'.config.json'.length), path.join(dir, f));
    }
  }
  for (const n of (env.SANDBOXES || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!names.has(n)) names.set(n, '');
  }
  return [...names].map(([name, discovered]) => {
    const values = {};
    for (const [key, field] of Object.entries(ENV_FIELDS)) {
      const v = envValue(env, name, key);
      if (v) values[field] = v;
    }
    values.config ||= discovered;
    const environment = entryEnvironment(env, name, values, envs);
    if (environment.id !== 'sandbox') {
      // One console, Fleet Manager and control plane per environment (a sandbox has its own).
      values.uiUrl ||= environment.uiUrl;
      values.fmUrl ||= environment.fmUrl;
      // The control plane URL names the gateway's own organization when it has one.
      const org = values.orgId || values.tenantId || environment.orgId;
      values.cpUrl ||= environment.cpBase && org ? `${environment.cpBase}/v2/organizations/${org}` : environment.cpBase;
      for (const f of ['uiUrl', 'fmUrl', 'cpUrl']) if (!values[f]) delete values[f];
    }
    if (!environment.nodeAccess) {
      // Only the models can be checked, with a key made through Capella unless .env names another.
      values.scope = 'inference';
      // A temporary key is made on the gateway with its admin secret, which needs AWS access.
      const source = envValue(env, name, 'API_KEY_SOURCE');
      values.keySource = /^(capella|file|paste)$/.test(source) ? source : 'capella';
    }
    const secrets = Object.fromEntries(SECRETS.map((s) => [s, Boolean(envValue(env, name, s))]));
    return { name, label: envValue(env, name, 'LABEL') || name, env: environment.id, values, secrets };
  });
}

// ---------- adding a sandbox ----------

const SANDBOX_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/i;
// Form fields a new sandbox may set, with the .env key each is written to.
const ADD_FIELDS = {
  label: ['LABEL', /^[\w .()-]{1,60}$/],
  region: ['REGION', OPTIONS.region[1]],
  tenantId: ['TENANT_ID', OPTIONS.tenantId[1]],
  orgId: ['ORG_ID', OPTIONS.orgId[1]],
  cpUrl: ['CP_URL', OPTIONS.cpUrl[1]],
  cpUser: ['CP_USER', OPTIONS.cpUser[1]],
  aigwUrl: ['AIGW_URL', OPTIONS.aigwUrl[1]],
  aigwInstance: ['AIGW_INSTANCE', OPTIONS.aigwInstance[1]],
  models: ['MODELS', OPTIONS.models[1]],
};

// addSandbox: save an uploaded config into the config directory (or point at an existing
// one) and append the sandbox's settings to .env as a commented block. Values are checked
// against their patterns, so nothing else can be written into .env.
// newSandbox: the checked name and .env lines of a sandbox to add; throws when the name is
// taken or a value does not match its pattern.
// adding: names of sandboxes whose config is being fetched right now. A second add of the
// same name is refused until the first is over, whichever way it adds the config.
const adding = new Set();
function newSandbox(body) {
  const name = String(body.name || '').trim();
  if (!SANDBOX_NAME.test(name)) throw new Error('name: letters, digits and dashes, e.g. dev-1');
  // ENV_<ID>_* keys in .env belong to the environments.
  if (/^env(-|$)/i.test(name)) throw new Error('a name cannot start with "env": those .env keys hold the environments');
  const env = readEnv();
  if (adding.has(name.toLowerCase())) throw Object.assign(new Error(`sandbox ${name} is being added right now`), { status: 409 });
  if (sandboxList(env).some((s) => s.name.toLowerCase() === name.toLowerCase())) {
    throw Object.assign(new Error(`sandbox ${name} already exists`), { status: 409 });
  }
  const prefix = envPrefix(name);
  const lines = [];
  for (const [field, [key, pattern]] of Object.entries(ADD_FIELDS)) {
    const value = String(body[field] ?? '').trim();
    if (!value) continue;
    if (!pattern.test(value)) throw new Error(`invalid ${field}: ${value}`);
    lines.push(`${prefix}_${key}=${/\s/.test(value) ? `"${value}"` : value}`);
  }
  lines.push(...environmentLine(body, prefix));
  return { name, env, prefix, lines };
}

// environmentLine: the <NAME>_ENV line for the environment a gateway is added to.
function environmentLine(body, prefix) {
  const id = String(body.environment || '').trim();
  if (!id) return [];
  if (!ENVIRONMENTS.some((e) => e.id === id)) throw new Error(`unknown environment: ${id}`);
  return [`${prefix}_ENV=${id}`];
}

// newSandboxLines: as newSandbox, for a sandbox whose fetched config file is already in
// the config folder (so the name is listed), checked by addFetchedSandbox beforehand.
function newSandboxLines(body) {
  const name = String(body.name || '').trim();
  const env = readEnv();
  const prefix = envPrefix(name);
  const lines = [];
  for (const [field, [key, pattern]] of Object.entries(ADD_FIELDS)) {
    const value = String(body[field] ?? '').trim();
    if (value && pattern.test(value)) lines.push(`${prefix}_${key}=${/\s/.test(value) ? `"${value}"` : value}`);
  }
  lines.push(...environmentLine(body, prefix));
  return { name, env, prefix, lines };
}

// fromParts: what "Capella URL or id" names. A console URL carries the organization
// (?oid=<org id>, or /organizations/<org id>) and gives the control plane (api.<host>); a
// bare id is looked up as a tag on the gateway's instances. Only the host and id go on.
function fromParts(raw, tenantId = '') {
  const text = String(raw || '').trim();
  const id = /^[0-9a-fA-F-]{8,64}$/;
  if (id.test(text)) return { arg: text, id: text, cpUrl: '' };
  const m = text.match(/^https:\/\/([\w.-]+)(?::\d+)?(?:[/?#]|$)/);
  // A URL without the organization, such as the Fleet Manager's (https://fm.<env>/), gives
  // the environment; the Tenant (org) id field then gives the organization.
  const tenant = String(tenantId || '').trim();
  const oid = (text.match(/[?&]oid=([0-9a-fA-F-]{8,64})/) || text.match(/\/organizations\/([0-9a-fA-F-]{8,64})/) || [])[1]
    || (id.test(tenant) ? tenant : '');
  if (!m) throw new Error('enter a Capella console URL that has the organization (…?oid=<org id>), or the organization id');
  if (!oid) throw new Error('that URL does not name the organization: use a Capella URL with ?oid=<org id>, or fill in Tenant (org) id');
  // cloud.couchbase.com, ui.<env>.<domain> (a sandbox console) and fm.<env>.<domain> (its
  // Fleet Manager) all have their API at api.
  const host = m[1].startsWith('api.') ? m[1] : `api.${m[1].replace(/^(ui|fm)\./, '')}`;
  return { arg: `https://${m[1]}/?oid=${oid}`, id: oid, cpUrl: `https://${host}/v2/organizations/${oid}` };
}

// doctor: run the doctor script to the end and resolve to its output lines (no shell).
// extraEnv carries a secret (CP_PASSWORD) to the script without putting it on a command line.
function doctor(args, timeout = 180000, extraEnv = null) {
  return new Promise((resolve) => {
    const opts = { timeout, maxBuffer: 4 * 1024 * 1024 };
    if (extraEnv) {
      // Only the secrets given here reach the script: a session token or password the server
      // was started with would otherwise sign the lookup in as someone else.
      opts.env = { ...process.env };
      for (const s of SECRETS) delete opts.env[s];
      delete opts.env.CP_JWT;
      Object.assign(opts.env, extraEnv);
    }
    execFile('bash', [SCRIPT, ...args, '--no-log'], opts, (err, stdout, stderr) => {
      const lines = `${stdout}\n${stderr}`.split('\n').map((l) => l.trim()).filter(Boolean);
      resolve({ ok: !err, lines });
    });
  });
}
// doctorError: the script's own words for a failed step: its FAIL and HINT lines.
function doctorError(lines, what) {
  const said = lines.filter((l) => /^(FAIL|HINT|error:)/.test(l)).map((l) => l.replace(/^(FAIL|error:)\s*/, '').replace(/^HINT\s*/, 'Hint: '));
  return new Error(said.length ? said.join(' ') : `${what} failed: ${lines.slice(-1)[0] || 'no output'}`);
}

// findGateways: the AI gateway instances of a tenant (what the config fetch needs), found by the script with this machine's AWS
// credentials: in the given region, else in the script's default regions (us-east-1 and
// us-east-2). Not in every region: that hangs for minutes when one cannot be reached.
async function findGateways(body) {
  const from = fromParts(body.from, body.tenantId);
  const region = String(body.region || '').trim();
  if (region && !OPTIONS.region[1].test(region)) throw new Error(`invalid region: ${region}`);
  // Time for both stages in every region asked: the credential check (up to 15 s a region,
  // one after the other) and the search (regions in parallel, up to about a minute), so a
  // region that does not answer is reported as unsearched and the others are still returned.
  const nRegions = region ? 1 : defaultFetchRegions().length;
  const { ok, lines } = await doctor(['--from', from.arg, '--check', '--list-gateways', ...(region ? ['--region', region] : [])], 90000 + 20000 * nRegions);
  if (!ok) throw doctorError(lines, 'the gateway lookup');
  // GATEWAY <region> <instance> <ASG> [<public DNS> <private IP> <type> <launch time>], "-" where there is none.
  const gateways = lines.flatMap((l) => {
    const m = l.match(/^GATEWAY (\S+) (i-[0-9a-f]+) (\S+)(?: (\S+) (\S+) (\S+) (\S+))?$/);
    if (!m) return [];
    const val = (v) => (v && v !== '-' ? v : '');
    const dns = /^[\w.-]+$/.test(val(m[4])) ? m[4] : '';
    return [{ region: m[1], instance: m[2], asg: m[3], url: dns ? `https://${dns}:8081` : '', privateIp: val(m[5]), type: val(m[6]), launched: val(m[7]) }];
  });
  // Regions the lookup could not search (no permission there, throttling): the list may be incomplete.
  const unsearched = lines.flatMap((l) => {
    const m = l.match(/^UNSEARCHED (\S+) ?(.*)$/);
    return m ? [{ region: m[1], error: m[2] }] : [];
  });
  // REGIONS <the regions searched>: the script's own list (AIGW_FETCH_REGIONS may change it).
  const searched = (lines.find((l) => l.startsWith('REGIONS ')) || '').split(/\s+/).slice(1).filter((r) => OPTIONS.region[1].test(r));
  return { id: from.id, cpUrl: from.cpUrl, gateways, unsearched, searched };
}

// defaultFetchRegions: where the script looks when no region is given (its own default).
function defaultFetchRegions() {
  return (process.env.AIGW_FETCH_REGIONS || 'us-east-1 us-east-2').split(/\s+/).filter(Boolean);
}

// findModels: the first way to find a tenant's gateways: its models, from the Capella
// control plane (AI Services, Models), with the gateway endpoint each region serves them
// from. It needs a Capella sign-in: the login and password typed in the form, else CP_USER
// and CP_PASSWORD from .env. The password goes to the script in its environment only.
async function findModels(body) {
  const env = readEnv();
  const typedCp = String(body.cpUrl || '').trim().replace(/\/+$/, '');
  // "skipped" errors: Capella was not asked at all, as opposed to a lookup that failed.
  if (typedCp && !OPTIONS.cpUrl[1].test(typedCp)) throw Object.assign(new Error('the Control plane URL is not a usable https URL'), { skipped: true });
  const from = fromParts(body.from, body.tenantId);
  const cpUrl = typedCp || from.cpUrl;
  if (!cpUrl) throw Object.assign(new Error('an organization id alone does not name the Capella environment: paste a Capella URL, or fill in Control plane URL'), { skipped: true });
  const user = String(body.cpUser || '').trim() || envValue(env, '', 'CP_USER');
  const password = (typeof body.cpPassword === 'string' && body.cpPassword) || envValue(env, '', 'CP_PASSWORD');
  if (!user || !password) {
    throw Object.assign(new Error(`the Capella lookup needs the Capella login and password: ${!user ? 'type the login (email)' : 'type the password'}, or set CP_USER and CP_PASSWORD in .env`), { skipped: true });
  }
  if (!OPTIONS.cpUser[1].test(user)) throw Object.assign(new Error('the Capella login must be an email address'), { skipped: true });
  // The control plane's certificate is verified before the password is sent, unless the
  // form says this sandbox has an untrusted (private) certificate.
  const args = ['--list-models', '--check', '--cp-url', cpUrl, '--org-id', from.id, '--cp-user', user, ...(body.insecureTls === true ? ['--cp-insecure'] : [])];
  const { ok, lines } = await doctor(args, 90000, { CP_PASSWORD: password });
  if (!ok) throw doctorError(lines, 'the Capella lookup');
  // MODEL <region> <status> <endpoint> <id> <name>, "-" where there is none.
  const models = lines.flatMap((l) => {
    const m = l.match(/^MODEL (\S+) (\S+) (\S+) (\S+) (.+)$/);
    const val = (v) => (v !== '-' ? v : '');
    if (!m) return [];
    // Capella may give the endpoint without a scheme: https, as the inference path reads it.
    const ep = val(m[3]) && !/^https?:\/\//.test(m[3]) ? `https://${m[3]}` : val(m[3]);
    return [{ region: val(m[1]), status: val(m[2]), endpoint: /^https?:\/\/[\w.:/-]+$/.test(ep) ? ep : '', id: val(m[4]), name: m[5] }];
  });
  // One gateway per region and endpoint, with the models it serves.
  const byKey = new Map();
  for (const m of models) {
    if (!m.region) continue;
    const key = `${m.region} ${m.endpoint}`;
    if (!byKey.has(key)) byKey.set(key, { region: m.region, url: m.endpoint, models: [] });
    byKey.get(key).models.push({ name: m.name, status: m.status });
  }
  return { id: from.id, cpUrl, user, models, defaultRegions: defaultFetchRegions(), gateways: [...byKey.values()].sort((a, b) => a.region.localeCompare(b.region)) };
}

// findAll: what "Find gateways" does. The Capella control plane is asked first: it knows the
// organization's models, the regions they are served in and the gateway endpoint of each.
// AWS is then asked only for what the config fetch needs, the gateway instance, and only
// in those regions (a Region the user typed wins). Without a Capella sign-in, or when that
// lookup fails, AWS is searched as before and the answer says why Capella was not used. A
// Capella answer is returned also when AWS cannot be asked: the models are still worth seeing.
const FIND_MAX_REGIONS = 4;
async function findAll(body) {
  const typed = String(body.region || '').trim();
  if (typed && !OPTIONS.region[1].test(typed)) throw new Error(`invalid region: ${typed}`);
  const from = fromParts(body.from, body.tenantId); // a URL or id that names no organization is refused before any lookup
  let capella = null;
  const out = { id: from.id, cpUrl: from.cpUrl, user: '', models: [], endpoints: [], gateways: [], unsearched: [], searched: [], capellaError: '', capellaSkipped: false, awsError: '', awsClosed: false };
  try {
    capella = await findModels(body);
    Object.assign(out, { cpUrl: capella.cpUrl, user: capella.user, models: capella.models, endpoints: capella.gateways });
  } catch (err) {
    out.capellaError = err.message;
    out.capellaSkipped = err.skipped === true;
  }
  // Stage and Production give no AWS access: there Capella's answer is all there is, and
  // the config is uploaded. AWS is not asked at all.
  // Every hint of the environment counts: the tab (body.environment), the URL pasted, the
  // control plane URL typed, and the one Capella answered for.
  const typedCp = String(body.cpUrl || '').trim();
  const closed = [typedCp, out.cpUrl].flatMap((cpUrl) => requestEnvironments({ ...body, cpUrl })).find((e) => !e.nodeAccess);
  if (closed) {
    out.awsError = `${closed.label} gives no AWS access, so the gateway instance was not looked up and the config cannot be fetched from there (ENV_${closed.id.toUpperCase()}_NODE_ACCESS=yes in .env changes that).`;
    if (!capella) throw new Error(`${out.awsError} The Capella lookup gave nothing: ${out.capellaError}`);
    out.awsClosed = true;
    return out;
  }
  const named = capella ? [...new Set(capella.gateways.map((g) => g.region))].filter((r) => OPTIONS.region[1].test(r)) : [];
  // Where AWS is asked: the typed region, else Capella's, else the script's default regions ('').
  const regions = typed ? [typed] : named.length ? named.slice(0, FIND_MAX_REGIONS) : [''];
  const answers = await Promise.all(regions.map((region) => findGateways({ from: body.from, tenantId: body.tenantId, region })
    .catch((err) => ({ error: err.message, region }))));
  const errors = [];
  for (const a of answers) {
    if (a.error) {
      errors.push(regions.length > 1 ? `${a.region}: ${a.error}` : a.error);
      continue;
    }
    out.gateways.push(...(a.gateways || []));
    out.unsearched.push(...(a.unsearched || []));
    out.searched.push(...(a.searched || []).filter((r) => !out.searched.includes(r)));
  }
  if (named.length > FIND_MAX_REGIONS && !typed) errors.push(`only ${regions.join(', ')} were searched: type a Region for the others`);
  out.awsError = errors.join(' ');
  // AWS answered and has no gateway for this organization: said in words, never an empty error.
  if (!out.gateways.length && !out.awsError) {
    out.awsError = `no AI gateway of this organization was found in ${out.searched.join(' and ') || regions.filter(Boolean).join(' and ') || defaultFetchRegions().join(' and ')}: type the Region of the gateway and search again.`;
  }
  // Nothing from either side: the lookup failed, and both reasons are worth reading.
  if (!capella && !out.gateways.length) {
    throw new Error(out.capellaSkipped ? out.awsError : `${out.awsError} The Capella lookup did not help either: ${out.capellaError}`);
  }
  // The endpoint Capella gives for a gateway's region, when the region has one endpoint.
  for (const g of out.gateways) {
    const there = out.endpoints.filter((e) => e.region === g.region && e.url);
    g.endpoint = there.length === 1 ? there[0].url : '';
  }
  return out;
}

// addFetchedSandbox: add a sandbox whose config the script fetches from AWS: from the
// secret named in the gateway's user data, else from the gateway's live config file.
async function addFetchedSandbox(body) {
  const from = fromParts(body.from, body.tenantId);
  const region = String(body.gatewayRegion || '').trim();
  const instance = String(body.gatewayInstance || '').trim();
  if (!OPTIONS.region[1].test(region) || !/^i-[0-9a-f]{8,17}$/.test(instance)) throw new Error('find the gateways first and pick one');
  // What the lookup found is saved with the gateway: the instance picked, and the endpoint
  // Capella gave for its region (one that is not a plain URL is left out, not refused).
  const endpoint = String(body.aigwUrl || '').trim();
  const filled = { ...body, region, cpUrl: String(body.cpUrl || '').trim() || from.cpUrl, aigwInstance: instance, aigwUrl: OPTIONS.aigwUrl[1].test(endpoint) ? endpoint : '' };
  needNodeAccess(filled, 'fetching the config from AWS (upload the config instead)');
  const { name, env } = newSandbox(filled); // name and values are checked before anything is fetched
  const dir = expandHome(env.AIGW_CONFIG_DIR || DEFAULT_CONFIG_DIR);
  if (fs.existsSync(path.join(dir, `${name}.config.json`))) throw Object.assign(new Error(`${name}.config.json already exists in ${dir}`), { status: 409 });
  // No await between the checks above and this reservation, so two requests cannot both pass.
  const key = name.toLowerCase();
  adding.add(key);
  try {
    const { ok, lines } = await doctor(['--from', from.arg, '--region', region, '--aigw-instance', instance,
      '--check', '--fetch-only', '--name', name, '--config-dir', dir]);
    if (!ok) throw doctorError(lines, 'fetching the config');
    const tenant = (lines.join('\n').match(/--tenant-id ([0-9a-fA-F-]{8,64})/) || [])[1] || '';
    // A bare id carries no control plane: keep the one the script read from the gateway's user data.
    const found = (lines.join('\n').match(/control plane: (https:\/\/[\w.-]+(?::\d+)?)(?=[\s,]|$)/) || [])[1] || '';
    const cpUrl = filled.cpUrl || (OPTIONS.cpUrl[1].test(found) ? found : '');
    const added = addSandbox({ ...filled, cpUrl, tenantId: String(body.tenantId || '').trim() || tenant }, true);
    return { ...added, source: (lines.find((l) => /^PASS config:/.test(l)) || '').replace(/^PASS config:\s*/, '') };
  } finally {
    adding.delete(key);
  }
}

// refreshConfig: fetch a listed gateway's config again (the Config tab's Refresh), and save
// what the fetch learns: the gateway instance, and the gateway endpoint Capella gives for
// its region. The script searches for the instance afresh, so a node the Auto Scaling group
// replaced is found again; it keeps the earlier config as <file>.prev. Capella is asked
// only when there is a login and password (typed, else from .env): without one the config
// and instance are still refreshed and the answer says why the URL was left alone.
async function refreshConfig(body) {
  const name = String(body.sandbox || '');
  const env = readEnv();
  const sb = SANDBOX_NAME.test(name) ? sandboxList(env).find((s) => s.name === name) : null;
  if (!sb) throw Object.assign(new Error(`no gateway named ${name || '(none)'}: only a listed gateway can be refreshed`), { status: 404 });
  const v = sb.values;
  needNodeAccess({ sandbox: name, cpUrl: v.cpUrl }, 'fetching the config from AWS (download it from Fleet Manager and replace the file instead)');
  const tenant = v.tenantId || v.orgId || ((v.cpUrl || '').match(/\/organizations\/([0-9a-fA-F-]+)/) || [])[1] || '';
  if (!OPTIONS.tenantId[1].test(tenant)) throw new Error('the gateway is found by its tenant id: fill in Tenant (org) id and Save to .env, then refresh');
  if (v.region && !OPTIONS.region[1].test(v.region)) throw new Error(`invalid region in .env: ${v.region}`);
  // Where the config goes: the gateway's own file, which the script names <name>.config.json.
  const own = v.config ? path.resolve(expandHome(v.config)) : '';
  if (own && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.config\.json$/.test(path.basename(own))) {
    throw new Error(`only a config file named <name>.config.json can be refreshed, not ${own}`);
  }
  const dir = own ? path.dirname(own) : path.resolve(expandHome(env.AIGW_CONFIG_DIR || DEFAULT_CONFIG_DIR));
  const stem = own ? path.basename(own).slice(0, -'.config.json'.length) : name;
  const file = path.join(dir, `${stem}.config.json`);
  const key = name.toLowerCase();
  if (adding.has(key)) throw Object.assign(new Error(`${name} is being added or refreshed right now`), { status: 409 });
  adding.add(key);
  try {
    const fetchArgs = (instance) => ['--from', tenant, ...(v.region ? ['--region', v.region] : []), ...(instance ? ['--aigw-instance', instance] : []),
      '--check', '--fetch-only', '--name', stem, '--config-dir', dir];
    let run = await doctor(fetchArgs(''));
    // Several gateways carry the tenant's tag: the one saved for this gateway is the one meant.
    const several = run.lines.some((l) => /gateways are tagged/.test(l));
    if (!run.ok && several && OPTIONS.aigwInstance[1].test(v.aigwInstance || '') && v.region) run = await doctor(fetchArgs(v.aigwInstance));
    else if (!run.ok && several) throw new Error('several AI gateways carry this tenant id: fill in Gateway instance id and Region, Save to .env, then refresh');
    if (!run.ok) throw doctorError(run.lines, 'fetching the config');
    const gw = run.lines.map((l) => l.match(/^PASS gateway: (i-[0-9a-f]{8,17})(?: \(\S+\))? in ([a-z0-9-]+)/)).find(Boolean) || [];
    const instance = gw[1] || '';
    const region = v.region || (OPTIONS.region[1].test(gw[2] || '') ? gw[2] : '');
    const saidConfig = run.lines.find((l) => /^PASS config:/.test(l)) || '';

    const notes = [];
    let url = '';
    const user = String(body.cpUser || '').trim() || v.cpUser || '';
    const password = (typeof body.cpPassword === 'string' && body.cpPassword) || envValue(env, name, 'CP_PASSWORD');
    if (!v.cpUrl || !user || !password) {
      notes.push(`The gateway URL was not looked up: Capella needs ${!v.cpUrl ? 'the Control plane URL' : !user ? 'the Capella login' : 'the Capella password (type it in the form, or save it to .env)'}.`);
    } else {
      try {
        const orgId = v.orgId || (v.cpUrl.match(/\/organizations\/([0-9a-fA-F-]+)/) || [])[1] || tenant;
        // As for a Capella key: a sandbox control plane has a private certificate.
        const cp = await cpTarget({ cpUrl: v.cpUrl, orgId, cpUser: user, cpPassword: password, verifyTls: false });
        // Serverless (Bedrock) models are in a listing of their own.
        const rows = (await Promise.all(['languagemodels', 'languagemodels?servingMode=serverless'].map((q) => cpPages(cp, q, 'listing the models')))).flat();
        const found = [...new Set(rows.filter((m) => m?.modelConfig?.cloudConfig?.region?.name === region && m.network?.endpoint)
          .map((m) => String(m.network.endpoint).replace(/\/+$/, '')).map((e) => (/^https?:\/\//.test(e) ? e : `https://${e}`)))]
          .filter((e) => OPTIONS.aigwUrl[1].test(e));
        if (found.length === 1) [url] = found;
        else if (found.length) notes.push(`Capella names ${found.length} gateway endpoints in ${region} (${found.join(', ')}): the Gateway URL was left as it is.`);
        else notes.push(`Capella gives no gateway endpoint in ${region || 'this region'} yet: the Gateway URL was left as it is.`);
      } catch (err) {
        notes.push(`The gateway URL was not looked up: ${err.message}`);
      }
    }

    const prefix = envPrefix(name);
    const updates = new Map();
    if (instance && instance !== v.aigwInstance) updates.set(`${prefix}_AIGW_INSTANCE`, instance);
    const oldUrl = (v.aigwUrl || '').replace(/\/+$/, '');
    if (url && url !== oldUrl) {
      updates.set(`${prefix}_AIGW_URL`, url);
      if (oldUrl) notes.push(`The gateway URL was ${oldUrl} before.`);
    }
    if (region && !v.region) updates.set(`${prefix}_REGION`, region);
    // A gateway that had no config: name the new file, unless it is found in the config folder anyway.
    if (!own && !sandboxList(readEnv()).find((s) => s.name === name)?.values.config) updates.set(`${prefix}_CONFIG`, file);
    if (updates.size) writeEnvUpdates(updates, `${prefix}_`, `${name}: refreshed from the UI`);
    return {
      name, file, instance, region, url, notes, saved: [...updates.keys()],
      upToDate: /already up to date/.test(saidConfig), source: saidConfig.replace(/^PASS config:\s*/, ''),
    };
  } finally {
    adding.delete(key);
  }
}

function addSandbox(body, fetched = false) {
  const { name, env, prefix, lines } = fetched ? { ...newSandboxLines(body) } : newSandbox(body);

  let configFile;
  let listed = false; // whether the name must be added to SANDBOXES
  if (fetched) {
    // The script saved <name>.config.json in the config folder, where sandboxes are found.
    if (!env.AIGW_CONFIG_DIR) lines.unshift(`AIGW_CONFIG_DIR=${DEFAULT_CONFIG_DIR}`);
    configFile = path.join(expandHome(env.AIGW_CONFIG_DIR || DEFAULT_CONFIG_DIR), `${name}.config.json`);
  } else if (typeof body.configJson === 'string' && body.configJson.trim()) {
    let parsed;
    try {
      parsed = JSON.parse(body.configJson);
    } catch {
      throw new Error('the uploaded config is not valid JSON');
    }
    if (!parsed || (!parsed.modelConfig && !parsed.modelServiceStoreConfig)) {
      throw new Error('the uploaded file does not look like a gateway config (no modelConfig)');
    }
    if (!env.AIGW_CONFIG_DIR) lines.unshift(`AIGW_CONFIG_DIR=${DEFAULT_CONFIG_DIR}`);
    const dir = expandHome(env.AIGW_CONFIG_DIR || DEFAULT_CONFIG_DIR);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    configFile = path.join(dir, `${name}.config.json`);
    if (fs.existsSync(configFile)) throw Object.assign(new Error(`${configFile} already exists`), { status: 409 });
    fs.writeFileSync(configFile, body.configJson, { mode: 0o600, flag: 'wx' });
  } else if (body.configPath) {
    configFile = existingFile(body.configPath, 'config');
    if (!configFile.endsWith('.json')) throw new Error('config must be a .json file');
    lines.unshift(`${prefix}_CONFIG=${configFile}`);
    listed = true;
  } else {
    // No config yet: list it by name; its config can be set later.
    configFile = null;
    listed = true;
  }

  let text = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
  if (listed) {
    if (/^SANDBOXES=.*$/m.test(text)) {
      text = text.replace(/^SANDBOXES=(.*)$/m, (_, v) => `SANDBOXES=${[v.trim(), name].filter(Boolean).join(',')}`);
    } else {
      lines.unshift(`SANDBOXES=${name}`);
    }
  }
  const block = [`# ${name}: added from the UI on ${new Date().toISOString().slice(0, 10)}`, ...lines].join('\n');
  text = `${text.replace(/\n*$/, '')}${text ? '\n\n' : ''}${block}\n`;
  fs.writeFileSync(ENV_FILE, text, { mode: 0o600 });
  return { name, config: configFile };
}

// ---------- saving form settings to .env ----------

// What each saved field may hold (the run options' patterns, plus the choice fields).
const SAVE_RULES = {
  ...Object.fromEntries(Object.entries(OPTIONS).map(([field, [, pattern]]) => [field, pattern])),
  config: /^[^\s"'#]+$/,
  apiKeyFile: /^[^\s"'#]+$/,
  keySource: /^(create|capella|file|paste)$/,
  scope: /^(all|inference|infra)$/,
  mode: /^(check|dry-run)$/,
};
const FIELD_KEYS = Object.fromEntries(Object.entries(ENV_FIELDS).map(([key, field]) => [field, key]));

// saveSettings: write a sandbox's changed form fields to .env as <NAME>_<KEY> lines. A line
// already there is replaced in place; new ones join the sandbox's other lines (or a new
// block); an empty value removes the line so the default applies. The old file is kept
// as .env.bak.
function saveSettings(body) {
  const sandbox = String(body.sandbox || '');
  if (!SANDBOX_NAME.test(sandbox)) throw new Error('pick a sandbox to save its settings');
  const prefix = envPrefix(sandbox);
  const updates = new Map(); // .env key -> value ('' removes)
  for (const [field, raw] of Object.entries(body.values || {})) {
    const key = FIELD_KEYS[field];
    if (!key) continue;
    const value = String(raw ?? '').trim();
    if (value && !SAVE_RULES[field]?.test(value)) throw new Error(`invalid ${field}: ${value}`);
    if (field === 'config' && value) existingFile(value, 'config');
    updates.set(`${prefix}_${key}`, value);
  }
  // Secrets only when typed; .env is git-ignored and mode 600.
  for (const [field, key] of [['cpPassword', 'CP_PASSWORD'], ['apiKey', 'AIGW_API_KEY']]) {
    const value = typeof body[field] === 'string' ? body[field] : '';
    if (!value) continue;
    if (/[\r\n]/.test(value)) throw new Error(`${field} cannot contain line breaks`);
    updates.set(`${prefix}_${key}`, value);
  }
  if (!updates.size) return { saved: [] };
  writeEnvUpdates(updates, `${prefix}_`, `${sandbox}: saved from the UI`);
  return { saved: [...updates.keys()].map((k) => (k.endsWith('PASSWORD') || k.endsWith('API_KEY') ? `${k} (secret)` : k)) };
}

// writeEnvUpdates: put KEY=value lines into .env. A line already there is replaced in
// place; new ones join the last line whose key starts with GROUP (or a new block under
// HEADER); an empty value removes the line. The old file is kept as .env.bak.
function writeEnvUpdates(updates, group, header) {
  // Plain when safe, else quoted with the quote kind the value doesn't contain (the .env
  // reader takes quoted values literally), so a password is saved exactly as typed.
  const quote = (v) => {
    if (/^[^\s"'#\\]*$/.test(v)) return v;
    if (!v.includes("'")) return `'${v}'`;
    if (!v.includes('"')) return `"${v}"`;
    throw new Error('a value with both \' and " cannot be saved; edit .env by hand');
  };
  const lines = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8').replace(/\n+$/, '').split('\n') : [];
  if (fs.existsSync(ENV_FILE)) fs.copyFileSync(ENV_FILE, `${ENV_FILE}.bak`);
  const keyOf = (line) => (line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/) || [])[1];
  const pending = new Map(updates);
  const out = [];
  for (const line of lines) {
    const key = keyOf(line);
    if (key && pending.has(key)) {
      const value = pending.get(key);
      pending.delete(key);
      if (value !== '') out.push(`${key}=${quote(value)}`);
      continue; // an empty value drops the line
    }
    out.push(line);
  }
  const added = [...pending].filter(([, v]) => v !== '').map(([k, v]) => `${k}=${quote(v)}`);
  if (added.length) {
    let at = -1;
    out.forEach((line, i) => { if ((keyOf(line) || '').startsWith(group)) at = i; });
    if (at >= 0) out.splice(at + 1, 0, ...added);
    else out.push('', `# ${header} on ${new Date().toISOString().slice(0, 10)}`, ...added);
  }
  fs.writeFileSync(ENV_FILE, `${out.join('\n')}\n`, { mode: 0o600 });
  fs.chmodSync(ENV_FILE, 0o600);
}

// saveEnvironment: write an environment's Capella console and Fleet Manager URLs to .env
// (ENV_<ID>_UI_URL, ENV_<ID>_FM_URL). An empty value removes the line.
function saveEnvironment(body) {
  const e = ENVIRONMENTS.find((x) => x.id === body.id);
  if (!e) throw new Error('unknown environment');
  const key = `ENV_${e.id.toUpperCase()}`;
  const updates = new Map();
  for (const [field, name, label] of [['uiUrl', 'UI_URL', 'Capella URL'], ['fmUrl', 'FM_URL', 'Fleet Manager URL']]) {
    if (!(field in body)) continue;
    const value = String(body[field] ?? '').trim();
    if (value && !envUrl(value)) throw new Error(`${label}: enter an https:// URL (no spaces or quotes, no login in it)`);
    updates.set(`${key}_${name}`, value);
  }
  if (updates.size) writeEnvUpdates(updates, `${key}_`, `${e.label} environment: saved from the UI`);
  return { saved: [...updates.keys()], environments: environmentList(readEnv()) };
}

// ---------- sandbox links (Capella UI, Fleet Manager) ----------

// webBase: "<env>.<domain>" from a control plane URL (https://api.<env>.<domain>/... or the
// internal https://<env>.internal-api.<domain>), or '' when it is neither.
function webBase(url) {
  let m = String(url || '').match(/^https:\/\/api\.([^/:]+)/);
  if (m) return m[1];
  m = String(url || '').match(/^https:\/\/([^./]+)\.internal-api\.([^/:]+)/);
  return m ? `${m[1]}.${m[2]}` : '';
}

// The sandbox's <env>.<domain>, found once per sandbox and config.
const linkCache = new Map();

// knownDomain: the domain sandboxes live under: SANDBOX_DOMAIN in .env, else the domain of
// any sandbox's control plane URL or of a gateway lookup this session (sandboxes of one
// environment share it).
function knownDomain(env) {
  if (/^[\w.-]+$/.test(env.SANDBOX_DOMAIN || '')) return env.SANDBOX_DOMAIN;
  // ENV_SANDBOX_UI_URL names one sandbox (https://ui.<name>.<domain>/): its domain serves the others.
  // Only sandboxes count: a Dev, Stage or Production host says nothing about sandboxes.
  const one = webBase(environmentList(env)[0].cpUrl);
  const bases = [one, ...[...linkCache.values()].filter((c) => c.sandbox).map((c) => c.base)];
  for (const s of sandboxList(env)) if (s.env === 'sandbox') bases.push(webBase(s.values.cpUrl));
  const base = bases.find(Boolean);
  return base ? base.split('.').slice(1).join('.') : '';
}

// rememberDomain: keep a learned domain in .env (SANDBOX_DOMAIN) so a sandbox known only by
// name gets links after a restart too. Nothing is written when .env already sets it.
function rememberDomain(base) {
  const domain = base.split('.').slice(1).join('.');
  if (!domain || readEnv().SANDBOX_DOMAIN) return;
  const text = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8').replace(/\n*$/, '\n') : '';
  fs.writeFileSync(ENV_FILE, `${text}\n# Learned from a sandbox's gateway; links for sandboxes known only by name use it.\nSANDBOX_DOMAIN=${domain}\n`, { mode: 0o600 });
}

// sandboxLinks: the Capella UI and Fleet Manager URLs. In order: UI_URL / FM_URL in .env; a
// control plane URL (form or .env); an earlier lookup; the gateway instance's user data (its
// "api" field), when the config or tenant id can find the gateway; or the sandbox name
// under the known domain (fm.<name>.<domain>).
async function sandboxLinks(body, learning = false) {
  const env = readEnv();
  const name = String(body.sandbox || '');
  // A listed gateway's values already hold its environment's URLs; a custom run has the tab's.
  const entry = sandboxList(env).find((s) => s.name === name);
  const values = entry?.values || {};
  const tab = entry ? null : environmentList(env).find((e) => e.id !== 'sandbox' && e.id === body.environment);
  const ui = values.uiUrl || tab?.uiUrl || '';
  const fm = values.fmUrl || tab?.fmUrl || '';
  let base = webBase(String(body.cpUrl || '') || values.cpUrl || tab?.cpUrl || '');
  let source = base ? 'control plane URL' : '';
  // An environment's own links need no lookup on the gateway.
  if (!base && (ui || fm) && (tab || (entry && entry.env !== 'sandbox'))) return { ui, fm, cpUrl: '', source: 'environment' };
  const key = `${name}|${body.config || values.config || ''}|${body.region || values.region || ''}`;
  if (!base && linkCache.has(key)) ({ base, source } = linkCache.get(key));
  const canLookUp = Boolean(body.config || values.config || body.tenantId || values.tenantId || body.aigwInstance || values.aigwInstance);
  if (!base && canLookUp) {
    const ctx = sandboxContext(body);
    const id = await nodeInstance(ctx, NODE_ROLES.aigw, body);
    const data = await aws(['ec2', 'describe-instance-attribute', '--region', ctx.region, '--instance-id', id,
      '--attribute', 'userData', '--query', 'UserData.Value', '--output', 'text']);
    let api = '';
    try {
      api = JSON.parse(Buffer.from(data, 'base64').toString('utf8')).api || '';
    } catch { /* not JSON */ }
    base = webBase(api);
    if (!base) throw new Error(`the gateway instance ${id} does not report a control plane URL`);
    source = `gateway ${id}`;
    const sandbox = entry ? entry.env === 'sandbox' : !body.environment || body.environment === 'sandbox';
    linkCache.set(key, { base, source, sandbox });
    if (sandbox) rememberDomain(base);
  }
  if (!base && SANDBOX_NAME.test(name)) {
    // No domain known yet: learn it from another sandbox whose gateway can be found.
    if (!knownDomain(env) && !learning) {
      for (const other of sandboxList(env)) {
        if (other.name === name || !(other.values.config || other.values.tenantId || other.values.aigwInstance)) continue;
        try {
          await sandboxLinks({ sandbox: other.name }, true);
          break;
        } catch { /* try the next one */ }
      }
    }
    const domain = knownDomain(readEnv());
    if (domain) {
      base = `${name.toLowerCase()}.${domain}`;
      source = 'sandbox name';
    }
  }
  if (!base) {
    throw new Error('set its tenant id or config, or SANDBOX_DOMAIN in .env (learned automatically from any sandbox whose links were found)');
  }
  return { ui: ui || `https://ui.${base}/`, fm: fm || `https://fm.${base}/`, cpUrl: `https://api.${base}`, source };
}

// ---------- deleting a sandbox ----------

// deleteSandbox: remove a sandbox's settings from .env (its <NAME>_* lines, the comment
// header the UI wrote for it, and its SANDBOXES entry; the old file is kept as .env.bak).
// A config file in AIGW_CONFIG_DIR is moved to .deleted/ there, or the sandbox would be
// found again; a config elsewhere is left alone. Run history is kept.
function deleteSandbox(body) {
  const name = String(body.sandbox || '');
  const env = readEnv();
  const sb = sandboxList(env).find((s) => s.name === name);
  if (!SANDBOX_NAME.test(name) || !sb) throw Object.assign(new Error(`no sandbox ${name}`), { status: 404 });
  if (runs.get(name)?.done === false) throw Object.assign(new Error(`${name} is running; wait or cancel first`), { status: 409 });

  const prefix = `${envPrefix(name)}_`;
  let removed = 0;
  if (fs.existsSync(ENV_FILE)) {
    const lines = fs.readFileSync(ENV_FILE, 'utf8').split('\n');
    const kept = [];
    for (const line of lines) {
      const key = (line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/) || [])[1];
      if (key && key.startsWith(prefix)) {
        removed += 1;
        continue;
      }
      if (line.trim() === `# ${name}` || line.startsWith(`# ${name}: `)) continue; // its block header
      const list = line.match(/^(\s*(?:export\s+)?SANDBOXES\s*=\s*)(.*)$/);
      if (list) {
        const names = list[2].replace(/^["']|["']$/g, '').split(',').map((x) => x.trim()).filter((x) => x && x !== name);
        if (names.length) kept.push(`SANDBOXES=${names.join(',')}`);
        continue;
      }
      kept.push(line);
    }
    fs.copyFileSync(ENV_FILE, `${ENV_FILE}.bak`);
    const text = kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n');
    fs.writeFileSync(ENV_FILE, text, { mode: 0o600 });
    fs.chmodSync(ENV_FILE, 0o600);
  }

  let moved = null;
  const dir = env.AIGW_CONFIG_DIR && path.resolve(expandHome(env.AIGW_CONFIG_DIR));
  const config = sb.values.config && path.resolve(expandHome(sb.values.config));
  if (dir && config && path.dirname(config) === dir && fs.existsSync(config)) {
    const trash = path.join(dir, '.deleted');
    fs.mkdirSync(trash, { recursive: true, mode: 0o700 });
    moved = path.join(trash, `${path.basename(config)}.${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.renameSync(config, moved);
  }
  return { sandbox: name, removedKeys: removed, configMovedTo: moved };
}

// ---------- config overview ----------

// endpointLabel: scheme and host of a model URL only, so no path, query or user info leaks.
function endpointLabel(u) {
  if (!u) return '';
  try {
    const url = new URL(u.includes('://') ? u : `https://${u}`);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '';
  }
}

const flag = (v) => v === true || v?.isEnabled === true;

// spendCap: a spend cap as text, e.g. "5000 credits, stop" (the gateway's default behavior is warn).
const spendCap = (cap) => (cap && typeof cap === 'object'
  ? `${cap.limit ?? '?'} ${cap.unit || '?'}, ${cap.behavior || 'warn'}` : '');

// configSummary: what the page shows about a gateway config. Fields are picked one by
// one; certificates, model keys and other values are never sent. Secrets Manager entries
// appear by name only.
function configSummary(file) {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  const store = c.modelServiceStoreConfig || {};
  const defaults = store.defaults || {};
  const models = c.modelConfig?.models || [];
  const nameById = Object.fromEntries(models.map((m) => [m.id, m.modelName]));
  return {
    file,
    modifiedAt: fs.statSync(file).mtimeMs,
    serviceName: c.serviceName || '',
    rateLimit: c.rateLimit ?? null,
    // The label names clients may send as X-cb-metric-label-<name>; empty when the config
    // leaves the gateway's default list in place.
    metricsCustomLabels: typeof c.metricsCustomLabels === 'string' ? c.metricsCustomLabels : '',
    // Keystone 2: gateway-wide switches and the region spend cap.
    keystone2: {
      rateLimitsOn: c.features?.deploymentRateLimit !== false,
      spendCapsOn: c.features?.spendCap !== false,
      regionSpendCap: spendCap(c.regionSpendCap),
      cycleStart: c.regionSpendCap?.cycleStart || '',
      spendStore: c.usageReport?.spendStore || '',
      spendKeyspace: defaults.spendKeyspace || '',
    },
    store: {
      host: (store.couchbaseConnectString || '').replace(/^[a-z]+:\/\//, '').split(/[,/?]/)[0],
      cacheKeyspace: defaults.cacheKeyspace || '',
      batchKeyspace: defaults.batchKeyspace || '',
      dbCredKey: defaults.dbCredKey || '',
      adminKey: c.adminConfig?.adminKey || '',
    },
    models: models.map((m) => {
      const cc = m.cacheConfig || {};
      const sem = cc.semanticCache || {};
      const st = cc.cacheStore || {};
      return {
        id: m.id || '',
        modelName: m.modelName || '',
        name: m.name || '',
        kind: m.kind || '',
        serverKind: m.serverKind || '',
        status: m.status || '',
        endpoint: endpointLabel(m.url),
        region: m.bedrockConfig?.region || '',
        embeddingDimensions: m.embeddingDimensions ?? null,
        qps: m.qps ?? null,
        queueLength: m.queueLength ?? null,
        requestTimeout: m.requestTimeout ?? null,
        cache: {
          enabled: cc.isEnabled === true,
          defaultType: cc.defaultCacheType || '',
          expiry: cc.expiryDuration ?? null,
          standard: flag(cc.standardCache),
          semantic: flag(sem),
          conversational: flag(cc.conversationalCache),
          embeddingModel: sem.embeddingModel ? nameById[sem.embeddingModel] || sem.embeddingModel : '',
          threshold: sem.scoreThreshold ?? null,
          dimensions: sem.vectorDimensions ?? null,
          similarity: sem.vectorSimilarity || '',
          searchType: sem.vectorSearchType || '',
          store: [st.couchbaseBucket, st.couchbaseScope, st.couchbaseCollection].filter(Boolean).join('.'),
          index: st.couchbaseIndex || '',
        },
        guardrail: flag(m.guardrailConfig),
        jailbreak: flag(m.jailbreakConfig),
        hallucination: flag(m.hallucinate),
        batch: flag(m.batchConfig),
        // Keystone 2 controls of the deployment.
        requestsPerMinute: m.rateLimit?.requestsPerMinute ?? null,
        spendCap: spendCap(m.spendCap),
        rateCard: Array.isArray(m.rateCard) ? m.rateCard.length : 0,
        bedrockGuardrail: m.bedrockConfig?.guardrail
          ? [m.bedrockConfig.guardrail.id, m.bedrockConfig.guardrail.version && `v${m.bedrockConfig.guardrail.version}`].filter(Boolean).join(' ')
          : '',
        bedrockBatch: m.bedrockConfig?.batch?.enabled === true
          ? { bucket: m.bedrockConfig.batch.s3Bucket || '', guardrailMode: m.bedrockConfig.batch.guardrailMode || '' }
          : null,
      };
    }),
  };
}

// ---------- helpers for the console, playground and raw config ----------

// aws: run the AWS CLI with this machine's credentials (no shell); resolves to stdout.
function aws(args) {
  return new Promise((resolve, reject) => {
    execFile('aws', args, { timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`aws ${args.slice(0, 2).join(' ')}: ${(stderr || err.message).trim().split('\n').pop()}`));
      else resolve(stdout.trim());
    });
  });
}

// request: an HTTPS (or HTTP) call that, like the doctor's curl -k, accepts the sandbox's
// self-signed certificates. Resolves to { status, headers, text, ms }.
function request(method, url, { headers = {}, body, timeout = 120000, verifyTls = false, agent } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const u = new URL(url);
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(u, { method, headers, timeout, rejectUnauthorized: verifyTls, ...(agent ? { agent } : {}) }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders,
        text: Buffer.concat(chunks).toString('utf8'), ms: Date.now() - started,
      }));
    });
    req.on('timeout', () => req.destroy(new Error(`timed out after ${timeout / 1000}s`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const basic = (userPass) => `Basic ${Buffer.from(userPass).toString('base64')}`;

// sandboxContext: the sandbox's .env values, overridden by what the form sends, and its config.
function sandboxContext(body) {
  const env = readEnv();
  const sandbox = body.sandbox || '';
  const values = sandboxList(env).find((s) => s.name === sandbox)?.values || {};
  const pick = (k) => String(body[k] || values[k] || '').trim();
  // A sandbox may have no config yet (added to check its consoles first); callers that need
  // the config say so through needConfig().
  const configFile = pick('config') ? existingFile(pick('config'), 'config') : '';
  const config = configFile ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {};
  const region = pick('region');
  if (region && !OPTIONS.region[1].test(region)) throw new Error(`invalid region: ${region}`);
  const dbCredKey = config.modelServiceStoreConfig?.defaults?.dbCredKey || '';
  const deployId = (dbCredKey.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_/) || [])[1] || '';
  const tenantId = pick('tenantId');
  return { env, sandbox: sandbox || CUSTOM, values, pick, config, configFile, region: region || 'us-east-2', dbCredKey, deployId, tenantId };
}

function needConfig(ctx) {
  if (!ctx.configFile) throw new Error(`no config file yet: download it from Fleet Manager, then set the Config file field and Save to .env`);
}

// lastRunMatch: the first match of RE in the sandbox's latest runs (live, then saved).
function lastRunMatch(sandbox, re) {
  const scan = (events) => {
    for (const e of events) {
      const m = e.type === 'line' && e.text.match(re);
      if (m) return m;
    }
    return null;
  };
  const live = runs.get(sandbox);
  let m = live && scan(live.events);
  for (const h of (history.get(sandbox) || []).slice(0, 10)) {
    if (m) break;
    const file = path.join(historyDir(sandbox), `${h.id}.jsonl`);
    if (fs.existsSync(file)) m = scan(readEvents(file));
  }
  return m;
}

// ---------- Couchbase admin console of the cache cluster ----------

// consoleInfo: the cache node's admin UI URL, from the last run or an AWS lookup of the
// capella-ds-<deployment id> ASG, and the admin user name (from Secrets Manager).
async function consoleInfo(ctx) {
  let host = lastRunMatch(ctx.sandbox, /from this machine: host (\S+), admin (\S+)/)?.[1];
  let source = 'last run';
  if (!host || host.startsWith('<')) {
    const id = await nodeInstance(ctx, NODE_ROLES.cb, {});
    host = await aws(['ec2', 'describe-instances', '--region', ctx.region, '--instance-ids', id,
      '--query', 'Reservations[0].Instances[0].PublicDnsName', '--output', 'text']);
    if (!host || host === 'None') throw new Error(`instance ${id} has no public DNS name`);
    source = `instance ${id}`;
  }
  return { url: `https://${host}:18091/ui/index.html`, host, source };
}

async function consoleCredentials(ctx) {
  needConfig(ctx); // the credential's name is in the config
  if (!ctx.dbCredKey) throw new Error('the config has no dbCredKey');
  const secret = await aws(['secretsmanager', 'get-secret-value', '--region', ctx.region,
    '--secret-id', ctx.dbCredKey, '--query', 'SecretString', '--output', 'text']);
  const i = secret.indexOf(':');
  if (i < 1) throw new Error(`secret ${ctx.dbCredKey} is not "user:password"`);
  return { username: secret.slice(0, i), password: secret.slice(i + 1) };
}

// ---------- playground ----------

// Temporary API keys created for the playground, reused for up to an hour per sandbox
// and gateway, and deleted when the server stops.
const playKeys = new Map();

function gatewayUrl(ctx, body) {
  const typed = String(body.aigwUrl || ctx.values.aigwUrl || '').trim();
  if (typed) {
    if (!OPTIONS.aigwUrl[1].test(typed)) throw new Error(`invalid gateway URL: ${typed}`);
    return typed.replace(/\/$/, '');
  }
  const found = lastRunMatch(ctx.sandbox, /control plane: gateway endpoint (https?:\/\/\S+)/)?.[1];
  if (found) return found.replace(/\/$/, '');
  throw new Error('no gateway URL: set it under "Instances, URLs and threshold", or run a check with a Capella login first');
}

// needMs: how long the key must still be valid (a batch waits for minutes).
async function playgroundKey(ctx, body, gw, needMs = 0) {
  if (body.keySource === 'paste') {
    const k = (typeof body.apiKey === 'string' && body.apiKey.trim()) || envValue(ctx.env, ctx.sandbox, 'AIGW_API_KEY');
    if (!k) throw new Error('paste an API key, or set AIGW_API_KEY in .env');
    return { key: k, source: body.apiKey ? 'pasted key' : '.env key' };
  }
  if (body.keySource === 'capella') {
    // A model API key from the Capella control plane: no admin secret and no AWS needed. A
    // saved key for the organization and region is reused; otherwise one is created and saved.
    const cpUrl = ctx.pick('cpUrl');
    if (!cpUrl) throw new Error('a Capella key needs the Control plane URL (with /v2/organizations/<org id>) in the form');
    // The organization, as the doctor script picks it: the Organization id field, else the
    // one in the URL, else the tenant id.
    const orgId = ctx.pick('orgId') || (cpUrl.match(/\/organizations\/([0-9a-fA-F-]+)/) || [])[1] || ctx.tenantId;
    const cpBase = (cpUrl.match(/^https:\/\/[^/]+/) || [''])[0];
    const found = orgId && findSavedKey(cpBase, orgId, ctx.region, Math.max(300, Math.ceil(needMs / 1000)));
    if (found) return { key: readSavedKey(found.name), source: `saved Capella key ${found.name}` };
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '-');
    const made = await cpCreateKey({
      cpUrl, orgId, jwt: body.cpJwt, cpUser: ctx.pick('cpUser'),
      cpPassword: (typeof body.cpPassword === 'string' && body.cpPassword) || envValue(ctx.env, ctx.sandbox, 'CP_PASSWORD'),
      region: ctx.region, name: `aigw-doctor-${stamp}`, description: 'created by aigw-doctor', expiryDuration: 86400,
      verifyTls: false, // sandbox control planes use private certificates, as the doctor script assumes
    });
    return { key: made.apiKey, source: `Capella key ${made.name}` };
  }
  if (body.keySource === 'file') {
    const file = existingFile(body.apiKeyFile || ctx.values.apiKeyFile || '', 'API key file');
    return { key: fs.readFileSync(file, 'utf8').trim(), source: 'key file' };
  }
  const id = `${ctx.sandbox}|${gw}`;
  const cached = playKeys.get(id);
  if (cached && cached.expiresAt > Date.now() + Math.max(120000, needMs)) return { key: cached.key, source: `temporary key ${cached.keyId}` };
  const adminKey = ctx.config.adminConfig?.adminKey;
  if (!adminKey) throw new Error('the config has no adminConfig.adminKey to create a temporary key');
  const admin = await aws(['secretsmanager', 'get-secret-value', '--region', ctx.region,
    '--secret-id', adminKey, '--query', 'SecretString', '--output', 'text']);
  const payload = JSON.stringify({
    name: `aigw-doctor-playground-${Date.now()}`, description: 'temporary key for the aigw-doctor playground',
    createdByUserID: 'aigw-doctor', expiryDuration: 3600,
    accessPolicy: { allowedModels: ['*'], allowedIPs: ['0.0.0.0/0'] },
  });
  const res = await request('POST', `${gw}/v1/apikeys`, {
    headers: { Authorization: basic(admin), 'Content-Type': 'application/json' }, body: payload, timeout: 60000,
  });
  let data = {};
  try {
    data = JSON.parse(res.text);
  } catch { /* reported below */ }
  if (res.status >= 300 || !data.apiKey) throw new Error(`creating a temporary API key: HTTP ${res.status}`);
  playKeys.set(id, { key: data.apiKey, keyId: data.keyId, gw, admin, expiresAt: Date.now() + 3600 * 1000 });
  return { key: data.apiKey, source: `temporary key ${data.keyId}` };
}

async function deletePlayKeys() {
  await Promise.allSettled([...playKeys.values()].map((k) =>
    request('DELETE', `${k.gw}/v1/apikeys/${encodeURIComponent(k.keyId)}`, { headers: { Authorization: basic(k.admin) }, timeout: 15000 })));
  playKeys.clear();
}

// playground: one request to a model in the config, through the gateway.
// customTarget: a gateway URL and API key typed in the playground, for any environment
// (dev, stage, prod), used like a client would: no sandbox, config or AWS.
const CUSTOM_URL = /^https?:\/\/[\w.-]+(:\d+)?(\/[\w.~/-]*)?$/;
function customTarget(body) {
  const gw = String(body.aigwUrl || '').trim().replace(/\/+$/, '');
  if (!CUSTOM_URL.test(gw)) throw new Error('enter the gateway URL, e.g. https://<gateway endpoint>');
  // A typed key wins; else the saved key picked in the page, read here so it never leaves the server.
  const key = (typeof body.apiKey === 'string' && body.apiKey.trim()) || (body.savedKey ? readSavedKey(body.savedKey) : '');
  if (!key) throw new Error('enter an API key for that gateway, pick a saved key, or create one');
  return { gw, key, verifyTls: body.verifyTls !== false };
}

// ---------- saved model API keys ----------

// Capella keys are kept in ~/.aigw-doctor/keys (AIGW_DOCTOR_KEYS_DIR), readable only by you:
// <name>.key holds the key, <name>.json its id, expiry, organization, region and gateway
// endpoint. The doctor script reads and writes the same files (--capella-api-key).
const keysDir = () => expandHome(process.env.AIGW_DOCTOR_KEYS_DIR || '~/.aigw-doctor/keys');
const SAVED_NAME = /^[\w.@-]{1,120}$/;

function saveKey(meta, apiKey) {
  const dir = keysDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = String(meta.name || 'key').replace(/[^\w.@-]+/g, '-').slice(0, 100) || 'key';
  // <name>.key is created exclusively, so a name is never shared with another save or with
  // a doctor run; the metadata is renamed into place last, so the pair appears complete.
  let name = base;
  for (let n = 0; ; n += 1) {
    name = n ? `${base}-${n}` : base;
    try {
      fs.writeFileSync(path.join(dir, `${name}.key`), `${apiKey}\n`, { mode: 0o600, flag: 'wx' });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST' || n >= 50) throw e;
    }
  }
  const tmp = path.join(dir, `.${name}.json.${process.pid}`);
  fs.writeFileSync(tmp, `${JSON.stringify({ ...meta, name }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, `${name}.json`));
  return name;
}

// savedKeys: what is known about each saved key; never the key itself.
function savedKeys() {
  const dir = keysDir();
  if (!fs.existsSync(dir)) return [];
  const now = Math.floor(Date.now() / 1000);
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).flatMap((f) => {
    const name = f.slice(0, -5);
    if (!SAVED_NAME.test(name) || !fs.existsSync(path.join(dir, `${name}.key`))) return [];
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      return [{
        name, keyId: m.keyId || '', region: m.region || '', orgId: m.orgId || '', cpUrl: m.cpUrl || '', endpoint: m.endpoint || '',
        expiry: m.expiry || '', expiresAt: m.expiresAt || 0, expired: Boolean(m.expiresAt) && m.expiresAt <= now,
      }];
    } catch {
      return [];
    }
  }).sort((a, b) => b.expiresAt - a.expiresAt);
}

function readSavedKey(name) {
  if (!SAVED_NAME.test(String(name))) throw new Error('unknown saved key');
  const file = path.join(keysDir(), `${name}.key`);
  if (!fs.existsSync(file)) throw new Error(`saved key ${name} is not in ${keysDir()} any more`);
  return fs.readFileSync(file, 'utf8').trim();
}

// forgetKey: remove a saved key's two files. The key itself stays valid in Capella.
function forgetKey(name) {
  if (!SAVED_NAME.test(String(name))) throw new Error('unknown saved key');
  let removed = 0;
  for (const ext of ['key', 'json']) {
    const file = path.join(keysDir(), `${name}.${ext}`);
    if (fs.existsSync(file)) {
      fs.rmSync(file);
      removed += 1;
    }
  }
  return { name, removed };
}

// findSavedKey: a saved key for this control plane, organization and region with at least
// five minutes (or minLeft seconds) left. The control plane is part of the match so that a
// key from one environment is never sent to another.
function findSavedKey(cpBase, orgId, region, minLeft = 300) {
  const soon = Math.floor(Date.now() / 1000) + minLeft;
  return savedKeys().find((k) => k.cpUrl.replace(/\/+$/, '') === cpBase && k.orgId === orgId && k.region === region && k.expiresAt > soon) || null;
}

// ---------- model API keys through the Capella control plane ----------

// cpTarget: the control plane API, organization and session for a key request. The URL may
// be the console API URL with /v2/organizations/<org id>. The session is the JWT given, or
// a login (POST /sessions with the Capella email and password). Nothing is stored.
async function cpTarget(body) {
  const raw = String(body.cpUrl || '').trim().replace(/\/+$/, '');
  if (!OPTIONS.cpUrl[1].test(raw)) throw new Error('enter the control plane URL, e.g. https://api.cloud.couchbase.com/v2/organizations/<org id>');
  const [, base, org = ''] = raw.match(/^(https:\/\/[^/]+)(?:\/v\d+\/organizations\/([0-9a-fA-F-]+))?$/);
  const orgId = String(body.orgId || '').trim() || org;
  if (!OPTIONS.orgId[1].test(orgId)) throw new Error('the organization id is missing: add /v2/organizations/<org id> to the control plane URL');
  const verifyTls = body.verifyTls !== false;
  let jwt = typeof body.jwt === 'string' ? body.jwt.trim().replace(/^Bearer\s+/i, '') : '';
  if (jwt && !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt)) throw new Error('that does not look like a JWT (three dot-separated parts)');
  if (!jwt) {
    const user = String(body.cpUser || '').trim();
    const password = typeof body.cpPassword === 'string' ? body.cpPassword : '';
    if (!OPTIONS.cpUser[1].test(user) || !password) throw new Error('enter your Capella login (email and password), or paste a session JWT');
    const res = await request('POST', `${base}/sessions`, { headers: { Authorization: basic(`${user}:${password}`) }, timeout: 30000, verifyTls });
    try {
      jwt = JSON.parse(res.text).jwt || '';
    } catch { /* reported below */ }
    if (!jwt) throw new Error(`Capella login as ${user} failed (HTTP ${res.status}); the API needs a password login, not SSO: paste a session JWT instead`);
  }
  return { base, orgId, verifyTls, headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' } };
}

const cpError = (res) => {
  try {
    const j = JSON.parse(res.text);
    return j.message || j.error?.message || j.hint || res.text.slice(0, 300);
  } catch {
    return res.text.slice(0, 300);
  }
};

// cpCreateKey: POST /v2/organizations/<org>/languageModelApiKeys. The key gives access to
// every model in the region. It also looks up the region's gateway endpoint (the
// network.endpoint of the org's language models there), so the page can fill the URL.
async function cpCreateKey(body) {
  const cp = await cpTarget(body);
  const region = String(body.region || '').trim();
  if (!OPTIONS.region[1].test(region)) throw new Error('enter the region of the models, e.g. us-east-2');
  const name = String(body.name || '').trim();
  if (!/^[\w .@-]{1,100}$/.test(name)) throw new Error('enter a name for the key (letters, digits, spaces, . _ @ -)');
  const expiryDuration = Number(body.expiryDuration);
  if (!Number.isInteger(expiryDuration) || expiryDuration < 60 || expiryDuration > 366 * 86400) throw new Error('the expiry must be between a minute and a year, in seconds');
  const allowedIPs = String(body.allowedIPs || '0.0.0.0/0').split(/[\s,]+/).filter(Boolean);
  if (!allowedIPs.length || allowedIPs.length > 20 || !allowedIPs.every((ip) => /^[0-9a-fA-F:.]{2,45}(\/\d{1,3})?$/.test(ip))) {
    throw new Error('allowed IPs must be IP addresses or CIDR ranges, e.g. 0.0.0.0/0');
  }
  const payload = { name, description: String(body.description || '').slice(0, 200), expiryDuration, region, accessPolicy: { allowedIPs } };
  const res = await request('POST', `${cp.base}/v2/organizations/${cp.orgId}/languageModelApiKeys`, {
    headers: cp.headers, body: JSON.stringify(payload), timeout: 60000, verifyTls: cp.verifyTls,
  });
  let key = {};
  try {
    key = JSON.parse(res.text);
  } catch { /* reported below */ }
  if (res.status >= 300 || !key.apiKey) throw new Error(`creating the API key: HTTP ${res.status}: ${cpError(res)}`);

  let endpoint = '';
  try {
    const list = await request('GET', `${cp.base}/v2/organizations/${cp.orgId}/languagemodels?page=1&perPage=100`, { headers: cp.headers, timeout: 30000, verifyTls: cp.verifyTls });
    const models = (JSON.parse(list.text).data || []).map((m) => m.data || m);
    endpoint = models.find((m) => m.modelConfig?.cloudConfig?.region?.name === region && m.network?.endpoint)?.network.endpoint || '';
    if (endpoint && !/^https?:\/\//.test(endpoint)) endpoint = `https://${endpoint}`;
  } catch { /* the endpoint is a convenience only */ }
  endpoint = endpoint.replace(/\/+$/, '');
  // Saved by default, so the key can be picked again later without creating another.
  let saved = '';
  if (body.save !== false) {
    const now = Math.floor(Date.now() / 1000);
    saved = saveKey({
      keyId: key.keyId || '', name: key.name || name, expiry: key.expiry || '', region: key.region || region, orgId: cp.orgId,
      cpUrl: cp.base, endpoint, createdAt: now, expiresAt: now + (Number(key.expiryDuration) || expiryDuration),
    }, key.apiKey);
  }
  return {
    keyId: key.keyId || '', name: key.name || name, apiKey: key.apiKey, expiry: key.expiry || '', region: key.region || region,
    allowedIPs: key.accessPolicy?.allowedIPs || allowedIPs, endpoint, saved, savedIn: saved ? keysDir() : '',
    request: { url: `${cp.base}/v2/organizations/${cp.orgId}/languageModelApiKeys`, body: payload },
  };
}

// cpDeleteKey: DELETE /v2/organizations/<org>/languageModelApiKeys/<key id>.
async function cpDeleteKey(body) {
  const cp = await cpTarget(body);
  const keyId = String(body.keyId || '').trim();
  if (!/^[0-9a-fA-F-]{8,64}$/.test(keyId)) throw new Error('no key id to delete');
  const res = await request('DELETE', `${cp.base}/v2/organizations/${cp.orgId}/languageModelApiKeys/${keyId}`, { headers: cp.headers, timeout: 30000, verifyTls: cp.verifyTls });
  if (res.status >= 300 && res.status !== 404) throw new Error(`deleting the API key: HTTP ${res.status}: ${cpError(res)}`);
  // Its saved copy is of no use any more.
  const forgotten = savedKeys().filter((k) => k.keyId === keyId).map((k) => forgetKey(k.name).name);
  return { keyId, deleted: true, gone: res.status === 404, forgotten };
}

// ---------- deploying a serverless model through the Capella control plane ----------

// Deploying creates a billable resource, so only these environments allow it. Stage and
// Production are refused here, whatever the page shows.
const DEPLOY_ENVS = ['sandbox', 'dev'];
const RPM_MIN = 1;
const RPM_MAX = 6000; // the control plane's own range for limits.requestsPerMinute

// needDeployAccess: refuse a deployment when any environment the request touches (the tab
// the page names, and the one whose control plane host the URL names) is not Sandbox or Dev.
function needDeployAccess(body) {
  const e = requestEnvironments({ environment: body.environment, cpUrl: body.cpUrl }).find((x) => !DEPLOY_ENVS.includes(x.id));
  if (e) throw new Error(`models are deployed from here on Sandbox and Dev only, not on ${e.label}: use the Capella console there`);
}

// cpPages: every page of a control plane listing, as plain records.
async function cpPages(cp, pathAndQuery, what) {
  const rows = [];
  for (let page = 1; page <= 20; page += 1) {
    const res = await request('GET', `${cp.base}/v2/organizations/${cp.orgId}/${pathAndQuery}${pathAndQuery.includes('?') ? '&' : '?'}page=${page}&perPage=100`,
      { headers: cp.headers, timeout: 40000, verifyTls: cp.verifyTls });
    let json = null;
    try {
      json = JSON.parse(res.text);
    } catch { /* reported below */ }
    if (res.status >= 300 || !json || !Array.isArray(json.data)) throw new Error(`${what}: HTTP ${res.status}: ${cpError(res)}`);
    rows.push(...json.data.map((r) => (r && r.data) || r));
    if (page >= Number(json.cursor?.pages?.last || 1)) break;
  }
  return rows;
}

// cpDeployOptions: what the deploy form offers, read from the control plane (GET only): the
// serverless catalog, the regions, and the organization's serverless models that exist.
async function cpDeployOptions(body, session = null) {
  needDeployAccess(body);
  const cp = session || await cpTarget(body);
  const [catalog, regions, deployed] = await Promise.all([
    cpPages(cp, 'languagemodels/deployment-options?servingMode=serverless', 'reading the model catalog'),
    cpPages(cp, 'languagemodels/deployment-options/regions?provider=aws&servingMode=serverless', 'reading the regions'),
    cpPages(cp, 'languagemodels?servingMode=serverless', 'reading the deployed models'),
  ]);
  const text = (v) => (typeof v === 'string' ? v : '');
  // The catalog names every region a model exists in; the regions listing names those this
  // organization can deploy in. A model is offered where both agree.
  const open = new Set(regions.map((r) => text(r.regionName)));
  return {
    orgId: cp.orgId,
    models: catalog.filter((m) => OPTIONS.orgId[1].test(text(m.id)) && text(m.modelName)).map((m) => ({
      id: m.id, modelName: m.modelName, modelType: text(m.modelType), modelProvider: text(m.modelProvider),
      regions: Array.isArray(m.regions) ? m.regions.filter((r) => OPTIONS.region[1].test(text(r)) && open.has(r)) : [],
    })).sort((a, b) => a.modelName.localeCompare(b.modelName)),
    regions: regions.filter((r) => OPTIONS.region[1].test(text(r.regionName))).map((r) => ({ name: r.regionName, label: text(r.displayName) })),
    deployed: deployed.map((m) => ({
      id: text(m.id), name: text(m.name), modelCatalogId: text(m.modelConfig?.modelCatalogId), modelName: text(m.modelConfig?.modelName),
      region: text(m.modelConfig?.cloudConfig?.region?.name), status: text(m.modelConfig?.status),
      requestsPerMinute: m.modelConfig?.parameters?.limits?.requestsPerMinute ?? null,
    })),
  };
}

// cpDeploy: one serverless model: POST /v2/organizations/<org>/languagemodels. The request
// is checked against the catalog and the models that exist, and returned; it is sent only
// with send: true. Nothing here deletes or pauses a model.
async function cpDeploy(body) {
  needDeployAccess(body);
  const modelCatalogId = String(body.modelCatalogId || '').trim();
  if (!/^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/.test(modelCatalogId)) throw new Error('pick a model from the catalog');
  const region = String(body.region || '').trim();
  if (!OPTIONS.region[1].test(region)) throw new Error('pick the region to deploy in, e.g. us-east-1');
  const name = String(body.name || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(name)) throw new Error('enter a name: 1 to 64 letters, digits, spaces, . _ -, starting with a letter or digit');
  const rawRpm = body.requestsPerMinute;
  const noLimit = rawRpm === undefined || rawRpm === null || String(rawRpm).trim() === '';
  const rpm = Number(rawRpm);
  if (!noLimit && (!Number.isInteger(rpm) || rpm < RPM_MIN || rpm > RPM_MAX)) {
    throw new Error(`the rate limit must be a whole number of requests per minute from ${RPM_MIN} to ${RPM_MAX} (empty: no limit)`);
  }
  const cp = await cpTarget(body);
  const options = await cpDeployOptions(body, cp);
  const model = options.models.find((m) => m.id === modelCatalogId);
  if (!model) throw new Error('that model is not in the serverless catalog of this organization');
  if (!model.regions.includes(region)) throw new Error(`${model.modelName} is not offered in ${region} (it is in ${model.regions.join(', ') || 'no region'})`);
  const twin = options.deployed.find((m) => m.modelCatalogId === modelCatalogId && m.region === region);
  if (twin) throw new Error(`${model.modelName} is already deployed in ${region} as "${twin.name}": a model can be deployed once per region`);
  if (options.deployed.some((m) => m.name === name)) throw new Error(`the name "${name}" is already used by a model of this organization`);

  const payload = { servingMode: 'serverless', name, modelCatalogId, config: { provider: 'hostedAWS', region } };
  if (!noLimit) payload.parameters = { limits: { requestsPerMinute: rpm } };
  const url = `${cp.base}/v2/organizations/${cp.orgId}/languagemodels`;
  const out = {
    sent: false, request: { method: 'POST', url, body: payload }, modelName: model.modelName,
    // The control plane adds an AI gateway to a region that has none: said before sending.
    newGateway: !options.deployed.some((m) => m.region === region),
  };
  if (body.send !== true) return out;
  const res = await request('POST', url, { headers: cp.headers, body: JSON.stringify(payload), timeout: 120000, verifyTls: cp.verifyTls });
  let json = {};
  try {
    json = JSON.parse(res.text);
  } catch { /* reported below */ }
  if (res.status >= 300) throw new Error(`deploying ${model.modelName}: HTTP ${res.status}: ${cpError(res)}`);
  return { ...out, sent: true, status: res.status, id: typeof json.id === 'string' ? json.id : '' };
}

// customConnect: what a client sees on that gateway: its version (GET /v1/info) and the
// models its key can use (GET /v1/models).
async function customConnect(body) {
  const { gw, key, verifyTls } = customTarget(body);
  const headers = { Authorization: `Bearer ${key}` };
  const get = async (path) => {
    const res = await request('GET', `${gw}${path}`, { headers, timeout: 30000, verifyTls });
    let json = null;
    try {
      json = JSON.parse(res.text);
    } catch { /* not JSON */ }
    if (res.status !== 200) throw new Error(`GET ${path}: HTTP ${res.status}${json?.error?.message || json?.message ? `: ${json.error?.message || json.message}` : ''}`);
    return json || {};
  };
  const [info, models] = await Promise.allSettled([get('/v1/info'), get('/v1/models')]);
  if (models.status === 'rejected' && info.status === 'rejected') throw models.reason;
  const seen = new Map();
  for (const m of models.value?.data || []) {
    const name = m.model_name || m.id;
    if (name && !seen.has(name)) seen.set(name, { name, status: m.status || '', reachable: m.server_reachable, serverKind: m.server_kind || '' });
  }
  return {
    gateway: gw,
    version: info.value?.version || '', buildTime: info.value?.build_time || '', commit: info.value?.commit_hash || '',
    infoError: info.status === 'rejected' ? info.reason.message : '',
    modelsError: models.status === 'rejected' ? models.reason.message : '',
    models: [...seen.values()],
  };
}

// detectCache: which cache types a model has on, as seen by a client. For each type, one
// small chat request (1 output token, a unique prompt) with X-cb-debug: true; the gateway
// answers with X-cb-cache-enabled (and, for semantic, the threshold and embedding model).
// Without debug headers, an X-Cache header still shows the cache path ran.
async function detectCache(body) {
  const { gw, key, verifyTls } = customTarget(body);
  const model = String(body.model || '').trim();
  if (!/^[\w.:/@+-]{1,200}$/.test(model)) throw new Error('pick a model first');
  const result = {};
  for (const type of ['standard', 'semantic']) {
    const payload = {
      model, max_tokens: 1, temperature: 0,
      messages: [{ role: 'user', content: `aigw-doctor cache check ${Date.now()}-${Math.random().toString(36).slice(2)}: reply OK` }],
    };
    const res = await request('POST', `${gw}/v1/chat/completions`, {
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-cb-cache': type, 'X-cb-debug': 'true' },
      body: JSON.stringify(payload), timeout: 60000, verifyTls,
    });
    const h = res.headers;
    if (res.status >= 300) {
      let msg = '';
      try {
        const j = JSON.parse(res.text);
        msg = j.error?.message || j.message || '';
      } catch { /* not JSON */ }
      result[type] = { enabled: null, error: `HTTP ${res.status}${msg ? `: ${msg}` : ''}` };
      continue;
    }
    const flag = h['x-cb-cache-enabled'];
    result[type] = {
      enabled: flag !== undefined ? flag === 'true' : Boolean(h['x-cache']),
      how: flag !== undefined ? 'X-cb-cache-enabled' : 'X-Cache present',
      threshold: type === 'semantic' ? h['x-cb-semantic-cache-match-threshold'] || '' : '',
      embeddingModel: type === 'semantic' ? h['x-cb-semantic-cache-embedding-model'] || '' : '',
    };
  }
  return { model, ...result, checkedAt: Date.now() };
}

// The gateway's request headers that switch a safety check off for one request (only the
// exact value "true" counts). Batch lines carry no headers, so they do not apply to a batch.
const SUPPRESS_HEADERS = {
  requestGuardrails: 'X-cb-suppress-request-guardrails',
  requestJailbreak: 'X-cb-suppress-request-jailbreak',
  responseGuardrails: 'X-cb-suppress-response-guardrails',
};
const MODEL_REF = /^[\w.:/@+-]{1,200}$/;

// playgroundHeaders: the extra request headers the playground form asks for. Only the
// gateway's own X-cb-* headers can be added, so the form cannot replace Authorization, Host
// or the content type.
function playgroundHeaders(body, defaultRef = '') {
  const headers = {};
  for (const [field, name] of Object.entries(SUPPRESS_HEADERS)) {
    if (body.suppress?.[field] === true) headers[name] = 'true';
  }
  const ref = String(body.modelRef || '').trim() || defaultRef;
  if (ref) {
    if (!MODEL_REF.test(ref)) throw new Error(`invalid deployment id for X-cb-model-ref: ${ref}`);
    headers['X-cb-model-ref'] = ref;
  }
  // Custom metric labels: "name=value" pairs, each sent as X-cb-metric-label-<name>. The
  // gateway adds them to its Prometheus metrics for the names on its allowlist
  // (metricsCustomLabels) and ignores the rest.
  const labels = String(body.metricLabels || '').split(/[\r\n,]+/).map((l) => l.trim()).filter(Boolean);
  if (labels.length > 20) throw new Error('at most 20 metric labels');
  for (const label of labels) {
    const m = label.match(/^([a-zA-Z_][a-zA-Z0-9_]{0,59})\s*[=:]\s*([\x20-\x7e]{1,128})$/);
    if (!m || m[1].startsWith('__')) throw new Error(`metric label "${label.slice(0, 60)}" must look like "workflowId=invoice-triage" (a Prometheus label name, then a value of up to 128 characters)`);
    headers[`X-cb-metric-label-${m[1]}`] = m[2].trim();
  }
  const lines = String(body.extraHeaders || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 20) throw new Error('at most 20 additional headers');
  for (const line of lines) {
    const m = line.match(/^(x-cb-[a-z0-9-]{1,60})\s*:\s*([\x20-\x7e]{0,500})$/i);
    if (!m) throw new Error(`additional header "${line.slice(0, 60)}" must look like "X-cb-<name>: value"`);
    headers[m[1]] = m[2].trim();
  }
  return headers;
}

// preparePlayground: the target, key and request for a playground call (sandbox or custom).
// requestType: "chat" or "embeddings" (in a sandbox the model's kind decides between those
// two), "moderations" (POST /v1/moderations) or "batch" (see playgroundBatch).
async function preparePlayground(body) {
  const cacheType = ['none', 'standard', 'semantic'].includes(body.cacheType) ? body.cacheType : 'none';
  const type = ['moderations', 'batch'].includes(body.requestType) ? body.requestType : '';
  const prompt = String(body.prompt || '');
  if (!prompt.trim()) throw new Error('type a prompt');
  let gw; let key; let source; let modelName; let embedding; let kind; let verifyTls = false; let modelId = ''; let sendAs = ''; let rpm = 0; let limitsOff = false;
  // A batch needs its key for the whole wait plus reading the results and cleaning up.
  const needMs = type === 'batch' ? BATCH_WAIT_MS + BATCH_KEY_MARGIN_MS : 0;
  if (body.custom === true) {
    ({ gw, key, verifyTls } = customTarget(body));
    if (needMs && body.savedKey && !(typeof body.apiKey === 'string' && body.apiKey.trim())) {
      const meta = savedKeys().find((k) => k.name === body.savedKey);
      const left = meta?.expiresAt ? meta.expiresAt * 1000 - Date.now() : Infinity;
      if (left < needMs) {
        throw new Error(`saved key ${body.savedKey} ${left > 0 ? `expires in ${Math.ceil(left / 60000)} minute(s)` : 'has expired'}; a batch needs its key for up to ${Math.ceil(needMs / 60000)} minutes. Pick or create another key`);
      }
    }
    source = 'your API key';
    modelName = String(body.model || '').trim();
    if (!MODEL_REF.test(modelName)) throw new Error('pick or type a model name');
    // A custom batch has no config to tell the model's kind: an "embed" name means embeddings.
    embedding = body.requestType === 'embeddings' || (type === 'batch' && /embed/i.test(modelName));
    kind = embedding ? 'embeddings' : 'chat';
  } else {
    const ctx = sandboxContext(body);
    needConfig(ctx);
    const model = (ctx.config.modelConfig?.models || []).find((m) => m.modelName === body.model);
    if (!model) throw new Error(`model ${body.model} is not in the config`);
    embedding = /embedding/.test(model.kind || '');
    modelName = model.modelName;
    modelId = model.id || '';
    kind = model.kind;
    rpm = Number(model.rateLimit?.requestsPerMinute) || 0;
    limitsOff = ctx.config.features?.deploymentRateLimit === false;
    // A client may name the model by its modelName, the deployment's name or its id.
    if (['name', 'id'].includes(body.modelAs)) {
      sendAs = String(model[body.modelAs] ?? '').trim();
      if (!sendAs) throw new Error(`the config gives ${model.modelName} no "${body.modelAs}"`);
    }
    gw = gatewayUrl(ctx, body);
    ({ key, source } = await playgroundKey(ctx, body, gw, needMs));
  }

  sendAs = sendAs || modelName;
  let path_ = '/v1/embeddings';
  let payload = { model: sendAs, input: prompt };
  // "dimensions" is sent only when the form gives one (embeddings requests).
  const dimensions = String(body.dimensions ?? '').trim();
  if (dimensions && !/^[1-9]\d{0,4}$/.test(dimensions)) throw new Error('Dimensions must be a whole number from 1 to 99999');
  if (embedding && type !== 'moderations' && dimensions) payload.dimensions = Number(dimensions); // single requests and batch lines
  const stream = body.stream === true && !embedding && !type; // only chat is streamed
  if (type === 'moderations') {
    // A Bedrock deployment is named by X-cb-model-ref (its id); "model" names a guardrail
    // model on gateways that moderate with one, and is ignored for a Bedrock deployment.
    path_ = '/v1/moderations';
    payload = body.custom === true ? { model: modelName, input: prompt } : { input: prompt };
    kind = 'moderations';
  } else if (!embedding) {
    path_ = '/v1/chat/completions';
    const maxTokens = Math.min(Math.max(parseInt(body.maxTokens, 10) || 256, 1), 8192);
    const temperature = Math.min(Math.max(Number(body.temperature) || 0, 0), 2);
    const messages = [];
    if (String(body.system || '').trim()) messages.push({ role: 'system', content: String(body.system) });
    messages.push({ role: 'user', content: prompt });
    payload = { model: sendAs, messages, max_tokens: maxTokens, temperature };
    if (stream) payload.stream = true;
  }
  const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-cb-cache': cacheType };
  if (body.debug === true) headers['X-cb-debug'] = 'true'; // the gateway then adds its X-cb-* debug headers
  // A sandbox moderation names the model's deployment unless the form names another.
  Object.assign(headers, playgroundHeaders(body, type === 'moderations' ? modelId : ''));
  return { gw, path_, url: `${gw}${path_}`, key, source, modelName, modelId, embedding, kind, type, verifyTls, cacheType, payload, headers, stream, rpm, limitsOff };
}

// moderationSummary: "flagged" or "not flagged" per input, with the categories that fired.
function moderationSummary(json) {
  if (!Array.isArray(json?.results)) return '';
  return json.results.map((r) => {
    const fired = Object.entries(r.categories || {}).filter(([, on]) => on === true).map(([name]) => name);
    return r.flagged ? `flagged${fired.length ? `: ${fired.join(', ')}` : ''}` : 'not flagged';
  }).join('\n');
}

// playgroundResult: what the page shows for one call; the API key is not echoed back.
function playgroundResult(p, res, text, extra = {}) {
  const requestHeaders = Object.entries({ ...p.headers, Authorization: 'Bearer <redacted>' });
  const responseHeaders = [];
  for (let i = 0; i < res.rawHeaders.length; i += 2) responseHeaders.push([res.rawHeaders[i], res.rawHeaders[i + 1]]);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch { /* not JSON (or a stream) */ }
  const content = extra.content !== undefined ? extra.content
    : p.type === 'moderations' ? moderationSummary(json)
    : p.embedding
      ? json?.data?.[0]?.embedding ? `${json.data[0].embedding.length}-dimension vector${p.payload.dimensions && p.payload.dimensions !== json.data[0].embedding.length ? ` (the request asked for ${p.payload.dimensions})` : ''}: [${json.data[0].embedding.slice(0, 6).map((x) => x.toFixed(4)).join(', ')}, …]` : ''
      : json?.choices?.[0]?.message?.content ?? '';
  // A served chat or embeddings request must say how many tokens it used: the gateway meters
  // from this (AV-153389). A streamed answer carries usage only when the client asks for it.
  const usage = extra.usage || json?.usage || null;
  const inTokens = usage ? usage.prompt_tokens ?? usage.input_tokens : null;
  const metered = res.status >= 200 && res.status < 300 && !extra.stream && !extra.batch && p.type !== 'moderations' && p.type !== 'batch';
  const usageMissing = metered && !(inTokens > 0);
  return {
    usageMissing,
    endpoint: p.url, keySource: p.source, status: res.status, ms: res.ms,
    xcache: res.headers['x-cache'] || '', cacheType: p.cacheType, model: p.modelName, kind: p.kind,
    request: p.payload, requestHeaders, responseHeaders, content, usage,
    insecure: !p.verifyTls, // for the shareable curl command (-k)
    error: extra.error || (res.status >= 300 ? json?.error?.message || json?.message || text.slice(0, 500) : ''),
    raw: text.length > 20000 ? `${text.slice(0, 20000)}…` : text,
    stream: extra.stream || null,
    ...(extra.batch || {}),
  };
}

// ---------- playground batch ----------

const BATCH_MAX_LINES = 20; // small enough to run request by request, not as a native Bedrock job
const BATCH_WAIT_MS = Number(process.env.PLAYGROUND_BATCH_WAIT_MS) || 180000;
const BATCH_KEY_MARGIN_MS = 300000; // upload, create, reading two result files, cancel and deletes
const BATCH_END = ['completed', 'failed', 'expired', 'cancelled'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

// jsonLines: a JSONL file's objects; lines that are not JSON are skipped.
function jsonLines(text) {
  return String(text || '').split('\n').filter((l) => l.trim()).flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
}

// activeBatches: the batches and files that playground batch calls still own on a gateway,
// each with the call function that carries its key. A job leaves the registry when the
// gateway has confirmed that nothing of it is left; drainBatches cleans up the rest when
// the server stops, before the playground's temporary keys are revoked.
const activeBatches = new Set();
const CANCEL_DONE = [200, 202, 404, 409]; // 404: gone, 409: already finished
const DELETE_DONE = [200, 202, 204, 404];

// batchCleanup: cancel the job's batch and delete its files, twice if needed. An id is
// forgotten only when the gateway confirms it. Returns what is still there ('' for nothing).
async function batchCleanup(job, step = () => {}) {
  const failed = (e) => ({ status: 0, ms: 0, text: e.message });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (job.batchId) {
      const res = await job.call('POST', `/v1/batches/${encodeURIComponent(job.batchId)}/cancel`, { timeout: 15000 }).catch(failed);
      step('cancel', res);
      if (CANCEL_DONE.includes(res.status)) job.batchId = '';
    }
    for (const id of [...job.files]) {
      const res = await job.call('DELETE', `/v1/files/${encodeURIComponent(id)}`, { timeout: 15000 }).catch(failed);
      step(`delete ${id}`, res);
      if (DELETE_DONE.includes(res.status)) job.files.delete(id);
    }
    if (!job.batchId && !job.files.size) break;
    if (attempt === 0) await sleep(1000);
  }
  if (!job.batchId && !job.files.size) activeBatches.delete(job);
  return [job.batchId && `batch ${job.batchId} may still be running`,
    job.files.size && `file(s) ${[...job.files].join(', ')} remain`].filter(Boolean).join('; ');
}

// stopping: set when the server is shutting down. No new batch starts, and a batch in
// flight stops at its next checkpoint and cleans up after itself.
let stopping = false;

// keptFiles: result files a batch call could not read, kept on the gateway with the call
// that carries their key, so POST /api/playground/file can fetch them again.
const keptFiles = new Map(); // file id -> { call, name, temp }

// drainBatches: on shutdown. Batch calls in flight are given time to finish the request
// they are waiting on, register what it created and clean up (they stop at their next
// checkpoint); then whatever is still registered is cleaned up here. Unread result files
// made with a temporary key are deleted too, because nobody can read them once that key is
// revoked; those made with the user's own key are left and named.
async function drainBatches() {
  stopping = true;
  await Promise.race([Promise.allSettled([...activeBatches].map((job) => job.finished)), sleep(45000)]);
  await Promise.allSettled([...activeBatches].map((job) => batchCleanup(job)));
  for (const [id, kept] of keptFiles) {
    if (kept.temp) await kept.call('DELETE', `/v1/files/${encodeURIComponent(id)}`, { timeout: 15000 }).catch(() => {});
    else console.log(`playground: unread ${kept.name} ${id} is still on the gateway; fetch it with GET /v1/files/${id}/content and the API key that made it`);
  }
  keptFiles.clear();
}

// fetchKeptFile: read a kept result file again with the key that created it. The whole
// file is returned; once it has been read it is deleted from the gateway.
async function fetchKeptFile(body) {
  const id = String(body.id || '');
  const kept = keptFiles.get(id);
  if (!kept) throw Object.assign(new Error('that file is not kept by this server any more (already fetched, or the server was restarted)'), { status: 404 });
  const res = await kept.call('GET', `/v1/files/${encodeURIComponent(id)}/content`);
  if (res.status !== 200) throw Object.assign(new Error(`GET /v1/files/${id}/content: HTTP ${res.status}; the file is still kept, try again`), { status: 502 });
  const del = await kept.call('DELETE', `/v1/files/${encodeURIComponent(id)}`, { timeout: 15000 }).catch((e) => ({ status: 0, text: e.message }));
  const deleted = DELETE_DONE.includes(del.status);
  if (deleted) keptFiles.delete(id);
  return { id, name: kept.name, deleted, text: res.text };
}

// playgroundBatch: one prompt per line becomes a batch through the OpenAI Files and Batches
// API: upload (POST /v1/files), create (POST /v1/batches), wait (GET /v1/batches/{id}),
// read the output and error files, then delete the files. A batch that has not finished
// after three minutes is cancelled. The result shows every step and each line's answer.
async function playgroundBatch(body) {
  if (stopping) throw new Error('the server is stopping');
  const p = await preparePlayground(body);
  const prompts = String(body.prompt).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (prompts.length > BATCH_MAX_LINES) {
    throw new Error(`${prompts.length} lines: the playground sends at most ${BATCH_MAX_LINES} requests per batch, so it runs right away and not as a native Bedrock batch job`);
  }
  const started = Date.now();
  const lineUrl = p.embedding ? '/v1/embeddings' : '/v1/chat/completions';
  const base = p.embedding ? { ...p.payload, input: undefined } : { ...p.payload, messages: undefined };
  const system = p.embedding ? [] : p.payload.messages.slice(0, -1);
  const jsonl = prompts.map((text, i) => JSON.stringify({
    custom_id: `line-${i + 1}`, method: 'POST', url: lineUrl,
    body: p.embedding ? { ...base, input: text } : { ...base, messages: [...system, { role: 'user', content: text }] },
  })).join('\n');

  // Headers: the key and the X-cb-* extras (X-cb-model-ref names the deployment for the
  // upload; X-cb-guardrail-response applies to the create call). Not the cache header.
  const extras = playgroundHeaders(body, p.modelId);
  const auth = { Authorization: `Bearer ${p.key}`, ...extras };
  const call = (method, path_, opts = {}) => request(method, `${p.gw}${path_}`, { verifyTls: p.verifyTls, timeout: 60000, ...opts, headers: { ...auth, ...(opts.headers || {}) } });
  const steps = [];
  const step = (name, res) => {
    steps.push({ name, status: res.status, ms: res.ms });
    return res;
  };
  const parse = (res) => {
    try {
      return JSON.parse(res.text);
    } catch {
      return null;
    }
  };
  // What this call owns on the gateway. Registered so that stopping the server cleans it up.
  const job = { batchId: '', files: new Set(), call };
  let release;
  job.finished = new Promise((resolve) => { release = resolve; }); // settles when this call is over
  activeBatches.add(job);
  const temp = p.source.startsWith('temporary key'); // revoked when the server stops
  // live: a checkpoint after every step that created something. During shutdown the call
  // stops here, with the new id already registered, and its catch block cleans up.
  const live = () => {
    if (stopping) throw new Error('the server is stopping, so the batch was abandoned');
  };
  const cleanup = () => batchCleanup(job, step);
  const leftText = (left) => (left ? ` Cleanup is incomplete: ${left}.` : '');
  const createPayload = (fileId) => ({ input_file_id: fileId, endpoint: lineUrl, completion_window: '24h', metadata: { source: 'aigw-doctor-playground' } });
  const curl = [
    `curl -sS${p.verifyTls ? '' : ' -k'} -X POST ${shq(`${p.gw}/v1/files`)} -H "Authorization: Bearer $AIGW_API_KEY"${Object.entries(extras).map(([k, v]) => ` -H ${shq(`${k}: ${v}`)}`).join('')} -F purpose=batch -F file=@requests.jsonl`,
    `curl -sS${p.verifyTls ? '' : ' -k'} -X POST ${shq(`${p.gw}/v1/batches`)} -H "Authorization: Bearer $AIGW_API_KEY" -H 'Content-Type: application/json'${Object.entries(extras).map(([k, v]) => ` -H ${shq(`${k}: ${v}`)}`).join('')} -d ${shq(JSON.stringify(createPayload('<file id>')))}`,
    `curl -sS${p.verifyTls ? '' : ' -k'} ${shq(`${p.gw}/v1/batches/<batch id>`)} -H "Authorization: Bearer $AIGW_API_KEY"`,
    `curl -sS${p.verifyTls ? '' : ' -k'} ${shq(`${p.gw}/v1/files/<output file id>/content`)} -H "Authorization: Bearer $AIGW_API_KEY"`,
  ].join('\n');
  const view = { ...p, url: `${p.gw}/v1/batches`, kind: 'batch', cacheType: 'none', payload: createPayload('<file id>'), headers: { ...auth, 'Content-Type': 'application/json' } };
  const result = (res, text, extra) => playgroundResult(view, { ...res, ms: Date.now() - started }, text, {
    ...extra, batch: { prompt: prompts.join('\n'), curl, steps, requestLines: jsonl, ...(extra.batch || {}) },
  });

  try {
    // 1. upload
    const boundary = `----aigw-doctor-${Date.now().toString(16)}`;
    const form = Buffer.from([
      `--${boundary}`, 'Content-Disposition: form-data; name="purpose"', '', 'batch',
      `--${boundary}`, 'Content-Disposition: form-data; name="file"; filename="playground.jsonl"', 'Content-Type: application/jsonl', '', jsonl,
      `--${boundary}--`, '',
    ].join('\r\n'));
    const up = step('upload', await call('POST', '/v1/files', { body: form, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': String(form.length) } }));
    const fileId = parse(up)?.id;
    if (up.status >= 300 || !fileId) return result(up, up.text, { content: '', error: `upload (POST /v1/files) failed: ${parse(up)?.error?.message || up.text.slice(0, 300) || `HTTP ${up.status}`}` });
    job.files.add(fileId);
    live();

    // 2. create
    const make = step('create', await call('POST', '/v1/batches', { body: JSON.stringify(createPayload(fileId)), headers: { 'Content-Type': 'application/json' } }));
    let batch = parse(make);
    if (make.status >= 300 || !batch?.id) {
      const left = await cleanup();
      return result(make, make.text, { content: '', error: `create (POST /v1/batches) failed: ${batch?.error?.message || make.text.slice(0, 300) || `HTTP ${make.status}`}.${leftText(left)}` });
    }
    job.batchId = batch.id;
    live();

    // 3. wait
    let last = make;
    while (!BATCH_END.includes(batch.status) && Date.now() - started < BATCH_WAIT_MS) {
      await sleep(Math.min(3000, Math.max(BATCH_WAIT_MS - (Date.now() - started), 0)));
      live();
      last = await call('GET', `/v1/batches/${encodeURIComponent(batch.id)}`, { timeout: 30000 });
      const next = parse(last);
      if (last.status !== 200 || !next) break;
      batch = next;
    }
    steps.push({ name: `wait: ${batch.status}`, status: last.status, ms: Date.now() - started });
    for (const id of [batch.output_file_id, batch.error_file_id]) if (id) job.files.add(id);
    if (!BATCH_END.includes(batch.status)) {
      const left = await cleanup(); // cancels first, so the message says what happened
      const after = Math.round((Date.now() - started) / 1000);
      return result(last, JSON.stringify({ batch }), {
        content: '',
        error: job.batchId
          ? `the batch was still ${batch.status} after ${after}s and could not be cancelled.${leftText(left)}`
          : `the batch was still ${batch.status} after ${after}s and was cancelled (batch ${batch.id}).${leftText(left)}`,
      });
    }
    job.batchId = ''; // finished: nothing to cancel
    live();

    // 4. results. A result file is read twice at most; one that cannot be read is kept on
    // the gateway (not deleted), so its results can still be fetched.
    const unread = [];
    const read = async (id, name) => {
      if (!id) return [];
      let why = '';
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const res = await call('GET', `/v1/files/${encodeURIComponent(id)}/content`).catch((e) => ({ status: 0, ms: 0, text: e.message }));
        step(name, res);
        if (res.status === 200) return jsonLines(res.text);
        why = res.status ? `HTTP ${res.status}` : res.text;
        if (attempt === 0) await sleep(1000);
      }
      // Not deleted: kept with this call's key, so it can be fetched again from the page.
      job.files.delete(id);
      keptFiles.set(id, { call, name, temp });
      unread.push({ id, name, why });
      return [];
    };
    const output = await read(batch.output_file_id, 'output file');
    const errors = await read(batch.error_file_id, 'error file');
    const left = await cleanup();
    const answer = (line) => {
      const b = line.response?.body || {};
      if (b.error || line.error) return `error: ${(b.error || line.error).code || ''} ${(b.error || line.error).message || ''}`.trim();
      if (b.choices) return `${b.choices[0]?.message?.content ?? ''}${b.choices[0]?.finish_reason && b.choices[0].finish_reason !== 'stop' ? ` [${b.choices[0].finish_reason}]` : ''}`;
      if (b.data) {
        const n = b.data[0]?.embedding?.length;
        return `${n ?? '?'}-dimension vector${p.payload.dimensions && p.payload.dimensions !== n ? ` (the request asked for ${p.payload.dimensions})` : ''}`;
      }
      return JSON.stringify(b).slice(0, 200);
    };
    const byId = new Map([...output, ...errors].map((l) => [l.custom_id, l]));
    const content = prompts.map((_, i) => {
      const line = byId.get(`line-${i + 1}`);
      return `line-${i + 1} · ${line ? `HTTP ${line.response?.status_code ?? '?'} · ${answer(line)}` : 'no result'}`;
    }).join('\n');
    const facts = [batch.route, batch.billing_rate && `${batch.billing_rate} rate`, batch.guardrail_mode && `guardrail ${batch.guardrail_mode}`,
      batch.guardrail_blocked && `${batch.guardrail_blocked} blocked`, batch.guardrail_masked && `${batch.guardrail_masked} masked`].filter(Boolean).join(' · ');
    const ok = batch.status === 'completed' && !unread.length;
    const error = unread.length
      ? `the batch ${batch.status}, but ${unread.map((u) => `the ${u.name} ${u.id} (${u.why})`).join(' and ')} could not be read. It was kept on the gateway: use "Fetch again" below. ${temp
        ? 'It was made with a temporary key, which only this server holds and which is revoked when the server stops, so the file is deleted then.'
        : 'You can also fetch it yourself with GET /v1/files/<id>/content and the same API key.'}${leftText(left)}`
      : batch.status !== 'completed'
        ? `the batch ${batch.status}: ${(batch.errors?.data || []).map((e) => e.message).join('; ') || 'see the raw response'}.${leftText(left)}`
        : '';
    return result({ ...make, status: ok ? 200 : 502 }, JSON.stringify({ batch, output, errors }), {
      content: `${batch.status}${facts ? ` · ${facts}` : ''}\n${content}${ok && left ? `\n${leftText(left).trim()}` : ''}`,
      usage: batch.usage || null,
      error,
      batch: { batchStatus: batch.status, unread: unread.map((u) => ({ id: u.id, name: u.name })) },
    });
  } catch (err) {
    // A network error or timeout part-way: still cancel the batch and delete the files.
    const left = await cleanup();
    throw new Error(`batch: ${err.message}.${leftText(left)}`);
  } finally {
    if (!job.batchId && !job.files.size) activeBatches.delete(job);
    release();
  }
}

async function playground(body) {
  if (body.requestType === 'batch') return playgroundBatch(body);
  const p = await preparePlayground(body);
  lastSent.set(sentKey(p), Date.now());
  const res = await request('POST', p.url, { headers: p.headers, body: JSON.stringify(p.payload), verifyTls: p.verifyTls });
  return playgroundResult(p, res, res.text);
}

// playgroundRate: the rate limit under traffic that looks like real use, as the script's
// --rate-clients does it. N clients start evenly spread over a window, each sends 1 or 2 copies
// of the Playground's request; the send times are then replayed through the gateway's rule
// (a bucket of limit/6 requests, refilled at limit/60 a second) when the limit is known.
const RATE_MAX_REQUESTS = 150;
// lastSent: when the Playground last sent a request to a gateway's model, so a rate limit
// test can first let the limit's bucket recover from it.
const lastSent = new Map();
const sentKey = (p) => `${p.gw} ${p.modelName}`;

async function playgroundRate(body, out) {
  // Everything the form chose is checked before a key is fetched or made for the request.
  const clients = Number(body.rateClients);
  const window_ = Number(body.rateWindow ?? 10);
  const asked = String(body.rateRequests ?? 'mix');
  if (!Number.isInteger(clients) || clients < 1 || clients > 200) throw new Error('Clients must be a whole number from 1 to 200');
  if (!Number.isInteger(window_) || window_ < 0 || window_ > 120) throw new Error('Spread must be a whole number of seconds from 0 to 120');
  if (!['1', '2', 'mix'].includes(asked)) throw new Error('Requests per client must be 1, 2 or mix');
  const per = asked === 'mix' ? 0 : Number(asked); // 0: 1 or 2 at random
  if (['moderations', 'batch'].includes(body.requestType)) throw new Error('the rate limit test sends chat or embeddings requests');
  const typed = String(body.rateLimit ?? '').trim();
  if (typed && !/^[1-9]\d{0,5}$/.test(typed)) throw new Error('Limit must be a whole number of requests per minute');
  // The most the clients can send is checked before the 1-or-2 draw, so the same choice
  // is always sent or always refused.
  const most = clients * (per === 1 ? 1 : 2);
  if (most > RATE_MAX_REQUESTS) throw new Error(`${clients} clients with ${per || '1 or 2'} request(s) each can send ${most} requests; the test sends at most ${RATE_MAX_REQUESTS}`);
  const p = await preparePlayground({ ...body, stream: false });
  // As the script does: the cache is left out, so every request reaches the model and the limiter.
  p.headers['X-cb-cache'] = 'none';
  // The limit: typed, else the model's own in a sandbox config, unless the config turns
  // deployment rate limits off (then none is expected). A custom endpoint has no config.
  const limitsOff = !typed && p.limitsOff === true;
  const rpm = Number(typed) || (limitsOff ? 0 : p.rpm) || 0;
  const plan = Array.from({ length: clients }, () => per || 1 + Math.floor(Math.random() * 2));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // The page went away: stop sending (requests are billable).
  let stopped = false;
  out?.on('close', () => { stopped = true; });
  // Earlier Playground requests took from the same bucket: wait until it is full again.
  const burst = rpm ? Math.max(1, Math.floor(rpm / 6)) : 0;
  const refillMs = rpm ? Math.min(60000, (burst * 60000) / rpm) : 0;
  const waitMs = Math.max(0, (lastSent.get(sentKey(p)) || 0) + refillMs - Date.now());
  if (waitMs > 0) await sleep(waitMs);
  const started = Date.now();
  const rows = [];
  // One API key for all clients, and a connection of its own for each client (its second
  // request reuses it), as separate applications would reach the gateway.
  const Agent = (new URL(p.url).protocol === 'http:' ? http : https).Agent;
  await Promise.all(plan.map(async (count, i) => {
    await sleep(clients > 1 ? (i * window_ * 1000) / clients : 0);
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
    for (let r = 1; r <= count && !stopped; r += 1) {
      const sentAt = (Date.now() - started) / 1000;
      const row = { client: i + 1, request: r, sentAt, status: 0, ms: 0, retryAfter: '', code: '', inTokens: null };
      try {
        const res = await request('POST', p.url, { headers: p.headers, body: JSON.stringify(p.payload), verifyTls: p.verifyTls, agent });
        let json = null;
        try { json = JSON.parse(res.text); } catch { /* not JSON */ }
        Object.assign(row, {
          status: res.status, ms: res.ms, retryAfter: String(res.headers['retry-after'] ?? ''),
          code: String(json?.error?.code || json?.error?.type || ''),
          inTokens: json?.usage ? json.usage.prompt_tokens ?? json.usage.input_tokens ?? null : null,
        });
      } catch (err) {
        row.code = err.message;
        row.ms = Date.now() - started - sentAt * 1000;
      }
      rows.push(row);
      lastSent.set(sentKey(p), Date.now());
      if (r < count) await sleep(500); // a second request follows the answer after half a second
    }
    } finally {
      agent.destroy();
    }
  }));
  rows.sort((a, b) => a.sentAt - b.sentAt);
  return { rate: rateSummary(rows, { clients, window: window_, per, rpm, limitsOff }), rows, waitedMs: Math.round(waitMs), endpoint: p.url, model: p.payload.model, keySource: p.source };
}

// rateSummary: the totals, the first refusal, the refusals the bucket rule gives for these
// send times, and the verdict, by the same rules as the script's probe_clients.
function rateSummary(rows, { clients, window: window_, per, rpm, limitsOff = false }) {
  const burst = rpm ? Math.max(1, Math.floor(rpm / 6)) : 0;
  // The rule is replayed three times: as it is, with one token more and with one token less
  // at the start. The gateway sees each request a little later than it was sent and the bucket
  // is rarely exactly full, so a result between the two outer replays agrees with the limit.
  const replays = [{ cap: burst + 1, tokens: burst + 1, want: 0 }, { cap: burst, tokens: burst, want: 0 }, { cap: burst, tokens: burst > 1 ? burst - 1 : burst, want: 0 }];
  let last = 0;
  let ok = 0; let limited = 0; let good = 0; let first = null; let retryAfter = ''; let unmetered = 0;
  const other = {};
  rows.forEach((row, n) => {
    if (rpm) {
      for (const b of replays) {
        b.tokens = Math.min(b.cap, b.tokens + ((row.sentAt - last) * rpm) / 60);
        if (b.tokens >= 1) b.tokens -= 1; else b.want += 1;
      }
      last = row.sentAt;
    }
    if (row.status === 200) {
      ok += 1;
      if (!(row.inTokens > 0)) unmetered += 1;
    } else if (row.status === 429 || row.code === 'deployment_rate_limit_exceeded') {
      // A refusal; a good one is the gateway's own: HTTP 429, its error code, a numeric Retry-After.
      limited += 1;
      if (row.status === 429 && row.code === 'deployment_rate_limit_exceeded' && /^\d+$/.test(row.retryAfter)) { good += 1; retryAfter = row.retryAfter; }
      if (!first) first = { at: row.sentAt + row.ms / 1000, n: n + 1, client: row.client };
    } else other[row.status || 'failed'] = (other[row.status || 'failed'] || 0) + 1;
  });
  const [lo, expected, hi] = replays.map((b) => b.want);
  const total = rows.length;
  const each = per === 1 ? '1 request each' : per === 2 ? '2 requests each' : '1 or 2 requests each';
  const what = `${clients} clients sent ${total} requests over ${window_}s (${each})`;
  const rule = rpm ? `the limit of ${rpm} requests/min allows ${burst} at once, then ${(rpm / 60).toFixed(1)} a second` : '';
  const firstText = first ? `first 429 after ${first.at.toFixed(1)}s: request ${first.n} of ${total}, from client ${first.client}` : '';
  const others = Object.entries(other).map(([code, n]) => `${n} x ${code === 'failed' ? 'no answer' : `HTTP ${code}`}`).join(', ');
  const noLimit = limitsOff
    ? 'features.deploymentRateLimit is false in the config, so the gateway is not expected to enforce the model\'s limit: type a limit to compare with one anyway'
    : 'no limit is known for this model, so this does not show whether one is enforced: give the limit (requests per minute)';
  // How far the refusals may be from the rule's band and still agree with it (the script's rule):
  // a quarter of the band's top, at least 2.
  const tol = Math.max(2, Math.floor((hi + 3) / 4));
  let verdict = 'warn'; let message; let hint = '';
  if (limited > 0 && good < limited) {
    message = `${limited} of ${total} requests were refused, but ${limited - good} of those were not HTTP 429 deployment_rate_limit_exceeded with a numeric Retry-After header`;
    hint = 'a 429 with another error code comes from the model provider or something in front of the gateway, not from the deployment\'s limit; without Retry-After clients cannot tell how long to wait (see the list of requests)';
  } else if (others) {
    // A request that failed for another reason was neither answered nor refused by the limit.
    message = `inconclusive: of ${total} requests ${ok} were answered and ${limited} refused, but others failed (${others})`;
    hint = 'fix what makes those requests fail first (see the list of requests), then send again';
  } else if (!rpm) {
    // Nothing was predicted, so nothing is confirmed: never a pass.
    message = limited > 0
      ? `${what}, ${ok} answered and ${limited} got 429 deployment_rate_limit_exceeded (${firstText}; Retry-After ${retryAfter}s), with no limit to compare this with`
      : `no request was refused: ${what} and all were answered, with no limit to compare this with`;
    hint = noLimit;
  } else if (limited > 0 && hi > 0 && (limited > hi + tol || limited < lo - tol)) {
    // Refusals were expected, but far more or far fewer than the limit's rule gives.
    message = `the rate limit refused ${limited} of ${total} requests, where its rule gives ${lo} to ${hi} (${limited > hi ? 'more than the rule gives: the limit is enforced lower than configured' : 'fewer than the rule gives: the limit is enforced higher than configured'}): ${what}; ${rule} (${firstText})`;
    hint = 'more refusals: the gateway runs on several nodes that each hold a share of the limit, or other clients used the deployment during the test; fewer: the deployed config has a higher limit than the one shown here. Send again after a minute';
  } else if (limited > 0 && hi > 0) {
    verdict = 'pass';
    message = `rate limit enforced: ${what}, ${ok} answered and ${limited} got 429 deployment_rate_limit_exceeded (${firstText}; Retry-After ${retryAfter}s); ${rule}, which gives about ${expected} refusal(s) for this traffic (${lo} to ${hi})`;
  } else if (limited > 0) {
    message = `the rate limit refused ${limited} of ${total} requests (${firstText}), although this traffic stays within the limit: ${what}; ${rule}`;
    hint = 'the bucket was not full when the test started (earlier requests or other clients used it), or the gateway runs on several nodes that split the limit; send again after a minute';
  } else if (hi === 0) {
    verdict = 'pass';
    message = `rate limit not reached, as expected: ${what} and all were answered; ${rule}`;
  } else if (lo === 0) {
    verdict = 'pass';
    message = `rate limit not reached: ${what} and all were answered; this traffic is at the edge of the limit (${rule}, which gives 0 to ${hi} refusal(s) for it), so no refusal agrees with it`;
  } else {
    message = `all ${total} requests were answered: ${what}, and ${rule}, which should have refused about ${expected} (at least ${lo})`;
    hint = 'check that features.deploymentRateLimit is not false on the deployed gateway, that the gateway build has Keystone 2 rate limits, and that the deployed config matches the one shown here';
  }
  // Token usage is its own check: it does not change the rate limit verdict.
  const usageMissing = unmetered > 0
    ? `${unmetered} of the ${ok} answered request(s) carried no prompt token usage: the gateway meters tokens and spend from it (as in AV-153389)` : '';
  return { verdict, message, hint, usageMissing, clients, total, window: window_, ok, limited, expected: rpm ? expected : null, band: rpm ? [lo, hi] : null, rpm, burst, others, first };
}

// playgroundStream: a chat call with "stream": true. The answer goes to the page as it
// arrives (one JSON object per line: {"delta": "..."}), then the full result with the time
// to the first token, the total time and the number of chunks.
async function playgroundStream(body, out) {
  const p = await preparePlayground({ ...body, stream: true });
  if (!p.stream) throw new Error('streaming applies to chat completions');
  lastSent.set(sentKey(p), Date.now());
  const started = Date.now();
  const u = new URL(p.url);
  const lib = u.protocol === 'http:' ? http : https;
  out.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
  await new Promise((resolve) => {
    const req = lib.request(u, { method: 'POST', headers: p.headers, timeout: 300000, rejectUnauthorized: p.verifyTls }, (res) => {
      let raw = '';
      let pending = '';
      let content = '';
      let chunks = 0;
      let firstMs = null;
      let usage = null;
      let streamError = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
        if (res.statusCode >= 300) return;
        pending += chunk;
        const events = pending.split(/\r?\n\r?\n/);
        pending = events.pop();
        for (const event of events) {
          for (const line of event.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            try {
              const j = JSON.parse(data);
              if (j.error) streamError = j.error.message || JSON.stringify(j.error);
              if (j.usage) usage = j.usage;
              const delta = j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.message?.content ?? '';
              chunks += 1;
              if (delta) {
                if (firstMs === null) firstMs = Date.now() - started;
                content += delta;
                out.write(`${JSON.stringify({ delta })}\n`);
              }
            } catch { /* a partial or non-JSON line */ }
          }
        }
      });
      res.on('end', () => {
        const ms = Date.now() - started;
        const result = playgroundResult(p, { status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, ms },
          raw, res.statusCode >= 300 ? {} : { content, usage, error: streamError, stream: { firstTokenMs: firstMs, chunks } });
        out.end(`${JSON.stringify({ done: result })}\n`);
        resolve();
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out after 300s')));
    req.on('error', (err) => {
      out.end(`${JSON.stringify({ error: err.message })}\n`);
      resolve();
    });
    out.on('close', () => req.destroy()); // the page went away: stop the upstream call
    req.end(JSON.stringify(p.payload));
  });
}

// ---------- terminals on the gateway and cache nodes ----------

// A terminal runs exactly one of two commands in a pseudo-terminal (pty-bridge.py):
//   SSM: aws ssm start-session --target <instance>   (no SSH keys; needs the Session Manager plugin)
//   SSH: ssh [-i <key>] <user@host>                   (target and key from .env, or ec2-user@<public DNS>)
// The instance comes from the form or from the node's ASG. Output is kept (last 256 KB) so a
// reloaded page can catch up; every terminal is closed when the server stops.
const BRIDGE = path.join(HERE, 'pty-bridge.py');
const MAX_TERMINALS = 6;
const terminals = new Map(); // id -> { proc, title, buffer, viewers, done, exitCode }
const NODE_ROLES = {
  aigw: { label: 'AI Gateway', prefix: (env) => env.AIGW_ASG_PREFIX || 'capella-ai-gateway-', field: 'aigwInstance', sshKey: 'AIGW_SSH' },
  cb: { label: 'Couchbase node', prefix: (env) => env.DS_ASG_PREFIX || 'capella-ds-', field: 'cbInstance', sshKey: 'CB_SSH' },
};

async function nodeInstance(ctx, role, body) {
  const typed = String(body[role.field] || ctx.values[role.field] || '').trim();
  if (typed) {
    if (!OPTIONS[role.field][1].test(typed)) throw new Error(`invalid ${role.field}: ${typed}`);
    return typed;
  }
  if (ctx.deployId) {
    const asg = `${role.prefix(ctx.env)}${ctx.deployId}`;
    const ids = await aws(['autoscaling', 'describe-auto-scaling-groups', '--region', ctx.region,
      '--auto-scaling-group-names', asg, '--query', 'AutoScalingGroups[0].Instances[].InstanceId', '--output', 'text']);
    const id = ids.split(/\s+/).find((x) => /^i-[0-9a-f]{8,17}$/.test(x));
    if (!id) throw new Error(`no instance in ASG ${asg} (${ctx.region})`);
    return id;
  }
  // No config (so no deployment id): the tenant's running instances, by ASG name prefix.
  if (!/^[0-9a-fA-F-]{8,64}$/.test(ctx.tenantId)) {
    throw new Error('set the tenant (org) id, or a config file, to find the sandbox nodes');
  }
  const out = await aws(['ec2', 'describe-instances', '--region', ctx.region,
    '--filters', `Name=tag-value,Values=${ctx.tenantId}`, 'Name=instance-state-name,Values=running',
    '--query', "Reservations[].Instances[].[InstanceId, Tags[?Key=='aws:autoscaling:groupName'].Value | [0]]",
    '--output', 'text']);
  const prefix = role.prefix(ctx.env);
  const ids = out.split('\n').map((l) => l.trim().split(/\s+/)).filter(([id, asg]) => /^i-/.test(id || '') && (asg || '').startsWith(prefix)).map(([id]) => id);
  if (ids.length === 1) return ids[0];
  throw new Error(ids.length
    ? `several ${prefix}* instances for this tenant (${ids.join(', ')}); set the instance id under "Instances, URLs and threshold"`
    : `no running ${prefix}* instance for tenant ${ctx.tenantId} in ${ctx.region}`);
}

// terminalUser: the user both terminals switch to (TERMINAL_USER, default ec2-user), or ''
// when TERMINAL_USER=none keeps the login shell.
function terminalUser(ctx) {
  const u = envValue(ctx.env, ctx.sandbox, 'TERMINAL_USER') || 'ec2-user';
  if (/^none$/i.test(u)) return '';
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(u)) throw new Error(`invalid TERMINAL_USER: ${u}`);
  return u;
}

// terminalCommand: SSH when .env names an SSH target for the node (<NAME>_AIGW_SSH or
// <NAME>_CB_SSH), else SSM. Either way the shell becomes a login shell of TERMINAL_USER
// (ec2-user): SSM sessions start as ssm-user, so they run "sudo su - <user>" through
// AWS-StartInteractiveCommand; SSH does the same when it logs in as another user.
async function terminalCommand(ctx, roleName, body) {
  const role = NODE_ROLES[roleName];
  if (!role) throw new Error('node must be aigw or cb');
  const user = terminalUser(ctx);
  const target = envValue(ctx.env, ctx.sandbox, role.sshKey);
  if (target) {
    if (!/^[\w.-]+@[\w.-]+$/.test(target)) throw new Error(`invalid ${role.sshKey}: ${target}`);
    const key = envValue(ctx.env, ctx.sandbox, 'SSH_KEY');
    const args = ['ssh', '-t', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ServerAliveInterval=30'];
    if (key) args.push('-i', existingFile(key, 'SSH key'));
    args.push(target);
    const login = target.split('@')[0];
    if (user && user !== login) args.push(`sudo su - ${user}`);
    return { args, title: `${role.label} · ssh ${target}${user && user !== login ? ` → ${user}` : ''}` };
  }
  const id = await nodeInstance(ctx, role, body);
  const args = ['aws', 'ssm', 'start-session', '--region', ctx.region, '--target', id];
  if (user) {
    args.push('--document-name', 'AWS-StartInteractiveCommand',
      '--parameters', JSON.stringify({ command: [`sudo su - ${user}`] }));
  }
  return { args, title: `${role.label} · ${id} (SSM${user ? ` → ${user}` : ''})` };
}

// Pages follow all terminals over one stream (/api/terminals/events), tagged by id. A
// browser allows only six open connections per server, so one stream per terminal could
// leave no room for ordinary requests.
const termWatchers = new Set();

function termSend(t, event) {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of t.viewers) res.write(frame);
  const tagged = `data: ${JSON.stringify({ id: t.id, ...event })}\n\n`;
  for (const res of termWatchers) res.write(tagged);
}

async function openTerminal(body) {
  if ([...terminals.values()].filter((t) => !t.done).length >= MAX_TERMINALS) {
    throw new Error(`at most ${MAX_TERMINALS} terminals; close one first`);
  }
  needNodeAccess(body, 'a terminal');
  const ctx = sandboxContext(body);
  const { args, title } = await terminalCommand(ctx, body.node, body);
  const rows = Math.min(Math.max(parseInt(body.rows, 10) || 30, 5), 300);
  const cols = Math.min(Math.max(parseInt(body.cols, 10) || 100, 20), 500);
  const proc = spawn('python3', [BRIDGE, String(rows), String(cols), '--', ...args], {
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  const id = `t${Date.now().toString(36)}${proc.pid}`;
  const t = { id, proc, title, sandbox: ctx.sandbox, node: body.node, buffer: [], size: 0, viewers: new Set(), done: false, exitCode: null };
  terminals.set(id, t);
  const onData = (chunk) => {
    t.buffer.push(chunk);
    t.size += chunk.length;
    while (t.size > 256 * 1024 && t.buffer.length > 1) t.size -= t.buffer.shift().length;
    termSend(t, { type: 'data', data: chunk.toString('base64') });
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('close', (code) => {
    t.done = true;
    t.exitCode = code;
    termSend(t, { type: 'exit', code });
  });
  return { id, title };
}

function closeTerminal(t) {
  if (!t.done) t.proc.stdin.end(); // the bridge hangs up the session
  terminals.delete(t.id);
}

// ---------- raw config ----------

// redact: private keys and password/token/secret fields are replaced, also when the PEM is
// base64-encoded. Certificates, which are public, are kept.
function redact(value, key = '') {
  if (Array.isArray(value)) return value.map((v) => redact(v));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  }
  if (typeof value !== 'string') return value;
  if (/password|passwd|token$|secret$|privateKey/i.test(key) && value) return '<redacted>';
  let decoded = '';
  if (value.length > 100 && /^[A-Za-z0-9+/=\s]+$/.test(value)) decoded = Buffer.from(value, 'base64').toString('utf8');
  if (/PRIVATE KEY/.test(value) || /PRIVATE KEY/.test(decoded)) return '<redacted: private key>';
  return value;
}

// ---------- runs ----------

function existingFile(value, label) {
  const p = path.resolve(expandHome(String(value).trim()));
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw new Error(`${label} not found: ${value}`);
  return p;
}

// buildArgs turns the form into doctor arguments, rejecting anything unexpected.
function buildArgs(body) {
  if (!body.config) throw new Error('no config file yet: download it from Fleet Manager, then set the Config file field and Save to .env');
  // Installing a gateway build is the one change the UI makes: the page asks first, and
  // the script then runs with --fix --yes. Everything else is dry-run or check.
  const build = body.installBuild && typeof body.installBuild === 'object' ? body.installBuild : null;
  if (build) needNodeAccess(body, 'installing a build');
  else if (body.inferenceOnly !== true) needNodeAccess(body, 'an infrastructure check (choose Models only)');
  if (!['dry-run', 'check'].includes(body.mode)) throw new Error('mode must be dry-run or check');
  const mode = build && build.install === true ? 'fix' : body.mode;
  const args = ['--config', existingFile(body.config, 'config'), `--${mode}`, '--verbose'];
  const clients = body.probeRateLimit === true && String(body.rateClients ?? '').trim() !== '';
  for (const [field, [flag, pattern]] of Object.entries(OPTIONS)) {
    const value = String(body[field] ?? '').trim();
    if (!value) continue;
    if (/^rate/.test(field) && !clients) continue; // the burst pattern takes none of them
    if (!pattern.test(value)) throw new Error(`invalid ${field}: ${value}`);
    args.push(flag, value);
  }
  if (build) {
    const url = String(build.url || '').trim();
    const bucket = String(build.bucket || '').trim();
    if (!/^https:\/\/[A-Za-z0-9._:/~%+-]+$/.test(url)) throw new Error('enter the build URL, e.g. https://latestbuilds.service.couchbase.com/builds/latestbuilds/ai-gateway/1.2.1/11/');
    if (bucket && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error(`invalid S3 bucket name: ${bucket}`);
    args.push('--install-build', url, '--build-arch', build.arch === 'amd64' ? 'amd64' : 'arm64');
    if (bucket) args.push('--build-bucket', bucket);
    if (mode === 'fix') args.push('--yes');
    return args; // only the build is handled: no model probes, no API key
  }
  for (const [field, flag] of Object.entries(FLAGS)) {
    if (body[field] === true) args.push(flag);
  }
  if (body.apiKeyFile) args.push('--api-key-file', existingFile(body.apiKeyFile, 'API key file'));
  return args;
}

function viewers(sandbox) {
  if (!watchers.has(sandbox)) watchers.set(sandbox, new Set());
  return watchers.get(sandbox);
}

// record stores an event on the run, keeps the PASS/WARN/FAIL counts for the sandbox
// list, and sends it to everyone watching the sandbox.
function record(run, event) {
  run.events.push(event);
  fs.appendFileSync(run.file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  if (event.type === 'line') {
    if (/^== Summary ==/.test(event.text)) run.inSummary = true; // the summary repeats the checks
    const m = !run.inSummary && event.text.match(/^ {3}(PASS|WARN|FAIL) /);
    if (m) run.counts[m[1].toLowerCase()] += 1;
    const gw = event.text.match(/^ {3}PASS gateway: AI Gateway (.+)$/);
    if (gw) run.gateway = gw[1].trim();
  }
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of viewers(run.sandbox)) res.write(frame);
}

// pipeLines forwards a child stream one line at a time.
function pipeLines(run, stream, name) {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    const parts = (pending + chunk).split('\n');
    pending = parts.pop();
    for (const text of parts) record(run, { type: 'line', stream: name, text });
  });
  stream.on('end', () => {
    if (pending) record(run, { type: 'line', stream: name, text: pending });
  });
}

function startRun(body) {
  const sandbox = typeof body.sandbox === 'string' && body.sandbox ? body.sandbox : CUSTOM;
  if (runs.get(sandbox)?.done === false) {
    throw Object.assign(new Error(`${sandbox} is already running`), { status: 409 });
  }
  const args = buildArgs(body);
  const fileEnv = readEnv();
  const env = { ...process.env };
  for (const s of SECRETS) delete env[s];
  // Secrets reach the doctor only through its environment: typed in the form, else .env.
  const apiKey = (typeof body.apiKey === 'string' && body.apiKey.trim()) ||
    (body.keySource === 'paste' ? envValue(fileEnv, sandbox, 'AIGW_API_KEY') : '');
  if (apiKey) env.AIGW_API_KEY = apiKey;
  const cpPassword = (typeof body.cpPassword === 'string' && body.cpPassword) ||
    (body.cpUser ? envValue(fileEnv, sandbox, 'CP_PASSWORD') : '');
  if (cpPassword) env.CP_PASSWORD = cpPassword;
  // A session JWT for the control plane (SSO logins), used in place of the password login.
  delete env.CP_JWT;
  if (typeof body.cpJwt === 'string' && /^(Bearer\s+)?[\w-]+\.[\w-]+\.[\w-]+$/.test(body.cpJwt.trim())) env.CP_JWT = body.cpJwt.trim();

  // detached: the doctor gets its own process group, so Cancel can interrupt it
  // like Ctrl-C and its exit trap still deletes a temporary API key.
  const child = spawn('bash', [SCRIPT, ...args], { detached: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const startedAt = Date.now();
  const id = `${new Date(startedAt).toISOString().replace(/[:.]/g, '-')}-${child.pid}`;
  fs.mkdirSync(historyDir(sandbox), { recursive: true, mode: 0o700 });
  const run = {
    id, sandbox, child, events: [], done: false, inSummary: false, file: path.join(historyDir(sandbox), `${id}.jsonl`),
    counts: { pass: 0, warn: 0, fail: 0 }, startedAt, endedAt: null, exit: null,
  };
  runs.set(sandbox, run);
  record(run, { type: 'start', id, sandbox, args: ['aigw-doctor.sh', ...args], startedAt });
  pipeLines(run, child.stdout, 'out');
  pipeLines(run, child.stderr, 'err');
  child.on('error', (err) => record(run, { type: 'line', stream: 'err', text: `failed to start: ${err.message}` }));
  child.on('close', (code, signal) => {
    run.done = true;
    run.endedAt = Date.now();
    run.exit = { code, signal };
    record(run, { type: 'exit', code, signal, endedAt: run.endedAt });
    if (!history.has(sandbox)) history.set(sandbox, []);
    history.get(sandbox).unshift(summarize(id, run.events));
    prune(sandbox);
  });
}

// runSummary: the sandbox's live run, else its newest finished run.
function runSummary(sandbox) {
  const run = runs.get(sandbox);
  // The gateway version is the newest one any recent run reported.
  const gateway = run?.gateway || (history.get(sandbox) || []).find((h) => h.gateway)?.gateway || '';
  if (run) return { running: !run.done, counts: run.counts, startedAt: run.startedAt, endedAt: run.endedAt, exit: run.exit, gateway };
  const last = history.get(sandbox)?.[0];
  return last ? { running: false, ...last, gateway } : null;
}

// runList: the sandbox's runs, newest first, including a live one.
function runList(sandbox) {
  const run = runs.get(sandbox);
  const list = history.get(sandbox) || [];
  if (run && !run.done) return [{ id: run.id, running: true, startedAt: run.startedAt, counts: run.counts }, ...list];
  return list;
}

// ---------- HTTP ----------

function readJson(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(new Error('request too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
  });
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  // Reject other Host headers (DNS rebinding) and non-JSON posts (cross-site forms).
  const host = req.headers.host || '';
  if (host !== `${HOST}:${PORT}` && host !== `localhost:${PORT}`) return send(res, 403, { error: 'forbidden host' });
  if (req.method === 'POST' && !String(req.headers['content-type']).startsWith('application/json')) {
    return send(res, 415, { error: 'expected application/json' });
  }
  const url = new URL(req.url, `http://${host}`);

  if (req.method === 'GET' && STATIC[url.pathname]) {
    const [file, type] = STATIC[url.pathname];
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    return fs.createReadStream(path.join(PUBLIC_DIR, file)).pipe(res);
  }

  if (req.method === 'GET' && url.pathname === '/api/sandboxes') {
    const list = sandboxList(readEnv()).map((s) => ({ ...s, run: runSummary(s.name) }));
    return send(res, 200, {
      envFile: ENV_FILE,
      envFound: fs.existsSync(ENV_FILE),
      historyDir: HISTORY_DIR,
      // Domain of the sandboxes' Fleet Managers (fm.<sandbox>.<domain>), if set in .env.
      sandboxDomain: /^[\w.-]+$/.test(readEnv().SANDBOX_DOMAIN || '') ? readEnv().SANDBOX_DOMAIN : '',
      environments: environmentList(readEnv()),
      sandboxes: list,
      custom: { run: runSummary(CUSTOM) },
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/links') {
    try {
      return send(res, 200, await sandboxLinks(await readJson(req)));
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/sandboxes/delete') {
    try {
      return send(res, 200, deleteSandbox(await readJson(req)));
    } catch (err) {
      return send(res, err.status || 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/sandboxes/save') {
    try {
      return send(res, 200, saveSettings(await readJson(req)));
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/environments/save') {
    try {
      return send(res, 200, saveEnvironment(await readJson(req)));
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/find') {
    try {
      return send(res, 200, await findAll(await readJson(req)));
    } catch (err) {
      return send(res, err.status || 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/sandboxes') {
    try {
      const body = await readJson(req, MAX_CONFIG_BODY);
      return send(res, 200, body.from ? await addFetchedSandbox(body) : addSandbox(body));
    } catch (err) {
      return send(res, err.status || 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/config/refresh') {
    try {
      return send(res, 200, await refreshConfig(await readJson(req)));
    } catch (err) {
      return send(res, err.status || 400, { error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/config') {
    // The config typed in the form, else the selected sandbox's config from .env.
    const sandbox = url.searchParams.get('sandbox') || '';
    const typed = url.searchParams.get('path') || '';
    const fromEnv = sandboxList(readEnv()).find((s) => s.name === sandbox)?.values.config || '';
    try {
      if (!typed && !fromEnv) throw new Error('no config file yet: download it from Fleet Manager, then set the Config file field and Save to .env');
      const file = existingFile(typed || fromEnv, 'config');
      if (!file.endsWith('.json')) throw new Error('config must be a .json file');
      return send(res, 200, configSummary(file));
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/config/raw') {
    const sandbox = url.searchParams.get('sandbox') || '';
    const typed = url.searchParams.get('path') || '';
    const fromEnv = sandboxList(readEnv()).find((s) => s.name === sandbox)?.values.config || '';
    try {
      if (!typed && !fromEnv) throw new Error('no config file yet: download it from Fleet Manager, then set the Config file field and Save to .env');
      const file = existingFile(typed || fromEnv, 'config');
      if (!file.endsWith('.json')) throw new Error('config must be a .json file');
      const json = redact(JSON.parse(fs.readFileSync(file, 'utf8')));
      return send(res, 200, { file, text: JSON.stringify(json, null, 2) });
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/console') {
    try {
      const body = await readJson(req);
      needNodeAccess(body, 'the Couchbase console');
      const ctx = sandboxContext(body);
      const info = await consoleInfo(ctx);
      // The password is returned only when asked for, for the clipboard; it is not kept.
      const creds = body.withPassword || body.withUser ? await consoleCredentials(ctx) : null;
      return send(res, 200, { ...info, username: creds?.username, password: body.withPassword ? creds?.password : undefined });
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/terminals') {
    const list = [...terminals.values()].map((t) => ({ id: t.id, title: t.title, sandbox: t.sandbox, node: t.node, done: t.done }));
    return send(res, 200, { terminals: list });
  }

  if (req.method === 'POST' && url.pathname === '/api/terminals') {
    try {
      return send(res, 200, await openTerminal(await readJson(req)));
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/terminals/events') {
    // Every terminal: replay its output so far, then follow all of them.
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    for (const t of terminals.values()) {
      if (t.buffer.length) res.write(`data: ${JSON.stringify({ id: t.id, type: 'data', data: Buffer.concat(t.buffer).toString('base64') })}\n\n`);
      if (t.done) res.write(`data: ${JSON.stringify({ id: t.id, type: 'exit', code: t.exitCode })}\n\n`);
    }
    termWatchers.add(res);
    req.on('close', () => termWatchers.delete(res));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/terminals/stream') {
    const t = terminals.get(url.searchParams.get('id') || '');
    if (!t) return send(res, 404, { error: 'no such terminal' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    if (t.buffer.length) res.write(`data: ${JSON.stringify({ type: 'data', data: Buffer.concat(t.buffer).toString('base64') })}\n\n`);
    if (t.done) res.write(`data: ${JSON.stringify({ type: 'exit', code: t.exitCode })}\n\n`);
    t.viewers.add(res);
    req.on('close', () => t.viewers.delete(res));
    return;
  }

  if (req.method === 'POST' && /^\/api\/terminals\/(input|resize|close)$/.test(url.pathname)) {
    const body = await readJson(req).catch(() => ({}));
    const t = terminals.get(body.id || '');
    if (!t) return send(res, 404, { error: 'no such terminal' });
    const action = url.pathname.split('/').pop();
    if (action === 'close') closeTerminal(t);
    else if (t.done) return send(res, 409, { error: 'the session has ended' });
    else if (action === 'input' && typeof body.data === 'string') t.proc.stdin.write(Buffer.from(body.data, 'utf8'));
    else if (action === 'resize') {
      const rows = Math.min(Math.max(parseInt(body.rows, 10) || 0, 5), 300);
      const cols = Math.min(Math.max(parseInt(body.cols, 10) || 0, 20), 500);
      t.proc.stdio[3].write(`${rows} ${cols}\n`);
    }
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/info') {
    // The gateway's version from GET /v1/info, with the playground's URL and API key.
    try {
      const body = await readJson(req);
      const ctx = sandboxContext(body);
      const gw = gatewayUrl(ctx, body);
      const { key } = await playgroundKey(ctx, body, gw);
      const r = await request('GET', `${gw}/v1/info`, { headers: { Authorization: `Bearer ${key}` }, timeout: 30000 });
      const info = JSON.parse(r.text || '{}');
      if (r.status !== 200) throw new Error(`/v1/info returned HTTP ${r.status}: ${info.error?.message || info.message || ''}`);
      const models = (info.models || []).map((m) => ({ name: m.model_name, status: m.status, reachable: m.server_reachable }));
      return send(res, 200, { gateway: gw, version: info.version || '', buildTime: info.build_time || '', commit: info.commit_hash || '', models });
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/keys') {
    return send(res, 200, { dir: keysDir(), keys: savedKeys() });
  }

  if (req.method === 'POST' && url.pathname === '/api/keys/forget') {
    try {
      return send(res, 200, forgetKey((await readJson(req)).name));
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && (url.pathname === '/api/cp/apikey' || url.pathname === '/api/cp/apikey/delete')) {
    try {
      const body = await readJson(req);
      return send(res, 200, url.pathname.endsWith('/delete') ? await cpDeleteKey(body) : await cpCreateKey(body));
    } catch (err) {
      return send(res, 400, { error: /certificate/i.test(err.message)
        ? `${err.message} (untick "Verify TLS certificate" for a sandbox control plane)` : err.message });
    }
  }

  if (req.method === 'POST' && (url.pathname === '/api/cp/deploy/options' || url.pathname === '/api/cp/deploy')) {
    try {
      const body = await readJson(req);
      return send(res, 200, url.pathname.endsWith('/options') ? await cpDeployOptions(body) : await cpDeploy(body));
    } catch (err) {
      return send(res, 400, { error: /certificate/i.test(err.message)
        ? `${err.message} (untick "Verify TLS certificate" for a sandbox control plane)` : err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/custom/connect') {
    try {
      return send(res, 200, await customConnect(await readJson(req)));
    } catch (err) {
      return send(res, 400, { error: err.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || /certificate/i.test(err.message)
        ? `${err.message} (untick "Verify TLS certificate" for a self-signed gateway)` : err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/custom/detect-cache') {
    try {
      return send(res, 200, await detectCache(await readJson(req)));
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/playground/stream') {
    try {
      return await playgroundStream(await readJson(req), res);
    } catch (err) {
      if (res.headersSent) return res.end(`${JSON.stringify({ error: err.message })}\n`);
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/playground/file') {
    try {
      return send(res, 200, await fetchKeptFile(await readJson(req)));
    } catch (err) {
      return send(res, err.status || 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/playground/rate') {
    try {
      return send(res, 200, await playgroundRate(await readJson(req), res));
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/playground') {
    try {
      return send(res, 200, await playground(await readJson(req)));
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/runs') {
    return send(res, 200, { runs: runList(url.searchParams.get('sandbox') || CUSTOM) });
  }

  if (req.method === 'POST' && url.pathname === '/api/run') {
    try {
      startRun(await readJson(req));
      return send(res, 200, { ok: true });
    } catch (err) {
      return send(res, err.status || 400, { error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/stream') {
    const sandbox = url.searchParams.get('sandbox') || CUSTOM;
    const runId = url.searchParams.get('run');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    const write = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    const live = runs.get(sandbox);
    if (runId && runId !== live?.id) {
      // An earlier run: replay it from disk and end the stream.
      const file = path.join(historyDir(sandbox), `${path.basename(runId)}.jsonl`);
      for (const event of fs.existsSync(file) ? readEvents(file) : [{ type: 'idle' }]) write(event);
      write({ type: 'end' });
      return res.end();
    }
    // The latest run: replay it, then follow it and any later runs of the sandbox.
    if (live) live.events.forEach(write);
    else {
      const last = history.get(sandbox)?.[0];
      const file = last && path.join(historyDir(sandbox), `${last.id}.jsonl`);
      (file && fs.existsSync(file) ? readEvents(file) : [{ type: 'idle' }]).forEach(write);
    }
    viewers(sandbox).add(res);
    req.on('close', () => viewers(sandbox).delete(res));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/cancel') {
    const body = await readJson(req).catch(() => ({}));
    const run = runs.get(body.sandbox || CUSTOM);
    if (!run || run.done) return send(res, 409, { error: 'nothing is running' });
    process.kill(-run.child.pid, 'SIGINT');
    return send(res, 200, { ok: true });
  }

  send(res, 404, { error: 'not found' });
});

if (!fs.existsSync(SCRIPT)) {
  console.error(`doctor script not found: ${SCRIPT}`);
  process.exit(1);
}
// First start: create .env from .env.example (only for the default location), so the UI
// opens with the documented settings to fill in.
const ENV_EXAMPLE = path.join(HERE, '.env.example');
if (!process.env.ENV_FILE && !fs.existsSync(ENV_FILE) && fs.existsSync(ENV_EXAMPLE)) {
  fs.copyFileSync(ENV_EXAMPLE, ENV_FILE, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(ENV_FILE, 0o600);
  console.log(`created ${ENV_FILE} from .env.example; edit it to add your sandboxes`);
}

fs.mkdirSync(HISTORY_DIR, { recursive: true, mode: 0o700 });
loadHistory();
// On the way out: cancel and delete what playground batches still own on a gateway, while
// their keys still work, then delete the playground's temporary API keys.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (stopping) process.exit(1); // a second signal: do not wait for the cleanup
    for (const t of terminals.values()) closeTerminal(t);
    await drainBatches();
    await deletePlayKeys();
    process.exit(0);
  });
}

// openBrowser: show the UI in the default browser once it is listening (on whichever port
// it got). NO_OPEN=1 turns this off, e.g. on a remote machine or in scripts.
function openBrowser(url) {
  if (/^(1|true|yes)$/i.test(process.env.NO_OPEN || '')) return;
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => console.log(`open ${url} in your browser`));
  child.unref();
}

// listen: start on FIRST_PORT, or the next free port when it is taken (another copy of the
// UI, say). The Host header check follows PORT, so it accepts only the port in use.
function listen(port) {
  PORT = port;
  // Each attempt has its own handlers, and each removes the other, so a failed attempt
  // leaves nothing behind for the next one.
  const onListening = () => {
    server.removeListener('error', onError);
    console.log(`AI Gateway doctor UI: http://${HOST}:${PORT}`);
    console.log(fs.existsSync(ENV_FILE) ? `settings: ${ENV_FILE}` : `no ${ENV_FILE}; set ENV_FILE or create it`);
    openBrowser(`http://${HOST}:${PORT}/`);
  };
  const onError = (err) => {
    server.removeListener('listening', onListening);
    if (err.code === 'EADDRINUSE' && port < FIRST_PORT + PORT_TRIES - 1) {
      console.log(`port ${port} is in use; trying ${port + 1}`);
      listen(port + 1);
    } else {
      console.error(err.code === 'EADDRINUSE'
        ? `ports ${FIRST_PORT}-${port} are all in use; set PORT to a free one`
        : `cannot listen on ${HOST}:${port}: ${err.message}`);
      process.exit(1);
    }
  };
  server.once('listening', onListening);
  server.once('error', onError);
  server.listen(port, HOST);
}
listen(FIRST_PORT);
