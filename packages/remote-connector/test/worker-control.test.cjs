/** RH-05b. Use actual pipe and directory notifications, a virtual clock only for scheduling. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setImmediate: flush, setTimeout: delay } = require('node:timers/promises');
const { updateClock } = require('../dist/update-clock');
const { notifyWorker, observeControl } = require('../dist/worker-control');

const hour = 3600000;
function schedule(t, poll) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const clock = updateClock(poll);
  t.after(() => clock.close());
  clock.wake();
  return clock;
}

test('first check after 15s, then six hours, with one retry after 30 minutes on failure', async (t) => {
  let calls = 0;
  const clock = schedule(t, async () => {
    calls++;
    if (calls === 2) return false;
    if (calls === 3) throw Error('offline');
    return true;
  });
  for (const [index, period] of [15000, 6 * hour, hour / 2, hour / 2, 6 * hour].entries()) {
    t.mock.timers.tick(period - 1);
    clock.wake();
    assert.equal(calls, index);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(calls, index + 1);
  }
  clock.close();
  clock.wake();
  t.mock.timers.tick(24 * hour);
  assert.equal(calls, 5);
});

test('one catch-up after sleep, no concurrent checks and no rearming after shutdown', async (t) => {
  let calls = 0;
  let finish;
  const clock = schedule(t, () => {
    calls++;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  t.mock.timers.setTime(Date.now() + 24 * hour);
  clock.wake();
  t.mock.timers.tick(1);
  assert.equal(calls, 1);
  t.mock.timers.tick(24 * hour);
  clock.wake();
  assert.equal(calls, 1);
  clock.close();
  finish(true);
  await flush();
  t.mock.timers.tick(24 * hour);
  assert.equal(calls, 1);
});

test('legacy writes wake only for the control database; closing cancels callbacks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'chamber-watch-'));
  let wakes = 0;
  const close = observeControl(dir, randomUUID(), () => wakes++);
  t.after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, 'worker.lock'), '');
  await delay(50);
  assert.equal(wakes, 0);
  writeFileSync(join(dir, 'control.sqlite-journal'), 'commit');
  for (let i = 0; i < 100 && !wakes; i++) await delay(10);
  assert.ok(wakes > 0);
  close();
  const seen = wakes;
  writeFileSync(join(dir, 'control.sqlite'), 'closed');
  await delay(50);
  assert.equal(wakes, seen);
});

test(
  'a pipe alone wakes only the addressed launch without any file write',
  {
    skip: !['win32', 'linux', 'darwin'].includes(process.platform),
  },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'chamber-control-'));
    const id = randomUUID();
    let wakes = 0;
    const close = observeControl(dir, id, () => wakes++);
    t.after(() => {
      close();
      rmSync(dir, { recursive: true, force: true });
    });
    notifyWorker(randomUUID());
    notifyWorker(null);
    await delay(50);
    assert.equal(wakes, 0);
    notifyWorker(id);
    for (let i = 0; i < 100 && !wakes; i++) await delay(10);
    assert.equal(wakes, 1);
  },
);
