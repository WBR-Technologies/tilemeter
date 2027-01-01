import { join } from 'node:path';
import { SourceError } from '../provider.mjs';
import { HOME, MINUTE, capitalize, exec, findCommand, found } from './shared.mjs';

const MISE_DIRS = [
  '.local/share/mise/installs/antigravity-cli/global',
  '.local/share/mise/installs/antigravity-cli/latest',
].map((dir) => join(HOME, dir));

const windows = new Map([
  ['5h', '5h'], ['7d', 'weekly'], ['1w', 'weekly'], ['168h', 'weekly'],
  ['week', 'weekly'], ['weekly', 'weekly'], ['monthly', 'monthly'],
]);

function groupName(name = 'Models') {
  if (/^gemini/i.test(name)) return 'Gemini';
  if (/claude/i.test(name) && /gpt/i.test(name)) return 'Claude & GPT';
  return String(name).replace(/\s+models$/i, '');
}

function resetTime(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms > 0 ? trimmed : null;
  }
  return null;
}

const missingCli = () => new SourceError(
  'not-installed',
  'Tilemeter needs the Antigravity CLI (agy) to read usage.',
  'Install it from antigravity.google/docs/cli-getting-started, then press Refresh.',
  'Antigravity CLI not found',
);

function classifyError(error) {
  if (error?.code === 'ENOENT') {
    return missingCli();
  }
  const detail = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}`;
  if (/api[\s-]*key/i.test(detail)) {
    return new SourceError('signed-out', 'Signed in with an API key, which has no plan limits.');
  }
  if (/sign[\s-]*in|log[\s-]*in|unauthenticated|not authenticated|authenticate/i.test(detail)) {
    return new SourceError('signed-out');
  }
  if (error?.killed || error?.signal === 'SIGTERM' || error?.code === 'ETIMEDOUT') {
    return new SourceError('unavailable', 'Antigravity CLI timed out while reading usage.');
  }
  return new SourceError('unavailable', 'Could not read usage from the Antigravity CLI. Try again later.');
}

/** @satisfies {import('../provider.mjs').Provider} */
export default {
  id: 'antigravity',
  icon: 'antigravity.png',
  name: 'Antigravity',
  minIntervalMs: 2 * MINUTE,
  windows: ['5h', 'weekly'],
  installed: (exists) => found({
    apps: ['Antigravity'],
    commands: ['agy'],
    data: [
      '.gemini/antigravity',
      '.gemini/antigravity-cli',
      '.local/share/mise/installs/antigravity-cli/global/agy',
      '.local/share/mise/installs/antigravity-cli/latest/agy',
    ],
  }, exists),

  async load(_account, command = findCommand('agy', undefined, process.env, MISE_DIRS)) {
    if (!command) {
      throw missingCli();
    }
    let stdout;
    try {
      stdout = await exec(command, ['usage', '--json'], {
        timeout: 30_000,
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      });
    } catch (error) {
      throw classifyError(error);
    }
    let body;
    try {
      body = JSON.parse(stdout);
    } catch {
      throw new SourceError('unavailable', 'Antigravity CLI returned an unexpected response.');
    }
    if (body?.status && body.status !== 'SUCCESS') {
      const detail = [body.error, body.response].filter((value) => typeof value === 'string').join('\n');
      if (/api[\s-]*key/i.test(detail)) {
        throw new SourceError('signed-out', 'Signed in with an API key, which has no plan limits.');
      }
      if (/sign[\s-]*in|log[\s-]*in|unauthenticated/i.test(detail)) {
        throw new SourceError('signed-out');
      }
      throw new SourceError('unavailable', 'Antigravity CLI could not read usage. Try again later.');
    }
    return this.parse(body);
  },

  parse(body) {
    const data = body?.command?.data;
    const meters = [];
    for (const group of Array.isArray(data?.groups) ? data.groups : []) {
      const name = groupName(group?.name);
      for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
        if (bucket?.disabled === true || !Number.isFinite(bucket?.remaining_fraction)) continue;
        const rawWindow = typeof bucket.window === 'string' && bucket.window.trim() ? bucket.window.trim() : null;
        meters.push({
          group: name,
          label: name + ' · ' + (rawWindow ?? bucket.name ?? 'Limit'),
          window: windows.get(String(rawWindow ?? '').toLowerCase()) ?? 'other',
          usedPct: 100 * (1 - bucket.remaining_fraction),
          resetsAt: resetTime(bucket.reset_time),
        });
      }
    }
    return {
      plan: capitalize(data?.plan_name ?? data?.plan ?? null),
      meters,
    };
  },
};
