import assert from 'node:assert/strict';
import { once } from 'node:events';
import { positions } from '../ui/reorder.mjs';
import test from 'node:test';
import { createDashboard } from '../src/http.mjs';
import { fileStore } from '../src/store.mjs';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeReading, register, SourceError } from '../src/provider.mjs';
import { createUsage } from '../src/usage.mjs';
import providers from '../src/providers/index.mjs';
import { countdown, displayMeter, groupMeters, ordered, outdated } from '../ui/model.mjs';
import { sampleProviders } from './sample.mjs';

const meter = { window: 'weekly', usedPct: 37 };
const example = {
  id: 'example-5', name: 'Example', minIntervalMs: 1000,
  async load() {
    return { plan: 'Personal', meters: [
      { ...meter, group: 'Studio' },
      { window: 'rolling', usedPct: 7, group: 'Chat' },
      { window: 'monthly', usedPct: 75, group: 'Chat' },
    ] };
  },
};

test('a new provider works end to end without frontend mappings or an icon', async t => {
  const dashboard = createDashboard([...sampleProviders(), example]).listen(0, '127.0.0.1');
  t.after(() => dashboard.close());
  await once(dashboard, 'listening');
  const url = 'http://127.0.0.1:' + dashboard.address().port;
  const read = path => fetch(url + path).then(r => r.json());
  const catalog = await read('/api/providers');
  assert.equal(catalog.at(-1).id, example.id);
  assert.equal(catalog.at(-1).icon, null);
  const result = await read('/api/usage/example-5');
  assert.equal(result.status, 'ok');
  const { groups } = groupMeters(result);
  assert.equal(groups.size, 2);
  assert.equal(groups.get('Studio')[1].usedPct, 37);
  assert.equal(groups.get('Chat')[0].usedPct, 7);
  assert.equal(groups.get('Chat')[2].usedPct, 75);
  assert.equal((await read('/api/usage')).providers.length, catalog.length);
  for (const p of catalog.filter(item => item.icon)) {
    assert.equal((await fetch(url + '/icons/' + p.icon)).status, 200);
  }
});

test('only dashboard assets are public and the native session is required for usage', async t => {
  const dashboard = createDashboard([example], { session: 'test-session' }).listen(0, '127.0.0.1');
  t.after(() => dashboard.close());
  await once(dashboard, 'listening');
  const url = 'http://127.0.0.1:' + dashboard.address().port;
  const headers = { 'X-Tilemeter-Session': 'test-session' };
  assert.equal((await fetch(url + '/api/usage')).status, 403);
  assert.equal((await fetch(url + '/api/usage', { headers })).status, 200);
  assert.equal((await fetch(url + '/api/providers', { headers: { ...headers, Origin: 'https://example.org' } })).status, 403);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  for (const path of ['/server.mjs', '/icons/../src/provider.mjs', '/tests/sample.mjs', '/api/usage/unknown']) {
    assert.equal((await fetch(url + path, { headers })).status, 404);
  }
});

test('registration rejects duplicate ids, invalid icon paths and missing loaders', () => {
  assert.throws(() => register([example, example]));
  for (const change of [{ id: 'a/b' }, { icon: '../x.png' }, { load: null }, { minIntervalMs: -1 }]) {
    assert.throws(() => register([{ ...example, ...change }]));
  }
});

test('concurrent requests share one read and respect the provider interval', async () => {
  let now = 1;
  let calls = 0;
  const service = createUsage([{ ...example, load() { calls++; return example.load(); } }], () => now);
  const load = () => service.load(example.id, true);
  await Promise.all([load(), load(), load()]);
  assert.equal(calls, 1);
  assert.equal((await load()).source.mode, 'cached');
  now += example.minIntervalMs;
  await load();
  assert.equal(calls, 2);
});

test('rows are listed at once, while their readings are still on the way', async () => {
  let finish;
  const service = createUsage([{ ...example, load: () => new Promise(done => finish = done) }]);
  const reading = service.load(example.id);
  assert.deepEqual((await service.installed()).map(row => row.id), [example.id]);
  finish(await example.load());
  assert.equal((await reading).status, 'ok');
});

// A store that outlives a "launch", and a provider whose next read can be chosen.
function memory() {
  let rows = [];
  return { load: () => structuredClone(rows), save: next => { rows = structuredClone(next); }, rows: () => rows };
}
const failing = status => ({ ...example, async load() { throw new SourceError(status, 'Try again.'); } });
const launch = (store, provider = example) => createUsage([provider], undefined, undefined, store);

async function launchedBefore(provider = example) {
  const store = memory();
  const service = launch(store, provider);
  const [row] = await service.installed();
  await service.load(row.id);
  return store;
}

test('the next launch lists the last numbers at once, as old, from a file holding only what rows display', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'tilemeter-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'nested', 'readings.json');
  const private_ = { ...example, accounts: async () => [{ key: '', label: null, owner: 'account-id-1', token: 'secret-token' }],
    load: async () => ({ ...await example.load(), email: 'someone@example.com' }) };
  const first = launch(fileStore(path), private_);
  const [row] = await first.installed();
  assert.equal(row.last, undefined);
  const fresh = await first.load(row.id);
  assert.equal((await first.installed())[0].last, undefined); // this run's reading is newer

  const text = readFileSync(path, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(text)[0]), ['id', 'plan', 'meters', 'fetchedAt']);
  assert.doesNotMatch(text, /account-id-1|secret-token|someone@/);
  assert.equal(statSync(path).mode & 0o777, 0o600);

  const [again] = await launch(fileStore(path), private_).installed();
  assert.equal(again.last.status, 'stale');
  assert.deepEqual(again.last.meters, fresh.meters);
  assert.deepEqual(again.last.source, { mode: 'remembered', fetchedAt: fresh.source.fetchedAt });

  writeFileSync(path, 'not json');
  assert.equal((await launch(fileStore(path)).installed())[0].last, undefined);
});

test('remembered numbers go when the tool is uninstalled, signed out or changes hands', async () => {
  let store = await launchedBefore();
  assert.deepEqual(await launch(store, { ...example, installed: () => false }).installed(), []);
  assert.deepEqual(store.rows(), []);

  for (const status of ['signed-out', 'not-installed']) {
    store = await launchedBefore();
    const result = await launch(store, failing(status)).load(example.id);
    assert.deepEqual([result.status, result.meters, store.rows()], [status, [], []]);
  }

  let owner = 'one';
  const switching = { ...example, accounts: async () => [{ key: '', label: null, owner }] };
  store = await launchedBefore(switching);
  const service = launch(store, switching);
  await service.installed();
  owner = 'two';
  assert.equal((await service.installed())[0].last, undefined);
  assert.deepEqual(store.rows(), []);
});

test('a failed refresh keeps remembered numbers marked as old, with their old time', async () => {
  for (const status of ['unavailable', 'expired']) {
    const store = await launchedBefore();
    const [{ fetchedAt }] = store.rows();
    const result = await launch(store, failing(status)).load(example.id);
    assert.equal(result.status, 'stale');
    assert.deepEqual(result.source, { mode: 'remembered', fetchedAt });
    assert.equal(result.meters.length, 3);
    assert.equal(store.rows()[0].fetchedAt, fetchedAt);
  }
});

test('a number from before its reset is not shown as current', () => {
  const now = Date.parse('2030-01-02T09:00:00Z');
  const ago = minutes => new Date(now - minutes * 60_000).toISOString();
  const old = { pending: true, source: { mode: 'remembered' } };
  assert.equal(outdated(ago(1), old, now), true);
  assert.equal(outdated(ago(-1), old, now), false);
  assert.equal(outdated(null, old, now), false);
  assert.equal(outdated(ago(10), { pending: true }, now), false); // this run's number eases down
  assert.equal(outdated(ago(10), { pending: false }, now), true);
});

test('failure preserves a stale reading until sign-out clears it', async () => {
  let now = 1;
  const results = [null, 'unavailable', 'signed-out', 'unavailable'];
  const service = createUsage([{ ...example, async load() {
    const status = results.shift();
    if (status) throw new SourceError(status, 'Try again.');
    return example.load();
  } }], () => now);
  const load = () => service.load(example.id, true);
  await load();
  now += 1000;
  const stale = await load();
  assert.equal(stale.status, 'stale');
  assert.equal(stale.meters.length, 3);
  assert.equal((await load()).status, 'signed-out');
  assert.deepEqual((await load()).meters, []);
});

test('a failed row carries the short text its provider gives', async () => {
  const service = createUsage([{ ...example, async load() {
    throw new SourceError('not-installed', 'Install it.', null, 'Example CLI not found');
  } }]);
  assert.equal((await service.load(example.id)).problem, 'Example CLI not found');
});

test('private fields and unexpected error details stay out of responses', async () => {
  const secret = 'private-sample';
  const result = normalizeReading(example, {
    meters: [{ ...meter, secret }], source: { secret }, warning: { secret }, secret,
  }, 0);
  const usage = createUsage([{ ...example, load() { throw new Error(secret); } }]);
  const failure = await usage.load(example.id);
  assert.equal(failure.status, 'unavailable');
  assert.equal(JSON.stringify([result, failure]).includes(secret), false);
});

test('invalid readings never silently report zero usage', () => {
  for (const meters of [[], null, [{}], [{ ...meter, usedPct: NaN }]]) {
    assert.throws(() => normalizeReading(example, { meters }, 0), SourceError);
  }
  const result = normalizeReading(example, { meters: [{ ...meter, usedPct: 111, resetsAt: 'invalid' }] }, 0);
  assert.equal(result.meters[0].usedPct, 100);
  assert.equal(result.meters[0].resetsAt, null);
});

test('Left complements the meter without inverting severity', () => {
  assert.deepEqual(displayMeter(meter, 'left'), { label: '63%', level: '' });
  assert.deepEqual(displayMeter({ usedPct: 100 }, 'left'), { label: '0%', level: 'full' });
  assert.deepEqual(displayMeter({ usedPct: 0 }, 'left'), { label: '100%', level: '' });
  assert.equal(displayMeter({ usedPct: 60 }, 'left').level, 'hot');
  assert.equal(displayMeter({ usedPct: 0.01 }, 'used').label, '0%');
  assert.equal(displayMeter({ usedPct: 99.9 }, 'used').label, '100%');
});

test('percentages round once so Used and Left add up to 100', () => {
  for (const [usedPct, expected] of [[0.1, 0], [0.5, 1], [59.6, 60], [99.49, 99], [99.5, 100], [99.99, 100]]) {
    const used = displayMeter({ usedPct }, 'used');
    const left = displayMeter({ usedPct }, 'left');
    assert.equal(used.label, expected + '%');
    assert.equal(left.label, (100 - expected) + '%');
  }
});

test('usage turns red above 90% in either display mode', () => {
  for (const mode of ['used', 'left']) {
    assert.equal(displayMeter({ usedPct: 90 }, mode).level, 'hot');
    assert.equal(displayMeter({ usedPct: 90.49 }, mode).level, 'hot');
    assert.equal(displayMeter({ usedPct: 90.5 }, mode).level, 'full');
    assert.equal(displayMeter({ usedPct: 99 }, mode).level, 'full');
    assert.equal(displayMeter({ usedPct: 10, limited: true }, mode).level, 'full');
  }
});

test('reset times handle absent and elapsed windows', () => {
  const now = Date.now();
  const at = minutes => countdown(new Date(now + minutes * 60_000).toISOString(), now);
  assert.equal(countdown(null), '');
  assert.equal(countdown('not a date'), '');
  assert.equal(at(193), '3h 13m');
  assert.equal(at(5820), '4d 1h');
  assert.equal(at(0), 'now');
  assert.equal(at(-3), 'Has reset');
});

test('unmapped and repeated windows stay visible and saved order accepts new providers', () => {
  const { extra } = groupMeters({ meters: [meter, meter, { ...meter, window: 'daily' }] });
  assert.equal(extra.length, 2);
  const result = ordered([...providers, example], ['removed-id', providers[2].id, providers[0].id]);
  assert.equal(result[0], providers[2]);
  assert.equal(result.at(-1), example);
});

test('a stuck adapter times out independently and can retry', async () => {
  let attempts = 0;
  const slow = { ...example, id: 'slow', load() {
    return ++attempts === 1 ? new Promise(() => {}) : example.load();
  } };
  const service = createUsage([slow, example], Date.now, 15);
  const [failed, healthy] = await Promise.all([service.load(slow.id), service.load(example.id)]);
  assert.equal(healthy.status, 'ok');
  assert.equal(failed.status, 'unavailable');
  assert.equal((await service.load(slow.id, true)).status, 'ok');
});

test('the native helper binds a private port and exits when its parent closes the pipe', { timeout: 9000 }, async t => {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['server.mjs'], {
    env: { ...process.env, TILEMETER_SESSION: 'local-test', PORT: '0' },
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const [port] = await once(child.stdout, 'data');
  const url = 'http://127.0.0.1:' + Number(port);
  const response = await fetch(url + '/api/health');
  assert.equal((await response.json()).app, 'tilemeter');
  assert.equal((await fetch(url + '/api/usage')).status, 403);
  const exit = once(child, 'exit');
  child.stdin.end();
  assert.equal((await exit)[0], 0);
  await assert.rejects(fetch(url + '/api/health'));
});

test('dragging moves neighboring subscriptions after crossing their midpoint', () => {
  const rows = [60, 60, 120, 60].map(height => ({ height }));
  assert.deepEqual(positions(rows, 0, 29), { to: 0, offsets: [29, 0, 0, 0] });
  assert.deepEqual(positions(rows, 0, 119), { to: 1, offsets: [119, -60, 0, 0] });
  assert.deepEqual(positions(rows, 0, 121), { to: 2, offsets: [121, -60, -60, 0] });
  assert.deepEqual(positions(rows, 2, -95), { to: 0, offsets: [120, 120, -95, 0] });
  assert.deepEqual(positions(rows, 3, 1000), { to: 3, offsets: [0, 0, 0, 0] });
  assert.deepEqual(positions(rows, 3, -1000), { to: 0, offsets: [60, 60, 60, -240] });
});
