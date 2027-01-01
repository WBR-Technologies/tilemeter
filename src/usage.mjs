import { metadata, normalizeReading, register, SourceError } from './provider.mjs';

// A broken adapter must never hold up the other subscriptions or block retries.
async function loadWithTimeout(provider, timeoutMs) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new SourceError('unavailable', 'The usage check timed out.')), timeoutMs);
  });
  try {
    return await Promise.race([provider.load(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const keyOf = row => row.id + '#' + (row.revision ?? 0);

const forgetful = { load: () => [], save() {} };

export function createUsage(providers, clock = Date.now, timeoutMs = 130_000, store = forgetful) {
  const registry = register(providers);
  const pending = new Map();
  const cache = new Map();
  // What can be loaded: each provider, plus a row per extra account once listed.
  const rows = new Map(registry);
  const owners = new Map();
  // Each row's last reading, also from earlier runs. Only what a row displays: nothing about who is signed in.
  const kept = new Map(store.load().map(saved => [saved?.id, saved]));
  const persist = () => store.save([...kept.values()]);

  function forget(id) {
    if (kept.delete(id)) persist();
  }

  // A kept reading as a row can show it: never fresh, and checked like any other reading.
  function recall(row) {
    const saved = kept.get(row.id);
    if (!saved) return;
    try {
      const reading = normalizeReading(row, { ...saved, source: { mode: 'stored', fetchedAt: saved.fetchedAt } }, clock());
      return { ...reading, status: 'stale', source: { ...reading.source, mode: 'remembered' } };
    } catch {
      forget(row.id);
    }
  }

  function remember(row, { status, plan, meters, source }) {
    // A read that finishes after the row changed hands belongs to the previous account.
    if ((rows.get(row.id)?.revision ?? 0) !== (row.revision ?? 0)) return;
    if (status === 'signed-out' || status === 'not-installed') return forget(row.id);
    if (!meters.length) return; // a failed read keeps what was there
    kept.set(row.id, { id: row.id, plan, meters, fetchedAt: source.fetchedAt });
    persist();
  }

  async function read(provider, previous) {
    let result;
    try {
      result = normalizeReading(provider, await loadWithTimeout(provider, timeoutMs), clock());
    } catch (error) {
      const known = error instanceof SourceError;
      const status = known ? error.status : 'unavailable';
      const message = known ? error.message || null : 'Could not read usage. Try again later.';
      const hint = known ? error.hint : null;
      const problem = known ? error.problem : null;
      // Discard the previous account's data after sign-out or removal.
      const canReuse = previous?.meters.length && ['expired', 'unavailable'].includes(status);
      result = canReuse
        ? { ...previous, status: 'stale', warning: null, error: message, hint }
        : { ...metadata(provider), status, meters: [], error: message, hint, problem };
    }
    cache.set(keyOf(provider), { result, at: clock() });
    remember(provider, result);
    return result;
  }

  function load(id, fresh = false) {
    const provider = rows.get(id);
    if (!provider) throw new RangeError('Unknown provider');
    const key = keyOf(provider);
    if (pending.has(key)) return pending.get(key);
    const saved = cache.get(key);
    if (saved) {
      const { result, at } = saved;
      const interval = result.status === 'ok' ? provider.minIntervalMs : (fresh ? 0 : 30_000);
      const age = clock() - at;
      if (age >= 0 && age < interval) {
        return Promise.resolve(result.source?.mode === 'live' && result.status === 'ok'
          ? { ...result, source: { ...result.source, mode: 'cached' } } : result);
      }
    }
    const task = read(provider, saved?.result ?? recall(provider)).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }

  // Checked on every call, so a tool installed while Tilemeter runs appears. Show it when in doubt.
  async function installed() {
    const shown = await Promise.all(providers.map(async provider => {
      try { return await provider.installed?.() !== false; }
      catch { return true; }
    }));
    const listed = await Promise.all(providers.filter((_, index) => shown[index]).map(expand));
    const ids = new Set(listed.flat().map(row => row.id));
    for (const id of kept.keys()) if (!ids.has(id)) forget(id); // uninstalled, or an account that is gone
    return listed.flat().map(row => {
      // Until this run has read the row, the list carries what an earlier one saw.
      const last = !cache.has(keyOf(row)) && recall(row);
      return {
        ...metadata(row),
        ...(row.account && { account: row.account }),
        ...(row.revision && { revision: row.revision }),
        ...(last && { last }),
      };
    });
  }

  // Several accounts get a row each. The usual folder stays unlabeled; extra folders carry their folder label.
  async function expand(provider) {
    let accounts = [];
    try { accounts = await provider.accounts?.() ?? []; }
    catch { console.error('Could not look for accounts: ' + provider.id); }
    return (accounts.length ? accounts : [undefined]).map(account => {
      // By folder, not by count, so a row keeps its place when another account comes or goes.
      const id = account?.key ? provider.id + '-' + account.key : provider.id;
      const row = { ...provider, id, revision: handovers(id, account?.owner), load: () => provider.load(account) };
      if (account?.key && account.label) row.account = account.label;
      rows.set(id, row);
      return row;
    });
  }

  // Counts how often a row changed hands, so numbers read for one account are never shown for the next.
  function handovers(id, owner) {
    const last = owners.get(id) ?? { owner, count: 0 };
    if (owner && last.owner && owner !== last.owner) {
      last.count++;
      forget(id);
    }
    last.owner = owner ?? last.owner;
    owners.set(id, last);
    return last.count;
  }

  return {
    providers: providers.map(metadata),
    installed,
    has: id => rows.has(id),
    load,
    dispose() {
      for (const provider of providers) {
        try { provider.dispose?.(); }
        catch { console.error('Could not close ' + provider.id); }
      }
    },
  };
}
