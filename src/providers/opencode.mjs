import { join } from 'node:path';
import { SourceError } from '../provider.mjs';
import { HOME, MINUTE, getJSON, readJSON, found } from './shared.mjs';

const FIVE_HOURS_MS = 5 * 60 * MINUTE;
const PLACEHOLDER_TOLERANCE_MS = 5_000;

/** @satisfies {import('../provider.mjs').Provider} */
export default {
  id: 'opencode',
  icon: 'opencode.png',
  name: 'OpenCode',
  minIntervalMs: MINUTE,
  windows: ['rolling', 'weekly', 'monthly'],
  installed: (exists) => found({
    apps: ['OpenCode'], commands: ['opencode'],
    data: ['.opencode', '.local/share/opencode', '.config/opencode'],
  }, exists),

  async load(_account, deps = {}) {
    const readAuth = deps.readJSON ?? readJSON;
    const fetchJSON = deps.getJSON ?? getJSON;
    const auth = await readAuth(join(HOME, '.local', 'share', 'opencode', 'auth.json'));
    const key = auth?.['opencode-go']?.key;
    if (!key) {
      throw new SourceError('signed-out');
    }

    const response = await fetchJSON('https://opencode.ai/zen/go/v1/usage', { Authorization: `Bearer ${key}` });
    if (response.status === 403 && response.body?.error?.type === 'EntitlementError') {
      throw new SourceError('signed-out', 'No active OpenCode Go subscription.');
    }
    if (response.status === 401 || response.status === 403) {
      throw new SourceError('signed-out', 'OpenCode Go no longer accepts the saved sign-in.', 'In OpenCode, run /connect and choose OpenCode Go again.');
    }
    const usage = response.body?.usage;
    if (!response.ok || !usage) {
      throw new SourceError('unavailable', `OpenCode answered with an unexpected response (HTTP ${response.status}).`);
    }

    const serverDate = typeof response.headers?.get === 'function'
      ? response.headers.get('date')
      : response.headers?.date ?? null;
    return this.parse(response.body, serverDate);
  },

  parse(body, serverDate = null) {
    const usage = body.usage;
    const serverMs = typeof serverDate === 'number' ? serverDate : Date.parse(serverDate ?? '');
    const labels = { rolling: ['Rolling window', 'rolling'], weekly: ['Weekly limit', 'weekly'], monthly: ['Monthly limit', 'monthly'] };
    const meters = [];
    for (const [name, [label, window]] of Object.entries(labels)) {
      const item = usage[name];
      if (typeof item?.percent !== 'number') continue;
      let resetsAt = item.resetsAt ?? null;
      if (name === 'rolling' && item.percent === 0 && resetsAt != null && Number.isFinite(serverMs)) {
        const resetMs = typeof resetsAt === 'number' ? resetsAt : Date.parse(resetsAt);
        if (Number.isFinite(resetMs) && Math.abs(resetMs - (serverMs + FIVE_HOURS_MS)) <= PLACEHOLDER_TOLERANCE_MS) {
          resetsAt = null;
        }
      }
      meters.push({ label, window, usedPct: item.percent, limited: item.status === 'rate-limited', resetsAt });
    }
    if (meters.length === 0) {
      throw new SourceError('unavailable', 'OpenCode did not return any usage windows.');
    }
    return { plan: 'Go', meters };
  },
};
