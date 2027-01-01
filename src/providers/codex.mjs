import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SourceError } from '../provider.mjs';
import { HOME, MINUTE, VERSION, capitalize, configDirs, findAccounts, findCommand, found, readJSON } from './shared.mjs';

const RPC_TIMEOUT_MS = 20_000;
const activeServers = new Set();

/** The public claims inside a JWT, or an empty object when they can't be read. */
function jwtClaims(token) {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) ?? {};
  } catch {
    return {};
  }
}

function classifyRpcError(error) {
  const message = String(error?.message ?? '');
  if (/chatgpt authentication required/i.test(message)) {
    return new SourceError('signed-out', 'Signed in with an API key, which has no plan limits.');
  }
  if (/codex account authentication required/i.test(message)) {
    return new SourceError('signed-out');
  }
  if (/refresh|expired/i.test(message)) {
    return new SourceError('expired', "Codex's sign-in needs a refresh.", 'Open Codex and run /status, then press Refresh.');
  }
  if (/unauthorized|authentication|sign in|log in|401|403/i.test(message)) {
    return new SourceError('signed-out', 'OpenAI no longer accepts the Codex sign-in.', 'Sign in to Codex again, then press Refresh.');
  }
  return new SourceError('unavailable', 'Could not read usage from Codex. Try again later.');
}

/** Run a short-lived `codex app-server --stdio` session to read account and rate limits. */
function queryAppServer(command, codexHome, timeoutMs = RPC_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, ['app-server', '--stdio'], {
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    activeServers.add(child);

    let settled = false;
    let buffer = '';
    const pending = new Map();
    let nextId = 1;

    const cleanup = () => {
      clearTimeout(timer);
      try { child.stdin?.end(); } catch {}
      if (child.exitCode === null && child.signalCode === null) {
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        }, 300).unref();
      }
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
      cleanup();
      reject(error);
    };

    const done = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      fail(new SourceError('unavailable', 'Codex timed out while reading usage.'));
    }, timeoutMs);

    const request = (method, params) => new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

    const notify = (method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    };

    child.stdin.on('error', () => {});
    child.once('error', (error) => {
      fail(error?.code === 'ENOENT'
        ? new SourceError('not-installed', 'Tilemeter needs the Codex CLI (codex) to read usage.', 'Install Codex CLI, then press Refresh.')
        : new SourceError('unavailable', 'Could not start the Codex CLI. Try again later.'));
    });
    child.once('close', () => {
      activeServers.delete(child);
      fail(new SourceError('unavailable', 'Codex stopped before answering. Try again later.'));
    });

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg?.id === undefined || !pending.has(msg.id)) continue;
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(classifyRpcError(msg.error));
        else entry.resolve(msg.result);
      }
    });

    (async () => {
      await request('initialize', {
        clientInfo: { name: 'tilemeter', version: VERSION },
        capabilities: {},
      });
      notify('initialized', {});

      const accountResult = await request('account/read', { refreshToken: false });
      const account = accountResult?.account ?? null;
      if (!account) {
        throw new SourceError('signed-out');
      }
      if (account.type === 'apiKey') {
        throw new SourceError('signed-out', 'Signed in with an API key, which has no plan limits.');
      }
      if (account.type !== 'chatgpt') {
        throw new SourceError('signed-out', 'Not signed in with a ChatGPT account, which has no plan limits.');
      }

      const rateLimits = await request('account/rateLimits/read', {});
      done({ account, rateLimits });
    })().catch(fail);
  });
}

/** @satisfies {import('../provider.mjs').Provider} */
export default {
  id: 'codex',
  icon: 'codex.png',
  name: 'Codex',
  minIntervalMs: MINUTE,
  windows: ['5h', 'weekly'],
  installed: (exists) => found({ apps: ['Codex'], commands: ['codex'], data: ['.codex'] }, exists),

  async accounts(home = HOME, env = process.env) {
    const main = join(home, '.codex');
    const dirs = await configDirs(home, '.codex', env.CODEX_HOME);
    const places = [{ main: true, dir: main }, ...dirs.filter((dir) => dir !== main).map((dir) => ({ dir }))];
    return findAccounts(places, 'codex', async ({ dir }) => {
      const auth = await readJSON(join(dir, 'auth.json'));
      const tokens = auth?.auth_mode === 'chatgpt' ? auth.tokens : null;
      const token = tokens?.id_token || tokens?.access_token;
      if (!token) return null;
      // Members of one ChatGPT workspace share its id, so the user is part of who this is.
      // login_owner_id is new on every sign-in, so it only stands in when the token names nobody.
      const claims = jwtClaims(token);
      const user = claims['https://api.openai.com/auth']?.chatgpt_user_id ?? claims.sub ?? tokens.login_owner_id ?? '';
      return `${tokens.account_id ?? ''}/${user}`;
    });
  },

  async load(account, command = findCommand('codex')) {
    if (!command) {
      throw new SourceError(
        'not-installed',
        'Tilemeter needs the Codex CLI (codex) to read usage.',
        'Install Codex CLI, then press Refresh.',
      );
    }
    const codexHome = account?.dir || process.env.CODEX_HOME || join(HOME, '.codex');
    if (!existsSync(codexHome)) {
      throw new SourceError('signed-out');
    }

    const { account: activeAccount, rateLimits } = await queryAppServer(command, codexHome);
    if (!rateLimits?.rateLimits && !rateLimits?.rateLimitsByLimitId) {
      throw new SourceError('unavailable', 'Codex returned an unexpected usage response.');
    }
    return this.parse(rateLimits, activeAccount);
  },

  parse(response, account = null) {
    const primarySnapshot = response?.rateLimits ?? null;
    const byId = response?.rateLimitsByLimitId;
    const mainId = primarySnapshot?.limitId ?? 'codex';
    const meters = [];

    const addSnapshot = (snapshot, group = undefined) => {
      if (!snapshot || typeof snapshot !== 'object') return;
      const items = [snapshot.primary, snapshot.secondary].filter((item) => typeof item?.usedPercent === 'number');
      const blockedBelowFull = (
        (group == null && response?.ordinaryUsageAllowed === false)
        || snapshot.spendControlReached === true
      ) && items.every((item) => item.usedPercent < 100);

      for (const item of items) {
        meters.push({
          ...(group ? { group } : {}),
          label: group ? `${group} · ${windowLabel(item.windowDurationMins)}` : windowLabel(item.windowDurationMins),
          window: windowKind(item.windowDurationMins),
          usedPct: item.usedPercent,
          limited: blockedBelowFull,
          resetsAt: typeof item.resetsAt === 'number' ? item.resetsAt * 1000 : null,
        });
      }

      const spend = snapshot.individualLimit;
      if (spend && spend.limit !== 'unlimited' && Number.isFinite(spend.remainingPercent)) {
        meters.push({
          ...(group ? { group } : {}),
          label: group ? `${group} · Spend limit` : 'Spend limit',
          window: 'other',
          usedPct: 100 - spend.remainingPercent,
          limited: snapshot.spendControlReached === true,
          resetsAt: typeof spend.resetsAt === 'number' ? spend.resetsAt * 1000 : null,
        });
      }
    };

    addSnapshot(primarySnapshot);
    if (byId && typeof byId === 'object') {
      for (const [key, snapshot] of Object.entries(byId)) {
        if (!snapshot || typeof snapshot !== 'object') continue;
        const id = snapshot.limitId ?? key;
        if (primarySnapshot && id === mainId) continue;
        const group = snapshot.limitName || snapshot.normalModelSlug || key;
        addSnapshot(snapshot, group);
      }
    }

    const rawPlan = primarySnapshot?.planType ?? account?.planType ?? null;
    const planType = typeof rawPlan === 'string' && rawPlan !== 'unknown' ? rawPlan : null;
    return {
      plan: planType ? `ChatGPT ${capitalize(planType)}` : null,
      meters,
    };
  },

  dispose() {
    for (const child of activeServers) child.kill('SIGTERM');
    activeServers.clear();
  },
};

// Codex allows 5% either side of a window's usual length; a month may also be as short as 28 days.
function windowKind(minutes) {
  const near = (usual) => Math.abs(minutes - usual) <= usual * 0.05;
  if (near(300)) return '5h';
  if (near(10_080)) return 'weekly';
  if (minutes >= 28 * 1440 && minutes <= 31.5 * 1440) return 'monthly';
  return 'other';
}

function windowLabel(minutes) {
  const usual = { '5h': '5-hour window', weekly: 'Weekly limit', monthly: 'Monthly limit' }[windowKind(minutes)];
  if (usual) return usual;
  if (typeof minutes === 'number' && minutes > 0) {
    if (minutes % 1440 === 0) return `${minutes / 1440}-day window`;
    if (minutes % 60 === 0) return `${minutes / 60}-hour window`;
    return `${minutes}-minute window`;
  }
  return 'Usage window';
}
