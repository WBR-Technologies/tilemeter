#!/usr/bin/env node
/**
 * Tilemeter: a local dashboard for the AI coding plans on this Mac.
 *
 * It reads the sign-ins that Claude Code, Codex, OpenCode and Antigravity
 * already keep on this machine, asks each provider for current usage, and
 * serves the numbers to index.html. Sign-in tokens stay inside this process;
 * the API only ever returns usage figures.
 *
 * No packages are needed. Start it with:  node server.mjs
 */
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const VERSION = '1.0.0';
const DIR = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 47470;
const USER_AGENT = `tilemeter/${VERSION}`;
const ICONS = new Set(['tilemeter.svg', 'claude.png', 'codex.png', 'opencode.png', 'antigravity.png']);
const FONTS = new Set(['bricolage-400.woff2', 'bricolage-600.woff2', 'bricolage-800.woff2']);
const MINUTE = 60_000;

/** A failure that can be explained to the user. `status` drives what the card shows. */
class SourceError extends Error {
  constructor(status, message, hint = null) {
    super(message);
    this.name = 'SourceError';
    this.status = status;
    this.hint = hint;
  }
}

/* Small helpers ---------------------------------------------------------------- */

const readJSON = async (path) => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
};

const exec = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout.trim()),
    );
  });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const round1 = (value) => Math.round(value * 10) / 10;

const toISO = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** GET a JSON document. Network failures become a SourceError with a readable message. */
async function getJSON(url, headers = {}, timeoutMs = 20_000) {
  let response;
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = error.cause?.code ?? error.name;
    throw new SourceError('unavailable', `Couldn't reach ${new URL(url).host} (${reason}).`);
  }
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, ok: response.ok, body };
}

/** Expiry of a JWT in milliseconds since the epoch, or null when it can't be read. */
function jwtExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** One usage window, in the shape every card understands. */
function makeMeter({ id, label, window, usedPct, limited = false, resetsAt = null }) {
  const used = round1(clamp(Number(usedPct) || 0, 0, 100));
  return { id, label, window, usedPct: used, limited: limited || used >= 100, resetsAt: toISO(resetsAt) };
}

/* Claude Code ------------------------------------------------------------------ */

const claude = {
  id: 'claude',
  name: 'Claude Code',
  // Anthropic allows only a few usage requests per account per few minutes.
  minIntervalMs: 5 * MINUTE,

  async load() {
    const config = (await readJSON(join(HOME, '.claude.json'))) ?? {};

    let token = null;
    try {
      const raw = await exec('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w']);
      token = JSON.parse(raw).claudeAiOauth ?? null;
    } catch {
      token = null;
    }
    if (!token?.accessToken) {
      throw new SourceError('signed-out', 'Claude Code is not signed in on this Mac.');
    }

    const stored = config.cachedUsageUtilization ?? null;
    const accountMatches = !stored?.accountUuid || !token.accountUuid || stored.accountUuid === token.accountUuid;
    const plan = token.subscriptionType ?? config.oauthAccount?.subscriptionType ?? null;

    // Claude Code saves its last usage reading to disk. It stands in whenever a live
    // reading can't be taken, and the card says so.
    const fromDisk = (warning = null) => {
      if (!accountMatches || !stored?.utilization?.five_hour) return null;
      return {
        ...this.parse(stored.utilization, plan),
        warning,
        source: { mode: 'stored', fetchedAt: toISO(stored.fetchedAtMs) },
      };
    };

    if (token.expiresAt && Date.now() >= token.expiresAt) {
      const saved = fromDisk({
        message: "Claude Code's sign-in needs a refresh, so this is the last saved reading.",
        hint: 'Open Claude Code and run /usage, then press Refresh.',
      });
      if (saved) return saved;
      throw new SourceError('expired', "Claude Code's sign-in needs a refresh.", 'Open Claude Code and run /usage, then press Refresh.');
    }

    const response = await getJSON('https://api.anthropic.com/api/oauth/usage', {
      Authorization: `Bearer ${token.accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
    });
    if (response.status === 401 || response.status === 403) {
      throw new SourceError('signed-out', 'Anthropic no longer accepts the Claude Code sign-in.', 'Sign in to Claude Code again, then press Refresh.');
    }
    if (response.status === 429) {
      const saved = fromDisk();
      if (saved) return saved;
      throw new SourceError('unavailable', 'Anthropic is limiting usage requests right now. Try again in a few minutes.');
    }
    if (!response.ok || !response.body?.five_hour) {
      throw new SourceError('unavailable', `Anthropic answered with an unexpected response (HTTP ${response.status}).`);
    }
    return { ...this.parse(response.body, plan), warning: null, source: { mode: 'live', fetchedAt: new Date().toISOString() } };
  },

  parse(usage, plan) {
    const meters = [];
    const add = (key, label, window) => {
      const item = usage?.[key];
      if (typeof item?.utilization !== 'number') return;
      meters.push(
        makeMeter({
          id: key,
          label,
          window,
          usedPct: item.utilization_precise ?? item.utilization,
          limited: item.locked_reason != null,
          resetsAt: item.resets_at,
        }),
      );
    };
    add('five_hour', '5-hour window', '5h');
    add('seven_day', 'Weekly limit', 'weekly');
    add('seven_day_oauth_apps', 'Weekly limit, connected apps', 'weekly');

    const notes = [];
    const rows = (usage?.seven_day_breakdown?.rows ?? []).filter((row) => row.percent > 0);
    if (rows.length > 1) {
      notes.push(`Weekly usage by app: ${rows.map((row) => `${row.display_name} ${Math.round(row.percent)}%`).join(', ')}.`);
    }
    const extra = usage?.extra_usage;
    if (extra?.is_enabled && typeof extra.utilization === 'number') {
      notes.push(`Extra usage credits: ${Math.round(extra.utilization)}% of the monthly limit used.`);
    }
    return { plan: plan ? `${capitalize(plan)} plan` : null, meters, notes };
  },
};

/* Codex ------------------------------------------------------------------------ */

const codex = {
  id: 'codex',
  name: 'Codex',
  minIntervalMs: MINUTE,

  async load() {
    const auth = await readJSON(join(HOME, '.codex', 'auth.json'));
    const tokens = auth?.tokens;
    if (auth?.auth_mode !== 'chatgpt' || !tokens?.access_token) {
      throw new SourceError(
        'signed-out',
        auth?.OPENAI_API_KEY ? 'Codex is signed in with an API key, which has no plan limits.' : 'Codex is not signed in with a ChatGPT plan on this Mac.',
      );
    }
    const expiresAt = jwtExpiry(tokens.access_token);
    if (expiresAt && Date.now() >= expiresAt) {
      throw new SourceError('expired', "Codex's sign-in needs a refresh.", 'Open Codex and run /status, then press Refresh.');
    }

    const headers = { Authorization: `Bearer ${tokens.access_token}` };
    if (tokens.account_id) headers['ChatGPT-Account-ID'] = tokens.account_id;
    const response = await getJSON('https://chatgpt.com/backend-api/wham/usage', headers);
    if (response.status === 401 || response.status === 403) {
      throw new SourceError('signed-out', 'OpenAI no longer accepts the Codex sign-in.', 'Sign in to Codex again, then press Refresh.');
    }
    const limits = response.body?.rate_limit;
    if (!response.ok || !limits) {
      throw new SourceError('unavailable', `OpenAI answered with an unexpected response (HTTP ${response.status}).`);
    }

    const meters = [];
    const addWindow = (id, item) => {
      if (typeof item?.used_percent !== 'number') return;
      meters.push(
        makeMeter({
          id,
          label: windowLabel(item.limit_window_seconds),
          window: windowKind(item.limit_window_seconds),
          usedPct: item.used_percent,
          resetsAt: typeof item.reset_at === 'number' ? item.reset_at * 1000 : null,
        }),
      );
    };
    addWindow('primary', limits.primary_window);
    addWindow('secondary', limits.secondary_window);
    for (const [key, item] of Object.entries(response.body.additional_rate_limits ?? {})) {
      if (item && typeof item === 'object') addWindow(key, item);
    }

    const notes = [];
    const credits = response.body.credits;
    if (credits?.has_credits && credits.balance != null) notes.push(`Credit balance: ${credits.balance}`);
    for (const [model, state] of Object.entries(response.body.model_usage ?? {})) {
      if (state?.available === false) notes.push(`${model} is paused until ${formatTime(state.available_at)}.`);
      if (notes.length >= 2) break;
    }

    const type = response.body.plan_type;
    return {
      plan: type ? `ChatGPT ${capitalize(type)}` : null,
      meters,
      notes,
      warning: null,
      source: { mode: 'live', fetchedAt: new Date().toISOString() },
    };
  },
};

function windowKind(seconds) {
  if (seconds === 18_000) return '5h';
  if (seconds === 604_800) return 'weekly';
  return 'other';
}

function windowLabel(seconds) {
  if (seconds === 18_000) return '5-hour window';
  if (seconds === 604_800) return 'Weekly limit';
  if (typeof seconds === 'number') return `${seconds % 86_400 === 0 ? `${seconds / 86_400}-day` : `${seconds / 3_600}-hour`} window`;
  return 'Usage window';
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'later';
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/* OpenCode --------------------------------------------------------------------- */

const opencode = {
  id: 'opencode',
  name: 'OpenCode',
  minIntervalMs: MINUTE,

  async load() {
    const auth = await readJSON(join(HOME, '.local', 'share', 'opencode', 'auth.json'));
    const key = auth?.['opencode-go']?.key;
    if (!key) {
      throw new SourceError('signed-out', 'OpenCode is not signed in to OpenCode Go on this Mac.');
    }

    const response = await getJSON('https://opencode.ai/zen/go/v1/usage', { Authorization: `Bearer ${key}` });
    if (response.status === 401 || response.status === 403) {
      throw new SourceError('signed-out', 'OpenCode Go no longer accepts the saved sign-in.', 'In OpenCode, run /connect and choose OpenCode Go again.');
    }
    const usage = response.body?.usage;
    if (!response.ok || !usage) {
      throw new SourceError('unavailable', `OpenCode answered with an unexpected response (HTTP ${response.status}).`);
    }

    const labels = { rolling: ['Rolling window', 'rolling'], weekly: ['Weekly limit', 'weekly'], monthly: ['Monthly limit', 'monthly'] };
    const meters = [];
    for (const [name, [label, window]] of Object.entries(labels)) {
      const item = usage[name];
      if (typeof item?.percent !== 'number') continue;
      meters.push(makeMeter({ id: name, label, window, usedPct: item.percent, limited: item.status === 'rate-limited', resetsAt: item.resetsAt }));
    }
    if (meters.length === 0) {
      throw new SourceError('unavailable', 'OpenCode did not return any usage windows.');
    }
    return { plan: 'Go plan', meters, notes: [], warning: null, source: { mode: 'live', fetchedAt: new Date().toISOString() } };
  },
};

/* Antigravity ------------------------------------------------------------------ */

const ANTIGRAVITY_APP = '/Applications/Antigravity.app';
const ANTIGRAVITY = {
  binary: join(ANTIGRAVITY_APP, 'Contents', 'Resources', 'bin', 'language_server'),
  plist: join(ANTIGRAVITY_APP, 'Contents', 'Info.plist'),
  daemonDir: join(HOME, '.gemini', 'antigravity', 'daemon'),
};

/** Engines this process started, so they can be stopped when the dashboard stops. */
const startedEngines = new Set();
/** Only one temporary engine is started at a time. */
let engineTurn = Promise.resolve();

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, HOST, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

/** A running Antigravity engine records its port and access token in the daemon folder. */
async function findRunningEngine() {
  let files = [];
  try {
    files = await readdir(ANTIGRAVITY.daemonDir);
  } catch {
    return null;
  }
  for (const file of files.filter((name) => /^hub_\d+\.json$/.test(name))) {
    const info = await readJSON(join(ANTIGRAVITY.daemonDir, file));
    if (!info?.httpPort || !info.csrfToken) continue;
    if (info.pid && !isAlive(info.pid)) continue;
    return info;
  }
  return null;
}

/** Talk to an Antigravity engine over its local port. */
function engineClient(port, csrfToken) {
  return async function call(method, timeoutMs = 40_000) {
    let response;
    try {
      response = await fetch(`http://${HOST}:${port}/exa.language_server_pb.LanguageServerService/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrfToken },
        body: '{}',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new SourceError('unavailable', `Antigravity's engine did not answer (${error.name}).`);
    }
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} failed (HTTP ${response.status})`);
    return JSON.parse(text);
  };
}

/** Start Antigravity's engine the same way the app does, use it once, then stop it. */
async function withTemporaryEngine(run) {
  const version = await exec('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', ANTIGRAVITY.plist]).catch(() => '0.0.0');
  const port = await freePort();
  const csrfToken = randomUUID().replaceAll('-', '');
  const engine = spawn(
    ANTIGRAVITY.binary,
    [
      '--standalone',
      '--override_ide_name', 'antigravity',
      '--subclient_type', 'hub',
      '--override_ide_version', version,
      '--override_user_agent_name', 'antigravity',
      '--http_server_port', String(port),
      '--csrf_token', csrfToken,
      '--app_data_dir', 'antigravity',
      '--api_server_url', 'https://generativelanguage.googleapis.com',
      '--cloud_code_endpoint', 'https://daily-cloudcode-pa.googleapis.com',
      '--workspace_id', randomUUID(),
      '--exit_on_stdin_close',
    ],
    { stdio: ['pipe', 'ignore', 'ignore'] },
  );
  startedEngines.add(engine);
  engine.once('exit', () => startedEngines.delete(engine));

  try {
    const deadline = Date.now() + 30_000;
    while (true) {
      if (engine.exitCode !== null) throw new SourceError('unavailable', "Antigravity's engine stopped before it was ready.");
      if (await canConnect(port)) break;
      if (Date.now() > deadline) throw new SourceError('unavailable', "Antigravity's engine did not start in time.");
      await sleep(150);
    }
    return await run(engineClient(port, csrfToken));
  } finally {
    // Closing stdin is the engine's own signal to shut down cleanly.
    engine.stdin.end();
    for (let waited = 0; waited < 80 && engine.exitCode === null; waited += 1) await sleep(250);
    if (engine.exitCode === null) engine.kill('SIGTERM');
  }
}

const canConnect = (port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port });
    socket.setTimeout(1_000);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
  });

const antigravity = {
  id: 'antigravity',
  name: 'Antigravity',
  minIntervalMs: 2 * MINUTE,

  async load() {
    if (!existsSync(ANTIGRAVITY.binary)) {
      throw new SourceError('not-installed', 'Antigravity is not installed in /Applications.');
    }

    const status = await this.readStatus();
    // Antigravity reports one 5-hour and one weekly limit per model group. They are
    // listed as plain windows, each labelled with its group, shortest window first.
    const groups = (status.quota?.response?.groups ?? [])
      .map((group) => ({ name: group.displayName ?? 'Models', buckets: group.buckets ?? [] }))
      .filter((group) => group.buckets.length > 0);
    const shortName = (name) => (/^gemini/i.test(name) ? 'Gemini' : /claude/i.test(name) && /gpt/i.test(name) ? 'Claude & GPT' : String(name).replace(/\s+models$/i, ''));
    const meters = groups
      .flatMap((group) =>
        [...group.buckets]
          .sort((a, b) => (a.window === '5h' ? -1 : b.window === '5h' ? 1 : 0))
          .filter((bucket) => typeof bucket.remainingFraction === 'number')
          .map((bucket) => {
            const fiveHours = bucket.window === '5h';
            return makeMeter({
              id: bucket.bucketId,
              label: `${shortName(group.name)} · ${fiveHours ? '5-hour' : 'Weekly'}`,
              window: fiveHours ? '5h' : 'weekly',
              usedPct: 100 * (1 - clamp(bucket.remainingFraction, 0, 1)),
              limited: bucket.remainingFraction <= 0,
              resetsAt: bucket.resetTime,
            });
          }),
      );
    if (meters.length === 0) {
      throw new SourceError('unavailable', 'Antigravity did not return any usage limits.');
    }

    const planName = status.info?.userStatus?.planStatus?.planInfo?.planName;
    return {
      plan: planName ? `${capitalize(planName)} plan` : null,
      meters,
      notes: [],
      warning: null,
      source: { mode: 'live', fetchedAt: new Date().toISOString(), via: status.via },
    };
  },

  /** Ask the running Antigravity app; start a temporary engine when the app is closed. */
  async readStatus() {
    const running = await findRunningEngine();
    if (running) {
      try {
        const call = engineClient(running.httpPort, running.csrfToken);
        const [info, quota] = await Promise.all([call('GetUserStatus'), call('RetrieveUserQuotaSummary')]);
        return { info, quota, via: 'app' };
      } catch (error) {
        if (/not logged|unauthenticated|unauthorized/i.test(error.message)) throw this.signedOut();
        console.error(`[usage] antigravity: running engine unreachable (${error.message}); starting a temporary one.`);
      }
    }

    // Requests queue up here so only one temporary engine runs at a time.
    const turn = engineTurn.then(() =>
      withTemporaryEngine(async (call) => {
        let info;
        let quota;
        try {
          [info, quota] = await Promise.all([call('GetUserStatus'), call('RetrieveUserQuotaSummary')]);
        } catch (error) {
          if (/not logged|unauthenticated|unauthorized/i.test(error.message)) throw this.signedOut();
          throw error;
        }
        return { info, quota, via: 'temporary' };
      }),
    );
    engineTurn = turn.catch(() => {});
    return turn;
  },

  signedOut() {
    return new SourceError('signed-out', 'Antigravity is not signed in on this Mac.');
  },
};

/* Collect and cache ------------------------------------------------------------ */

const providers = [claude, codex, opencode, antigravity];
const byId = new Map(providers.map((provider) => [provider.id, provider]));

/** Last good result per provider, kept in memory only. */
const lastGood = new Map();

async function loadProvider(provider, { fresh = false } = {}) {
  const saved = lastGood.get(provider.id);
  const wait = fresh ? Math.min(provider.minIntervalMs, MINUTE) : provider.minIntervalMs;
  if (saved && Date.now() - saved.at < wait) {
    const mode = saved.result.source.mode === 'live' ? 'cached' : saved.result.source.mode;
    return { ...saved.result, source: { ...saved.result.source, mode } };
  }

  try {
    const data = await provider.load();
    const result = {
      id: provider.id,
      name: provider.name,
      status: 'ok',
      plan: data.plan ?? null,
      meters: data.meters ?? [],
      notes: data.notes ?? [],
      warning: data.warning ?? null,
      error: null,
      hint: null,
      source: data.source,
    };
    lastGood.set(provider.id, { at: Date.now(), result });
    return result;
  } catch (error) {
    const known = error instanceof SourceError;
    const status = known ? error.status : 'unavailable';
    const message = known ? error.message : `Unexpected error (${error.message}).`;
    console.error(`[usage] ${provider.id}: ${message}`);
    const hint = known ? error.hint : null;

    // A reading that is merely out of date beats no reading, unless the plan is gone.
    if (saved && status !== 'signed-out' && status !== 'not-installed') {
      return { ...saved.result, status: 'stale', error: message, hint };
    }
    return { id: provider.id, name: provider.name, status, plan: null, meters: [], notes: [], warning: null, error: message, hint, source: null };
  }
}

function capitalize(word) {
  return typeof word === 'string' && word.length > 0 ? `${word[0].toUpperCase()}${word.slice(1)}` : word;
}

/* HTTP ------------------------------------------------------------------------- */

const types = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

async function handle(request, response, port) {
  const url = new URL(request.url, `http://${HOST}:${port}`);
  if (request.method !== 'GET' && request.method !== 'HEAD') return send(response, 405, 'Method not allowed', 'text/plain');

  const host = String(request.headers.host ?? '');
  if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host)) {
    return send(response, 403, 'Forbidden', 'text/plain');
  }

  if (url.pathname === '/api/health') return sendJSON(response, 200, { app: 'tilemeter', version: VERSION });

  if (url.pathname === '/api/usage') {
    const fresh = url.searchParams.get('refresh') === '1';
    const results = await Promise.all(providers.map((provider) => loadProvider(provider, { fresh })));
    return sendJSON(response, 200, { fetchedAt: new Date().toISOString(), providers: results });
  }

  const single = url.pathname.match(/^\/api\/usage\/([a-z]+)$/);
  if (single) {
    const provider = byId.get(single[1]);
    if (!provider) return sendJSON(response, 404, { error: 'Unknown provider.' });
    const fresh = url.searchParams.get('refresh') === '1';
    return sendJSON(response, 200, await loadProvider(provider, { fresh }));
  }

  if (url.pathname === '/') return sendFile(response, join(DIR, 'index.html'));

  if (url.pathname.startsWith('/icons/')) {
    const name = url.pathname.slice('/icons/'.length);
    if (ICONS.has(name)) return sendFile(response, join(DIR, 'icons', name), 'public, max-age=86400');
  }

  if (url.pathname.startsWith('/fonts/')) {
    const name = url.pathname.slice('/fonts/'.length);
    if (FONTS.has(name)) return sendFile(response, join(DIR, 'fonts', name), 'public, max-age=86400');
  }

  return send(response, 404, 'Not found', 'text/plain');
}

const send = (response, status, body, type) => {
  response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(body);
};

const sendJSON = (response, status, body) => send(response, status, JSON.stringify(body), 'application/json; charset=utf-8');

async function sendFile(response, path, cache = 'no-cache') {
  try {
    const body = await readFile(path);
    response.writeHead(200, {
      'Content-Type': types[path.slice(path.lastIndexOf('.'))] ?? 'application/octet-stream',
      'Cache-Control': cache,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    });
    response.end(body);
  } catch {
    send(response, 404, 'Not found', 'text/plain');
  }
}

const server = createServer((request, response) => {
  handle(request, response, server.address()?.port ?? PORT).catch((error) => {
    console.error('[usage] request failed:', error.message);
    if (!response.headersSent) sendJSON(response, 500, { error: 'The dashboard hit an unexpected error.' });
    else response.end();
  });
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`[usage] port ${PORT} is already in use. Start with PORT=<other port> node server.mjs`);
    process.exit(1);
  }
  throw error;
});

server.listen(PORT, HOST, () => {
  console.log(`Tilemeter is running at http://${HOST}:${server.address().port}  (press Ctrl+C to stop)`);
  if (process.argv.includes('--open')) spawn('open', [`http://${HOST}:${server.address().port}`], { stdio: 'ignore' }).unref();
});

function stop() {
  for (const engine of startedEngines) engine.kill('SIGTERM');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2_000).unref();
}

// The menu bar app holds this process's input open. If the app goes away, so does the server.
if (process.env.TILEMETER_APP === '1') {
  process.stdin.on('end', stop);
  process.stdin.resume();
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.on('exit', () => {
  for (const engine of startedEngines) engine.kill('SIGTERM');
});
