import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import claude, { clearBackoffs, parseRetryAfter } from '../src/providers/claude.mjs';
import codex from '../src/providers/codex.mjs';
import opencode from '../src/providers/opencode.mjs';
import antigravity from '../src/providers/antigravity.mjs';
import { normalizeReading } from '../src/provider.mjs';
import { groupMeters } from '../ui/model.mjs';

const MINUTE = 60_000;

async function fakeScript(t, name, body) {
  const dir = await mkdtemp(join(tmpdir(), 'adapter-bin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, name);
  await writeFile(file, `#!${process.execPath}\n${body}\n`);
  await chmod(file, 0o755);
  return { dir, file };
}

test('Claude handles precise usage, locks and additional weekly windows', () => {
  const reading = claude.parse({
    five_hour: { utilization: 98, locked_reason: 'paused' },
    seven_day: { utilization: 37, utilization_precise: 37.3 },
    seven_day_oauth_apps: { utilization: 11 },
  }, 'pro');
  const result = normalizeReading(claude, reading, 0);
  assert.equal(result.plan, 'Pro');
  assert.equal(result.meters[0].limited, true);
  assert.equal(result.meters[1].usedPct, 37.3);
  assert.equal(groupMeters(result).extra[0].usedPct, 11);
});

test('Claude shows each model-scoped weekly limit as its own row, and nothing without one', () => {
  const base = { five_hour: { utilization: 10 }, seven_day: { utilization: 26 } };
  const scoped = (display_name, percent, extra) => ({ kind: 'weekly_scoped', group: 'weekly', percent,
    resets_at: '2030-01-04T10:00:00+00:00', scope: { model: { id: null, display_name } }, ...extra });
  const result = normalizeReading(claude, claude.parse({ ...base, limits: [
    { kind: 'session', percent: 10, scope: null },
    { kind: 'weekly_all', percent: 26, scope: null },
    scoped('Fable', 43, { is_active: true }),
    scoped('Another model', 0, { is_active: false }),
    scoped(undefined, 7, { scope: { model: { id: 'model-id' } } }),
    scoped(undefined, 5, { scope: null }),                 // nothing to call it
    scoped('Unmeasured', null),
  ] }, 'max'), 0);
  const { groups, extra } = groupMeters(result);
  assert.deepEqual([...groups.keys()], ['Max', 'Fable', 'Another model', 'model-id']);
  assert.deepEqual(groups.get('Fable').map(meter => meter?.usedPct ?? null), [null, 43, null]);
  assert.equal(groups.get('Fable')[1].resetsAt, '2030-01-04T10:00:00.000Z');
  assert.equal(extra.length, 0);
  for (const limits of [undefined, null, [], {}, [null]]) {
    assert.equal(claude.parse({ ...base, limits }, 'pro').meters.length, 2);
  }
});

test('Claude supports Ultra responses without five_hour and deduplicates legacy seven_day_sonnet', async () => {
  clearBackoffs();
  const ultra = await claude.load(undefined, {
    readJSON: async () => ({}),
    readToken: async () => ({ accessToken: 'fake', accountUuid: 'u1', subscriptionType: 'ultra' }),
    getJSON: async () => ({
      status: 200,
      ok: true,
      headers: new Headers(),
      body: {
        seven_day: { utilization: 14, resets_at: '2030-01-05T00:00:00Z' },
        seven_day_sonnet: { utilization: 22, resets_at: '2030-01-05T00:00:00Z' },
      },
    }),
  });
  const norm = normalizeReading(claude, ultra, 0);
  const { groups } = groupMeters(norm);
  assert.deepEqual([...groups.keys()], ['Ultra', 'Sonnet']);
  assert.equal(groups.get('Ultra')[0], null);
  assert.equal(groups.get('Ultra')[1].usedPct, 14);
  assert.equal(groups.get('Sonnet')[1].usedPct, 22);

  // When limits[] already has a Sonnet weekly_scoped entry, legacy seven_day_sonnet is not duplicated.
  const deduped = claude.parse({
    seven_day: { utilization: 14 },
    seven_day_sonnet: { utilization: 22 },
    limits: [{ kind: 'weekly_scoped', percent: 25, scope: { model: { id: 'claude-sonnet', display_name: 'Sonnet' } } }],
  }, 'ultra');
  assert.equal(deduped.meters.filter(m => m.group === 'Sonnet').length, 1);
  assert.equal(deduped.meters.find(m => m.group === 'Sonnet').usedPct, 25);
});

test('Claude parses Retry-After headers and applies capped exponential per-account 429 backoff', async t => {
  t.after(clearBackoffs);
  clearBackoffs();

  const baseNow = Date.parse('2030-01-01T12:00:00Z');
  assert.equal(parseRetryAfter(new Headers({ 'retry-after': '120' }), baseNow, 1), 120_000);
  assert.equal(parseRetryAfter(new Headers({ 'retry-after': '9999' }), baseNow, 1), 60 * MINUTE);
  assert.equal(
    parseRetryAfter(new Headers({
      'date': 'Tue, 01 Jan 2030 12:00:00 GMT',
      'retry-after': 'Tue, 01 Jan 2030 12:15:00 GMT',
    }), baseNow, 1),
    15 * MINUTE,
  );
  assert.equal(
    parseRetryAfter(new Headers({
      'date': 'Tue, 01 Jan 2030 12:00:00 GMT',
      'retry-after': 'Tue, 01 Jan 2030 15:00:00 GMT',
    }), baseNow, 1),
    60 * MINUTE,
  );
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6].map(n => parseRetryAfter(new Headers({ 'retry-after': 'bad' }), baseNow, n)),
    [5, 10, 20, 40, 60, 60].map(m => m * MINUTE),
  );

  let now = baseNow;
  let calls = { main: 0, work: 0 };
  let mode = { main: '429-header', work: 'ok' };
  const makeDeps = (which) => ({
    clock: () => now,
    readJSON: async () => ({
      oauthAccount: { accountUuid: which },
      cachedUsageUtilization: {
        accountUuid: which,
        fetchedAtMs: baseNow - MINUTE,
        utilization: { seven_day: { utilization: 31 } },
      },
    }),
    readToken: async () => ({ accessToken: 'fake-' + which, accountUuid: which, subscriptionType: 'pro' }),
    getJSON: async () => {
      calls[which]++;
      if (mode[which] === '429-header') {
        return { status: 429, ok: false, body: null, headers: new Headers({ 'retry-after': '180' }) };
      }
      if (mode[which] === '429-none') {
        return { status: 429, ok: false, body: null, headers: new Headers() };
      }
      return { status: 200, ok: true, body: { seven_day: { utilization: 40 } }, headers: new Headers() };
    },
  });

  // First 429 uses Retry-After (3m) and returns stored disk fallback (works without five_hour).
  const first = await claude.load({ service: 'main' }, makeDeps('main'));
  assert.equal(first.source.mode, 'stored');
  assert.equal(first.meters[0].usedPct, 31);
  assert.equal(calls.main, 1);

  // Calling again inside the 3m window must NOT hit the network.
  now += 2 * MINUTE;
  const cached = await claude.load({ service: 'main' }, makeDeps('main'));
  assert.equal(cached.source.mode, 'stored');
  assert.equal(calls.main, 1);

  // Another account is unaffected by main's backoff.
  const other = await claude.load({ service: 'work' }, makeDeps('work'));
  assert.equal(other.meters[0].usedPct, 40);
  assert.equal(calls.work, 1);

  // After Retry-After expires, another 429 without Retry-After uses failure step 2 (10m).
  now += 2 * MINUTE;
  mode.main = '429-none';
  await claude.load({ service: 'main' }, makeDeps('main'));
  assert.equal(calls.main, 2);
  now += 9 * MINUTE;
  await claude.load({ service: 'main' }, makeDeps('main'));
  assert.equal(calls.main, 2); // still backed off

  // After 10m expires, a 200 succeeds and resets backoff state.
  now += 2 * MINUTE;
  mode.main = 'ok';
  const live = await claude.load({ service: 'main' }, makeDeps('main'));
  assert.equal(live.meters[0].usedPct, 40);
  assert.equal(calls.main, 3);

  // Next 429 without header starts back at step 1 (5m), not 20m.
  mode.main = '429-none';
  await claude.load({ service: 'main' }, makeDeps('main'));
  assert.equal(calls.main, 4);
  now += 5 * MINUTE;
  mode.main = 'ok';
  await claude.load({ service: 'main' }, makeDeps('main'));
  assert.equal(calls.main, 5);
});

test('Codex parses app-server rate limits, extra model buckets and spend caps', () => {
  const primarySnapshot = {
    limitId: 'codex',
    limitName: null,
    planType: 'plus',
    primary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: 100 },
    secondary: { usedPercent: 29, windowDurationMins: 300, resetsAt: null },
    individualLimit: { unit: 'credits', limit: 'unlimited', used: '0', remainingPercent: 100, resetsAt: 200 },
    spendControlReached: false,
  };
  const reading = codex.parse({
    ordinaryUsageAllowed: true,
    rateLimits: primarySnapshot,
    rateLimitsByLimitId: {
      codex: primarySnapshot,
      spark: {
        limitId: 'spark',
        limitName: 'Spark',
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 300 },
        secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 400 },
        individualLimit: { unit: 'credits', limit: '100', used: '40', remainingPercent: 60, resetsAt: 500 },
        spendControlReached: false,
      },
    },
  });
  const result = normalizeReading(codex, reading, 0);
  const { groups, extra } = groupMeters(result);
  assert.equal(result.plan, 'ChatGPT Plus');
  assert.equal(result.meters[0].resetsAt, '1970-01-01T00:01:40.000Z');
  assert.deepEqual([...groups.keys()], ['ChatGPT Plus', 'Spark']);
  assert.equal(groups.get('ChatGPT Plus')[0].usedPct, 29);
  assert.equal(groups.get('ChatGPT Plus')[1].usedPct, 20);
  assert.equal(groups.get('Spark')[0].usedPct, 12);
  assert.equal(groups.get('Spark')[1].usedPct, 5);
  assert.equal(extra.length, 1);
  assert.equal(extra[0].usedPct, 40);
});

test('Codex puts each window length in its column', () => {
  const column = minutes => codex.parse({ rateLimits: { primary: { usedPercent: 1, windowDurationMins: minutes } } }).meters[0];
  // 30 days is the free plan's only limit.
  for (const [minutes, window] of [[299, '5h'], [300, '5h'], [10_080, 'weekly'],
    [40_320, 'monthly'], [43_200, 'monthly'], [44_640, 'monthly'],
    [1440, 'other'], [20_160, 'other'], [525_600, 'other'], [null, 'other']]) {
    assert.equal(column(minutes).window, window, String(minutes));
  }
  assert.equal(column(43_200).label, 'Monthly limit');
  assert.equal(column(1440).label, '1-day window');
  assert.equal(groupMeters(codex.parse({ rateLimits: { planType: 'free', primary: { usedPercent: 0, windowDurationMins: 43_200 } } }))
    .groups.get('ChatGPT Free')[2].usedPct, 0);
});

test('Codex loads via app-server JSON-RPC with CODEX_HOME and maps auth errors', async t => {
  const fakeCodex = await fakeScript(t, 'codex', `
    const fs = require('node:fs');
    const path = require('node:path');
    if (process.argv[2] !== 'app-server') process.exit(2);
    const mode = fs.readFileSync(path.join(process.env.CODEX_HOME, 'mode'), 'utf8').trim();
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
          process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'fake' } }) + '\\n');
        } else if (msg.method === 'account/read') {
          if (mode === 'signed-out') process.stdout.write(JSON.stringify({ id: msg.id, result: { account: null } }) + '\\n');
          else if (mode === 'apikey') process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'apiKey' } } }) + '\\n');
          else if (mode === 'expired') process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32603, message: 'Your access token could not be refreshed.' } }) + '\\n');
          else process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt', planType: 'pro' } } }) + '\\n');
        } else if (msg.method === 'account/rateLimits/read') {
          if (mode === 'apikey') process.exit(9); // must not be called for apiKey
          process.stdout.write(JSON.stringify({ id: msg.id, result: {
            ordinaryUsageAllowed: true,
            rateLimits: {
              limitId: 'codex',
              planType: 'pro',
              primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1700000000 },
              secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: 1700500000 },
            },
          } }) + '\\n');
        }
      }
    });
  `);

  const home = await mkdtemp(join(tmpdir(), 'codex-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const makeDir = async (name, mode) => {
    const dir = join(home, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'mode'), mode);
    return dir;
  };

  const okDir = await makeDir('ok', 'ok');
  const reading = normalizeReading(codex, await codex.load({ dir: okDir }, fakeCodex.file), 0);
  assert.equal(reading.plan, 'ChatGPT Pro');
  assert.equal(reading.meters[0].usedPct, 18);
  assert.equal(reading.meters[1].usedPct, 42);

  const outDir = await makeDir('out', 'signed-out');
  const apiDir = await makeDir('api', 'apikey');
  const expDir = await makeDir('exp', 'expired');
  await assert.rejects(() => codex.load({ dir: okDir }, null), err => err.status === 'not-installed');
  await assert.rejects(() => codex.load({ dir: join(home, 'missing') }, fakeCodex.file), err => err.status === 'signed-out');
  await assert.rejects(() => codex.load({ dir: outDir }, fakeCodex.file), err => err.status === 'signed-out' && !err.message);
  await assert.rejects(() => codex.load({ dir: apiDir }, fakeCodex.file), err => err.status === 'signed-out' && /API key/.test(err.message));
  await assert.rejects(() => codex.load({ dir: expDir }, fakeCodex.file), err => err.status === 'expired');
});

test('OpenCode preserves real zeroes, strips placeholder rolling resetsAt and handles EntitlementError', async () => {
  const reading = opencode.parse({ usage: { monthly: { percent: 0 } } });
  const [short, weekly, monthly] = groupMeters(reading).groups.get('Go');
  assert.equal(short, null);
  assert.equal(weekly, null);
  assert.equal(monthly.usedPct, 0);

  const serverDate = 'Thu, 31 Dec 2026 14:00:00 GMT';
  // Within ±5s of HTTP Date + 5h at 0% rolling -> stripped to null.
  const idle = opencode.parse({
    usage: {
      rolling: { percent: 0, resetsAt: '2026-12-31T19:00:03.000Z' },
      weekly: { percent: 0, resetsAt: '2027-01-04T00:00:00.000Z' },
    },
  }, serverDate);
  assert.equal(idle.meters[0].resetsAt, null);
  assert.equal(idle.meters[1].resetsAt, '2027-01-04T00:00:00.000Z');

  // Outside ±5s OR non-zero rolling keeps resetsAt.
  const active = opencode.parse({
    usage: { rolling: { percent: 5, resetsAt: '2026-12-31T19:00:00.000Z' } },
  }, serverDate);
  assert.equal(active.meters[0].resetsAt, '2026-12-31T19:00:00.000Z');
  const realZero = opencode.parse({
    usage: { rolling: { percent: 0, resetsAt: '2026-12-31T18:30:00.000Z' } },
  }, serverDate);
  assert.equal(realZero.meters[0].resetsAt, '2026-12-31T18:30:00.000Z');

  // HTTP 403 EntitlementError returns clear subscription message.
  const fakeAuth = async () => ({ 'opencode-go': { key: 'fake' } });
  await assert.rejects(
    () => opencode.load(undefined, {
      readJSON: fakeAuth,
      getJSON: async () => ({ status: 403, ok: false, body: { error: { type: 'EntitlementError' } }, headers: new Headers() }),
    }),
    err => err.status === 'signed-out' && err.message === 'No active OpenCode Go subscription.',
  );
  await assert.rejects(
    () => opencode.load(undefined, {
      readJSON: fakeAuth,
      getJSON: async () => ({ status: 403, ok: false, body: { error: { type: 'AuthError' } }, headers: new Headers() }),
    }),
    err => err.status === 'signed-out' && /no longer accepts/.test(err.message),
  );
});

test('Antigravity parses agy usage --json groups, skips disabled buckets and clears epoch resets', () => {
  const payload = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.74, reset_time: '2030-01-04T10:00:00Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.96, reset_time: '1970-01-01T00:00:00Z' },
              { id: 'gemini-disabled', window: 'monthly', remaining_fraction: 0, disabled: true, reset_time: '2030-02-01T00:00:00Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.91, reset_time: '2030-01-04T11:00:00Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: 0 },
            ],
          },
        ],
      },
    },
  };
  const result = normalizeReading(antigravity, antigravity.parse(payload), 0);
  const { groups } = groupMeters(result);
  assert.equal(result.plan, null);
  assert.equal(result.meters.length, 4);
  assert.equal(Math.round(groups.get('Gemini')[0].usedPct), 4);
  assert.equal(groups.get('Gemini')[0].resetsAt, null);
  assert.equal(Math.round(groups.get('Gemini')[1].usedPct), 26);
  assert.equal(groups.get('Gemini')[1].resetsAt, '2030-01-04T10:00:00.000Z');
  assert.equal(groups.get('Gemini')[2], null);
  assert.equal(Math.round(groups.get('Claude & GPT')[0].usedPct), 0);
  assert.equal(groups.get('Claude & GPT')[0].resetsAt, null);
  assert.equal(Math.round(groups.get('Claude & GPT')[1].usedPct), 9);
});

test('Antigravity loads via agy usage --json with auto-update disabled and classifies CLI errors', async t => {
  const ok = await fakeScript(t, 'agy', `
    if (process.argv[2] !== 'usage' || process.argv[3] !== '--json') process.exit(2);
    if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') process.exit(3);
    console.log(JSON.stringify({
      status: 'SUCCESS',
      command: { name: 'usage', data: { groups: [
        { name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.8, reset_time: '2030-01-01T12:00:00Z' }] },
      ] } },
    }));
  `);
  const signedOut = await fakeScript(t, 'agy', `
    console.error('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.');
    process.exit(1);
  `);
  const apiKey = await fakeScript(t, 'agy', `
    console.error('Error: Usage is not available when using a custom API key.');
    process.exit(1);
  `);
  const badJson = await fakeScript(t, 'agy', `console.log('not json');`);

  const reading = normalizeReading(antigravity, await antigravity.load(undefined, ok.file), 0);
  assert.equal(Math.round(reading.meters[0].usedPct), 20);
  await assert.rejects(() => antigravity.load(undefined, null), err => err.status === 'not-installed' && err.problem === 'Antigravity CLI not found');
  await assert.rejects(() => antigravity.load(undefined, signedOut.file), err => err.status === 'signed-out' && !err.message);
  await assert.rejects(() => antigravity.load(undefined, apiKey.file), err => err.status === 'signed-out' && /API key/.test(err.message));
  await assert.rejects(() => antigravity.load(undefined, badJson.file), err => err.status === 'unavailable');
});
