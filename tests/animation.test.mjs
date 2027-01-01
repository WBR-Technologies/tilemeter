import assert from 'node:assert/strict';
import test from 'node:test';
import { DURATION, resetClock, retarget, rowName, valueAt } from '../ui/model.mjs';

const running = tween => ({ ...tween, start: 1000 });

test('the first reading and reduced motion appear at once', () => {
  assert.equal(valueAt(retarget(undefined, 40, 0, false), 0), 40);
  assert.equal(valueAt(retarget(retarget(undefined, 40, 0), 90, 0, true), 0), 90);
});

test('an unchanged reading never restarts', () => {
  const tween = running(retarget(retarget(undefined, 10, 0), 50, 0));
  assert.equal(retarget(tween, 50, 1100), tween);
});

test('values ease up or down from what is shown and land exactly', () => {
  for (const [from, to] of [[20, 80], [80, 20]]) {
    const tween = retarget(retarget(undefined, from, 0), to, 0);
    assert.equal(valueAt(tween, 5000), from);              // waits for the first frame
    const steps = [0, .25, .5, .75, 1].map(t => valueAt(running(tween), 1000 + t * DURATION));
    assert.equal(steps[0], from);
    assert.equal(steps.at(-1), to);
    assert.deepEqual(steps, [...steps].sort((a, b) => from < to ? a - b : b - a));
  }
});

test('a second change mid-way continues from the value on screen', () => {
  const first = running(retarget(retarget(undefined, 0, 0), 100, 0));
  const middle = valueAt(first, 1200);
  assert.ok(middle > 0 && middle < 100);
  const second = retarget(first, 30, 1200);
  assert.equal(valueAt(second, 1200), middle);
  assert.equal(valueAt({ ...second, start: 2000 }, 2000 + DURATION), 30);
});

test('a change held before its start shows the old value', () => {
  const tween = { ...retarget(retarget(undefined, 70, 0), 5, 0), start: 2000 };
  assert.equal(valueAt(tween, 1800), 70);
});

test('a reset reads as a clock time, naming the day unless it is today', () => {
  const at = (...parts) => new Date(2030, ...parts);
  const now = at(0, 2, 9, 0).getTime();                       // Wednesday 2 January
  const show = (reset, hour12) => resetClock(reset.toISOString(), now, hour12).replace(/\s+/g, ' ');
  assert.equal(show(at(0, 2, 15, 45), true), '3:45 PM');
  assert.equal(show(at(0, 2, 15, 45), false), '15:45');
  assert.equal(show(at(0, 3, 0, 5), false), 'Thu 00:05');
  assert.equal(show(at(0, 8, 22, 45), true), 'Tue 10:45 PM');
  assert.equal(show(at(0, 9, 22, 45), true), 'Jan 9 10:45 PM'); // a week on, "Wed" would mislead
  assert.equal(show(at(0, 1, 23, 0), false), 'Jan 1 23:00');
  assert.equal(resetClock(null, now, true), '');
});

test('rows with an account say which', () => {
  assert.equal(rowName({ name: 'Tool' }), 'Tool');
  assert.equal(rowName({ name: 'Tool', account: 'work' }), 'Tool (work)');
});
