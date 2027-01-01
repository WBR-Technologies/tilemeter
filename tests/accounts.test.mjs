import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDashboard } from '../src/http.mjs';
import { SourceError } from '../src/provider.mjs';
import claude, { keychainService } from '../src/providers/claude.mjs';
import codex from '../src/providers/codex.mjs';
import { createUsage } from '../src/usage.mjs';

// Made-up folders and ids only; nothing here reads this Mac's own sign-ins.
async function fakeHome(t, files) {
  const home = await mkdtemp(join(tmpdir(), 'accounts-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(home, path, '..'), { recursive: true });
    await writeFile(join(home, path), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return home;
}
const claudeAccount = (accountUuid, organizationUuid = 'org') => ({ oauthAccount: { accountUuid, organizationUuid, emailAddress: 'someone@example.com' } });
const jwt = claims => 'x.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.x';
const codexAccount = (sub, account_id = 'team') => ({ auth_mode: 'chatgpt', tokens: { account_id, access_token: jwt({ sub }) } });

test('Claude finds one row per signed-in folder and labels it from the folder name', async t => {
  const home = await fakeHome(t, {
    '.claude.json': claudeAccount('me'),
    '.claude/settings.json': {},
    '.claude-work/.claude.json': claudeAccount('work'),
    '.claude-Studio/.claude.json': claudeAccount('studio'),
    '.claude-copy/.claude.json': claudeAccount('me'),                // same account again
    '.claude-team/.claude.json': claudeAccount('me', 'other-org'),   // same person, other limits
    '.claude-empty/notes.txt': '',
    '.claude-broken/.claude.json': '{',
    '.claude-signed-out/.claude.json': {},
    'elsewhere/client/.claude.json': claudeAccount('client'),
  });
  const found = await claude.accounts(home, { CLAUDE_CONFIG_DIR: join(home, 'elsewhere/client') });
  assert.deepEqual(found.map(a => a.label), [null, 'client', 'Studio', 'team', 'work']);
  assert.equal(found[0].key, '');
  assert.equal(found[0].service, 'Claude Code-credentials');
  assert.equal(found[4].service, keychainService(join(home, '.claude-work')));
  assert.match(found[4].key, /^[0-9a-f]{8}$/);
  assert.match(keychainService('/Users/sample/.claude-work'), /^Claude Code-credentials-[0-9a-f]{8}$/);
  assert.equal(JSON.stringify(found.map(({ key, label }) => [key, label])).includes('example.com'), false);
});

test('Codex finds accounts by sign-in, including members of one workspace', async t => {
  const home = await fakeHome(t, {
    '.codex/auth.json': codexAccount('me'),
    '.codex-work/auth.json': codexAccount('colleague'),
    '.codex-again/auth.json': codexAccount('me'),
    '.codex-api/auth.json': { auth_mode: 'apikey', OPENAI_API_KEY: 'made-up' },
    '.codex-empty/config.toml': '',
  });
  const found = await codex.accounts(home, {});
  assert.deepEqual(found.map(a => [a.label, a.dir === join(home, '.codex')]), [[null, true], ['work', false]]);
  const moved = await codex.accounts(home, { CODEX_HOME: join(home, '.codex-again') });
  assert.equal(moved.length, 2);
});

test('Codex lists one account signed in twice as one row', async t => {
  // Every `codex login` writes a new login_owner_id, and sign-in methods can differ in `sub`.
  const login = (sub, login_owner_id) => ({ auth_mode: 'chatgpt', tokens: {
    account_id: 'team', login_owner_id, id_token: jwt({ sub, 'https://api.openai.com/auth': { chatgpt_user_id: 'me' } }),
  } });
  const home = await fakeHome(t, {
    '.codex/auth.json': login('password', 'first'),
    '.codex-work/auth.json': login('google', 'second'),
  });
  assert.deepEqual((await codex.accounts(home, {})).map(a => a.label), [null]);
});

test('no sign-in anywhere means no accounts', async t => {
  const home = await fakeHome(t, { '.claude/settings.json': {}, '.codex/config.toml': '' });
  assert.deepEqual(await claude.accounts(home, {}), []);
  assert.deepEqual(await codex.accounts(home, {}), []);
});

test('the usual row stays when only another folder has an account', async t => {
  // Signed out for Claude; an API key, a keyring sign-in or an unreadable file for Codex.
  const usual = [
    [claude, { '.claude.json': {}, '.claude-work/.claude.json': claudeAccount('work') }],
    [claude, { '.claude/settings.json': {}, '.claude-work/.claude.json': claudeAccount('work') }],
    [codex, { '.codex/auth.json': { auth_mode: 'apikey', OPENAI_API_KEY: 'made-up' }, '.codex-work/auth.json': codexAccount('work') }],
    [codex, { '.codex/config.toml': '', '.codex-work/auth.json': codexAccount('work') }],
    [codex, { '.codex/auth.json': '{', '.codex-work/auth.json': codexAccount('work') }],
  ];
  for (const [provider, files] of usual) {
    const found = await provider.accounts(await fakeHome(t, files), {});
    assert.deepEqual(found.map(a => [a.key === '', a.label, a.owner === null]), [[true, null, true], [false, 'work', false]]);
  }
});

test('a usual location that was never set up gets no row', async t => {
  const home = await fakeHome(t, { '.claude-work/.claude.json': claudeAccount('work'), '.codex-work/auth.json': codexAccount('work') });
  for (const provider of [claude, codex]) {
    assert.deepEqual((await provider.accounts(home, {})).map(a => a.label), ['work']);
  }
});

test('an API-key default keeps its note beside the other Codex account', async t => {
  const home = await fakeHome(t, {
    '.codex/auth.json': { auth_mode: 'apikey', OPENAI_API_KEY: 'made-up' },
    '.codex-work/auth.json': codexAccount('work'),
  });
  const binDir = await mkdtemp(join(tmpdir(), 'codex-bin-'));
  t.after(() => rm(binDir, { recursive: true, force: true }));
  const fakeCodex = join(binDir, 'codex');
  await writeFile(fakeCodex, `#!${process.execPath}
    const fs = require('node:fs');
    const path = require('node:path');
    let buf = '';
    process.stdin.on('data', chunk => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\\n')) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
        } else if (msg.method === 'account/read') {
          const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), 'utf8'));
          const account = auth.auth_mode === 'apikey' ? { type: 'apiKey' } : { type: 'chatgpt', planType: 'plus' };
          process.stdout.write(JSON.stringify({ id: msg.id, result: { account } }) + '\\n');
        } else if (msg.method === 'account/rateLimits/read') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: {
            rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 15, windowDurationMins: 300 } },
          } }) + '\\n');
        }
      }
    });
  `);
  await chmod(fakeCodex, 0o755);

  const usage = createUsage([{
    ...codex,
    installed: undefined,
    accounts: () => codex.accounts(home, {}),
    load: (account) => codex.load(account, fakeCodex),
  }]);
  const rows = await usage.installed();
  assert.deepEqual(rows.map(row => row.account), [undefined, 'work']);
  assert.equal(rows[0].id, 'codex');
  const reading = await usage.load('codex');
  assert.equal(reading.status, 'signed-out');
  assert.match(reading.error, /API key/);
  const work = await usage.load(rows[1].id);
  assert.equal(work.status, 'ok');
  assert.equal(work.meters[0].usedPct, 15);
});

function fake(state) {
  return {
    id: 'tool', name: 'Tool', minIntervalMs: 60_000,
    async accounts() { return state.accounts; },
    async load(account) {
      if (state.fail) throw new SourceError('unavailable');
      return { meters: [{ window: 'weekly', usedPct: account ? state.used[account.owner] : 1 }] };
    },
  };
}
const account = (key, owner) => ({ key, label: key || null, owner });

test('the usual account stays unlabeled; extra folders carry their folder label', async t => {
  const state = { accounts: [account('', 'a')], used: { a: 10, b: 20 } };
  const dashboard = createDashboard([fake(state)]).listen(0, '127.0.0.1');
  t.after(() => dashboard.close());
  await once(dashboard, 'listening');
  const read = path => fetch('http://127.0.0.1:' + dashboard.address().port + path).then(r => r.ok ? r.json() : r.status);

  assert.deepEqual(await read('/api/providers'), [{ id: 'tool', name: 'Tool', icon: null, windows: null }]);
  state.accounts = [account('', 'a'), account('abc123', 'b')];
  assert.deepEqual((await read('/api/providers')).map(p => [p.id, p.account]), [['tool', undefined], ['tool-abc123', 'abc123']]);
  assert.equal((await read('/api/usage/tool-abc123')).meters[0].usedPct, 20);
  assert.equal((await read('/api/usage/tool')).meters[0].usedPct, 10);
  assert.equal((await read('/api/usage')).providers.length, 2);
  assert.equal(await read('/api/usage/tool-nobody'), 404);
});

test('numbers read for one account are never shown for the next', async () => {
  const state = { accounts: [account('', 'a')], used: { a: 10, b: 20 } };
  let time = 0;
  const usage = createUsage([fake(state)], () => time);
  await usage.installed();
  assert.equal((await usage.load('tool')).meters[0].usedPct, 10);

  // Signing out and back in as the same account keeps the reading.
  state.accounts = [];
  await usage.installed();
  state.accounts = [account('', 'a')];
  assert.equal((await usage.installed())[0].revision, undefined);

  state.accounts = [account('', 'b')];
  state.fail = true;
  assert.equal((await usage.installed())[0].revision, 1);
  time += 1; // well inside the cache interval
  const reading = await usage.load('tool');
  assert.equal(reading.status, 'unavailable');
  assert.deepEqual(reading.meters, []);
});

test('a row keeps its id when another account signs out', async () => {
  const state = { accounts: [account('', 'a'), account('abc123', 'b')], used: {} };
  const usage = createUsage([fake(state)]);
  await usage.installed();
  state.accounts = [account('abc123', 'b')];
  assert.deepEqual((await usage.installed()).map(p => [p.id, p.account]), [['tool-abc123', 'abc123']]);
});

test('a provider whose account search fails still has its row', async t => {
  t.mock.method(console, 'error', () => {});
  const usage = createUsage([{ ...fake({}), accounts: async () => { throw new Error('no'); } }]);
  assert.deepEqual((await usage.installed()).map(p => p.id), ['tool']);
});
