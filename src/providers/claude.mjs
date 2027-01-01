import { join } from 'node:path';
import { SourceError } from '../provider.mjs';
import { HOME, MINUTE, capitalize, configDirs, exec, findAccounts, getJSON, readJSON, found, shortHash } from './shared.mjs';

const SERVICE = 'Claude Code-credentials';
const MAX_BACKOFF_MS = 60 * MINUTE;
const FALLBACK_BACKOFF_MS = [5, 10, 20, 40, 60].map((minutes) => minutes * MINUTE);

/** Per-account HTTP 429 backoff state: key -> { until: number, failures: number }. */
const backoffs = new Map();

/**
 * Keychain item for a folder chosen with CLAUDE_CONFIG_DIR. Anthropic does not document
 * this suffix: it comes from other usage trackers.
 */
export const keychainService = (dir) => `${SERVICE}-${shortHash(dir.normalize('NFC'))}`;

/** Compute backoff duration in ms from an HTTP 429 Retry-After header, with exponential fallback. */
export function parseRetryAfter(headers, now = Date.now(), failures = 1) {
  const get = (name) => typeof headers?.get === 'function' ? headers.get(name) : headers?.[name] ?? null;
  const raw = get('retry-after');
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const seconds = Number(trimmed);
      if (Number.isFinite(seconds) && seconds > 0) {
        return Math.min(seconds * 1000, MAX_BACKOFF_MS);
      }
    } else if (trimmed) {
      const targetMs = Date.parse(trimmed);
      const dateMs = Date.parse(get('date') ?? '');
      const baseMs = Number.isFinite(dateMs) ? dateMs : now;
      const deltaMs = targetMs - baseMs;
      if (Number.isFinite(deltaMs) && deltaMs > 0) {
        return Math.min(deltaMs, MAX_BACKOFF_MS);
      }
    }
  }
  const index = Math.max(0, Math.min((failures || 1) - 1, FALLBACK_BACKOFF_MS.length - 1));
  return FALLBACK_BACKOFF_MS[index];
}

/** Clear stored per-account 429 backoff state (used in tests). */
export function clearBackoffs() {
  backoffs.clear();
}

/** @satisfies {import('../provider.mjs').Provider} */
export default {
  id: 'claude',
  icon: 'claude.png',
  name: 'Claude Code',
  // Anthropic allows only a few usage requests per account per few minutes.
  minIntervalMs: 5 * MINUTE,
  windows: ['5h', 'weekly'],
  installed: (exists) => found({ apps: ['Claude'], commands: ['claude'], data: ['.claude', '.claude.json'] }, exists),

  async accounts(home = HOME, env = process.env) {
    // The usual sign-in is described beside ~/.claude. A folder chosen with CLAUDE_CONFIG_DIR keeps its own inside.
    const dirs = await configDirs(home, '.claude', env.CLAUDE_CONFIG_DIR);
    const places = [
      { main: true, dir: join(home, '.claude'), file: join(home, '.claude.json'), service: SERVICE },
      ...dirs.map((dir) => ({ dir, file: join(dir, '.claude.json'), service: keychainService(dir) })),
    ];
    return findAccounts(places, 'claude', async ({ file }) => {
      const account = (await readJSON(file))?.oauthAccount;
      return account?.accountUuid ? `${account.accountUuid}/${account.organizationUuid ?? ''}` : null;
    });
  },

  async load(signIn, deps = {}) {
    const readConfig = deps.readJSON ?? readJSON;
    const readToken = deps.readToken ?? (async (service) => {
      const raw = await exec('/usr/bin/security', ['find-generic-password', '-s', service, '-w']);
      return JSON.parse(raw).claudeAiOauth ?? null;
    });
    const fetchJSON = deps.getJSON ?? getJSON;
    const now = (deps.clock ?? Date.now)();

    const { file = join(HOME, '.claude.json'), service = SERVICE } = signIn ?? {};
    const config = (await readConfig(file)) ?? {};

    let token = null;
    try {
      token = await readToken(service);
    } catch {
      token = null;
    }
    if (!token?.accessToken) {
      throw new SourceError('signed-out');
    }

    const stored = config.cachedUsageUtilization ?? null;
    const account = token.accountUuid ?? config.oauthAccount?.accountUuid;
    const accountMatches = !stored?.accountUuid || !account || stored.accountUuid === account;
    const plan = token.subscriptionType ?? config.oauthAccount?.subscriptionType ?? null;
    const backoffKey = account ? `${service}:${account}` : service;

    // Claude Code saves its last usage reading to disk. It stands in whenever a live
    // reading can't be taken, and the card says so.
    const fromDisk = (warning = null) => {
      if (!accountMatches || !stored?.utilization) return null;
      const reading = this.parse(stored.utilization, plan);
      if (!reading.meters.length) return null;
      return {
        ...reading,
        warning,
        source: { mode: 'stored', fetchedAt: stored.fetchedAtMs },
      };
    };

    const rateLimited = () => {
      const saved = fromDisk({ message: 'Showing saved usage while Claude Code limits refreshes.' });
      if (saved) return saved;
      throw new SourceError('unavailable', 'Anthropic is limiting usage requests right now. Try again in a few minutes.');
    };

    if (token.expiresAt && now >= token.expiresAt) {
      const saved = fromDisk({
        message: "Claude Code's sign-in needs a refresh, so this is the last saved reading.",
        hint: 'Open Claude Code and run /usage, then press Refresh.',
      });
      if (saved) return saved;
      throw new SourceError('expired', "Claude Code's sign-in needs a refresh.", 'Open Claude Code and run /usage, then press Refresh.');
    }

    const activeBackoff = backoffs.get(backoffKey);
    if (activeBackoff && now < activeBackoff.until) {
      return rateLimited();
    }

    const response = await fetchJSON('https://api.anthropic.com/api/oauth/usage', {
      Authorization: `Bearer ${token.accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
    });
    if (response.status === 401 || response.status === 403) {
      backoffs.delete(backoffKey);
      throw new SourceError('signed-out', 'Anthropic no longer accepts the Claude Code sign-in.', 'Sign in to Claude Code again, then press Refresh.');
    }
    if (response.status === 429) {
      const failures = (activeBackoff?.failures ?? 0) + 1;
      const delayMs = parseRetryAfter(response.headers, now, failures);
      backoffs.set(backoffKey, { until: now + delayMs, failures });
      return rateLimited();
    }
    if (!response.ok || !response.body || typeof response.body !== 'object') {
      throw new SourceError('unavailable', `Anthropic answered with an unexpected response (HTTP ${response.status}).`);
    }
    const reading = this.parse(response.body, plan);
    if (!reading.meters.length) {
      throw new SourceError('unavailable', `Anthropic answered with an unexpected response (HTTP ${response.status}).`);
    }
    backoffs.delete(backoffKey);
    return reading;
  },

  parse(usage, plan) {
    const meters = [];
    const add = (key, label, window, group = undefined) => {
      const item = usage?.[key];
      const usedPct = item?.utilization_precise ?? item?.utilization;
      if (!Number.isFinite(usedPct)) return;
      meters.push({
        ...(group ? { group } : {}),
        label,
        window,
        usedPct,
        limited: item.locked_reason != null,
        resetsAt: item.resets_at,
      });
    };
    add('five_hour', '5-hour window', '5h');
    add('seven_day', 'Weekly limit', 'weekly');
    add('seven_day_oauth_apps', 'Weekly limit, connected apps', 'weekly');

    // Limits for a single model (Fable, say) come only in this list. Accounts without one have no entry.
    let hasScopedSonnet = false;
    for (const item of Array.isArray(usage?.limits) ? usage.limits : []) {
      if (item?.kind !== 'weekly_scoped' || !Number.isFinite(item.percent)) continue;
      const candidates = [item.scope?.model?.display_name, item.scope?.model?.id, item.scope?.surface]
        .filter((value) => typeof value === 'string' && value.trim());
      const name = candidates[0];
      if (!name) continue;
      if (candidates.some((value) => /sonnet/i.test(value))) hasScopedSonnet = true;
      meters.push({ label: `Weekly limit, ${name}`, window: 'weekly', group: name, usedPct: item.percent, resetsAt: item.resets_at });
    }

    if (!hasScopedSonnet) {
      add('seven_day_sonnet', 'Weekly limit, Sonnet', 'weekly', 'Sonnet');
    }

    return { plan: plan ? capitalize(plan) : null, meters };
  },
};
