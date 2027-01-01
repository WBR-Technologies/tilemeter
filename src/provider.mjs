/**
 * @typedef {Object} Meter
 * @property {string} label Description of this usage window.
 * @property {'5h'|'rolling'|'weekly'|'monthly'|'other'} window
 * @property {number} usedPct Percentage consumed, never remaining.
 * @property {string} [group] Optional separate row, e.g. a model family.
 * @property {string|number|null} [resetsAt] ISO date or epoch milliseconds.
 * @property {boolean} [limited] Access blocked even if the percentage is lower.
 *
 * @typedef {Object} Reading
 * @property {Meter[]} meters
 * @property {string|null} [plan]
 * @property {{mode: string, fetchedAt: number|string|null}} [source]
 * @property {{message: string, hint?: string}} [warning]
 *
 * @typedef {Object} Account Anything else on it is private to the provider.
 * @property {string} key Stable lowercase slug. Empty for the tool's usual sign-in.
 * @property {string} label Short name shown once anything but the usual sign-in is listed. Never an email address.
 * @property {string|null} owner Who is signed in, null for nobody. Never leaves the server.
 *
 * @typedef {Object} Provider
 * @property {string} id Stable URL-safe slug.
 * @property {string} name Display name.
 * @property {string} [icon] Filename in icons/.
 * @property {number} minIntervalMs Minimum interval between successful reads.
 * @property {Meter['window'][]} [windows] Limits usually reported; holds columns until a reading arrives.
 * @property {() => boolean|Promise<boolean>} [installed] False hides the provider. Omit to always show.
 * @property {() => Promise<Account[]>} [accounts] Signed-in accounts, when a Mac can hold several.
 * @property {(account?: Account) => Promise<Reading>} load
 * @property {() => void} [dispose] Release local resources on shutdown.
 */
export class SourceError extends Error {
  /** `problem` is short text that replaces the row's default status text. */
  constructor(status, message = '', hint = null, problem = null) {
    super(message);
    this.status = ['expired', 'signed-out', 'not-installed', 'unavailable'].includes(status) ? status : 'unavailable';
    this.hint = typeof hint === 'string' ? hint : null;
    this.problem = typeof problem === 'string' ? problem : null;
  }
}

/** @param {Provider[]} providers */
export function register(providers) {
  const registry = new Map();
  for (const provider of providers) {
    const { id, name, icon, minIntervalMs, load, dispose, installed, accounts } = provider;
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id) || registry.has(id)
        || !text(name) || typeof load !== 'function' || (dispose != null && typeof dispose !== 'function')
        || (installed != null && typeof installed !== 'function')
        || (accounts != null && typeof accounts !== 'function')
        || !Number.isSafeInteger(minIntervalMs) || minIntervalMs < 0
        || (icon != null && (typeof icon !== 'string' || !/^[a-z0-9_-]+\.(png|svg)$/.test(icon)))) {
      throw new TypeError('Invalid or duplicate usage provider: ' + id);
    }
    registry.set(id, provider);
  }
  return registry;
}

const text = value => typeof value === 'string' ? value.trim() || null : null;
const date = value => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const timestamp = new Date(value);
  return Number.isFinite(timestamp.valueOf()) ? timestamp.toISOString() : null;
};

export function metadata({ id, name, icon, windows }) {
  return { id, name, icon: icon ?? null, windows: windows ?? null };
}

function normalizeMeter(meter) {
  if (!text(meter?.window) || !Number.isFinite(meter.usedPct)) {
    throw new SourceError('unavailable', 'The usage reading was incomplete. Try refreshing later.');
  }
  const usedPct = Math.min(100, Math.max(0, meter.usedPct));
  return {
    label: text(meter.label) ?? meter.window,
    window: meter.window,
    group: text(meter.group),
    usedPct,
    limited: meter.limited === true || usedPct === 100,
    resetsAt: date(meter.resetsAt),
  };
}

// Project only public fields. Provider responses and sign-in details stay in the adapter.
export function normalizeReading(provider, reading, now) {
  if (!Array.isArray(reading?.meters) || !reading.meters.length) {
    throw new SourceError('unavailable', 'No usage limits were returned. Try refreshing later.');
  }
  const stored = reading.source?.mode === 'stored';
  return {
    ...metadata(provider),
    status: 'ok',
    plan: text(reading.plan),
    meters: reading.meters.map(normalizeMeter),
    warning: text(reading.warning?.message)
      ? { message: text(reading.warning.message), hint: text(reading.warning.hint) } : null,
    source: {
      mode: stored ? 'stored' : 'live',
      fetchedAt: date(reading.source?.fetchedAt) ?? (stored ? null : new Date(now).toISOString()),
    },
  };
}
