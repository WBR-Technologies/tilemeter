import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboard } from '../src/http.mjs';
import { SourceError } from '../src/provider.mjs';
import providers from '../src/providers/index.mjs';
import { HOME, findCommand, found } from '../src/providers/shared.mjs';
import { createUsage } from '../src/usage.mjs';
import { columnsFor, mergeOrder, ordered, shownColumns } from '../ui/model.mjs';

// Every test fakes the file system, so results never depend on what this Mac has.
const only = (...paths) => path => paths.includes(path);
const evidence = {
  claude: ['/Applications/Claude.app', '/opt/homebrew/bin/claude', join(HOME, '.local/bin/claude'), join(HOME, '.claude'), join(HOME, '.claude.json')],
  codex: ['/Applications/Codex.app', '/usr/local/bin/codex', join(HOME, '.codex')],
  opencode: ['/Applications/OpenCode.app', join(HOME, 'Applications/OpenCode.app'), join(HOME, '.opencode'), join(HOME, '.local/share/opencode'), join(HOME, '.config/opencode')],
  antigravity: [
    '/Applications/Antigravity.app',
    join(HOME, '.local/bin/agy'),
    join(HOME, '.gemini/antigravity'),
    join(HOME, '.gemini/antigravity-cli'),
    join(HOME, '.local/share/mise/installs/antigravity-cli/global/agy'),
    join(HOME, '.local/share/mise/installs/antigravity-cli/latest/agy'),
  ],
};

test('each tool is detected from any one trace, and only its own', async () => {
  for (const [id, paths] of Object.entries(evidence)) {
    for (const path of paths) {
      const seen = await Promise.all(providers.map(async p => (await p.installed?.(only(path))) && p.id));
      assert.deepEqual(seen.filter(Boolean), [id], path);
    }
  }
  assert.equal(providers.some(p => p.installed?.(() => false)), false);
  assert.equal(found({ data: ['.gemini/antigravity'] }, only(join(HOME, '.gemini'))), false);
});

test('findCommand checks PATH first, then standard macOS tool directories and extra dirs', () => {
  assert.equal(findCommand('agy', only('/custom/bin/agy', '/opt/homebrew/bin/agy'), { PATH: '/custom/bin' }), '/custom/bin/agy');
  assert.equal(findCommand('agy', only(join(HOME, '.local/bin/agy')), { PATH: '/usr/bin:/bin' }), join(HOME, '.local/bin/agy'));
  const miseGlobal = join(HOME, '.local/share/mise/installs/antigravity-cli/global');
  assert.equal(findCommand('agy', only(join(miseGlobal, 'agy')), { PATH: '/usr/bin:/bin' }, [miseGlobal]), join(miseGlobal, 'agy'));
  assert.equal(findCommand('agy', () => false, { PATH: '/usr/bin:/bin' }), null);
});

const fake = (id, installed) => ({ id, name: id, minIntervalMs: 0, installed, async load() {
  return { meters: [{ window: 'weekly', usedPct: 1 }] };
} });
const ids = async usage => (await usage.installed()).map(p => p.id);

test('all, each one missing, only one, and none', async () => {
  const all = ['a', 'b', 'c', 'd'];
  const sets = [all, [], ...all.map(x => all.filter(y => y !== x)), ...all.map(x => [x])];
  for (const set of sets) {
    assert.deepEqual(await ids(createUsage(all.map(id => fake(id, () => set.includes(id))))), set);
  }
});

test('the server follows installs while running, and shows a tool when detection fails', async t => {
  let here = false;
  const dashboard = createDashboard([
    fake('late', () => here), fake('broken', () => { throw new Error('no'); }), fake('plain'),
  ]).listen(0, '127.0.0.1');
  t.after(() => dashboard.close());
  await once(dashboard, 'listening');
  const read = path => fetch('http://127.0.0.1:' + dashboard.address().port + path).then(r => r.json());
  const list = async path => (path === '/api/usage' ? (await read(path)).providers : await read(path)).map(p => p.id);
  for (const path of ['/api/providers', '/api/usage']) assert.deepEqual(await list(path), ['broken', 'plain']);
  // The empty state lists every registered tool, installed or not.
  assert.deepEqual(await list('/api/providers?all=1'), ['late', 'broken', 'plain']);
  here = true;
  for (const path of ['/api/providers', '/api/usage']) assert.deepEqual(await list(path), ['late', 'broken', 'plain']);
});

test('columns come from readings and hold still while loading or failing', () => {
  const windows = ['rolling', 'weekly', 'monthly'];
  const row = (status, extra) => ({ status, meters: [], windows, ...extra });
  const read = (...names) => row('ok', { meters: names.map(window => ({ window, usedPct: 1 })) });
  assert.deepEqual(columnsFor(read('5h', 'weekly')), [0, 1]);
  assert.deepEqual(columnsFor(read('weekly', 'monthly')), [1, 2]);
  assert.deepEqual(columnsFor(read('5h', 'monthly')), [0, 2]);
  for (const status of ['loading', 'unavailable', 'expired', 'offline']) {
    assert.deepEqual(columnsFor(row(status)), [0, 1, 2]);
    assert.deepEqual(columnsFor(row(status, { columns: [1] })), [1]);
  }
  assert.deepEqual(columnsFor(row('signed-out')), []);
  assert.deepEqual(columnsFor(row('not-installed', { columns: [1] })), []);
});

test('columns leave only once every reading is in', () => {
  const row = (columns, pending = false) => ({ columns, pending });
  assert.deepEqual(shownColumns([row([0, 1]), row([1])]), [0, 1]);
  assert.deepEqual(shownColumns([row([1], true)], [0, 1, 2]), [0, 1, 2]);
  assert.deepEqual(shownColumns([row([1, 2], true)], [1]), [1, 2]);
  assert.deepEqual(shownColumns([row([1])], [0, 1, 2]), [1]);
});

test('hiding a row never loses the saved order', () => {
  const saved = ['d', 'b', 'c', 'a'];
  const visible = ['a', 'd', 'c'];                      // b hidden, user drags a to the top
  const next = mergeOrder(saved, visible);
  assert.deepEqual(next, ['a', 'b', 'd', 'c']);         // b keeps its slot
  assert.deepEqual(ordered(['a', 'b', 'c', 'd'].map(id => ({ id })), next).map(p => p.id), next);
  assert.deepEqual(mergeOrder([], ['b', 'a']), ['b', 'a']);
  assert.deepEqual(mergeOrder(['b'], ['a', 'b']), ['a', 'b']);
});

test('plain signed-out omits a redundant note while specific reasons stay', async () => {
  const usage = createUsage([
    { id: 'plain', name: 'Plain', minIntervalMs: 0, async load() { throw new SourceError('signed-out'); } },
    { id: 'apikey', name: 'API', minIntervalMs: 0, async load() { throw new SourceError('signed-out', 'Signed in with an API key.'); } },
  ]);
  const plain = await usage.load('plain');
  const apikey = await usage.load('apikey');
  assert.equal(plain.status, 'signed-out');
  assert.equal(plain.error, null);
  assert.equal(apikey.status, 'signed-out');
  assert.equal(apikey.error, 'Signed in with an API key.');
});
