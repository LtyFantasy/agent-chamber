const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { superviseDesktop } = require('../dist/desktop');

function setup() {
  const events = [];
  let done;
  const ended = new Promise((resolve) => {
    done = resolve;
  });
  const controller = new AbortController();
  const bridge = {
    clients: 0,
    address: 'local',
    codex: { url: 'test', token: 'test' },
    exited: new Promise(() => {}),
    close: async () => events.push('closed'),
  };
  const acquire = async (address, scope) => {
    assert.equal(scope, 'User');
    assert.equal(address, 'local');
    return {
      ended,
      release: async () => {
        events.push('restore');
        done(true);
      },
    };
  };
  return { bridge, events, controller, options: { signal: controller.signal }, acquire, done };
}

test('one launch waits for the local peer, restores before discovery, drains after revoke', async () => {
  const { bridge, events, options, acquire } = setup();
  let called;
  const entered = new Promise((resolve) => {
    called = resolve;
  });
  const work = superviseDesktop(
    bridge,
    { ...options, singleLaunch: true },
    async ({ signal }) => {
      assert.equal(signal.aborted, false);
      events.push('connected');
      called();
    },
    acquire,
  );
  await delay(10);
  assert.deepEqual(events, []);
  bridge.clients = 1;
  await entered;
  await delay(10);
  assert.deepEqual(events, ['restore', 'connected']);
  bridge.clients = 0;
  await work;
  assert.deepEqual(events, ['restore', 'connected', 'closed']);
});

test('cancel before connection restores only this lease and never enumerates', async () => {
  const { bridge, events, controller, options, acquire } = setup();
  const work = superviseDesktop(
    bridge,
    options,
    async () => assert.fail('unexpected discovery'),
    acquire,
  );
  controller.abort();
  await work;
  assert.deepEqual(events, ['restore', 'closed']);
});

test('an existing setting or watcher exit blocks remote access', async () => {
  const { bridge, events, options, acquire, done } = setup();
  const run = async () => assert.fail('no discovery');
  await assert.rejects(
    superviseDesktop(bridge, options, run, async () => {
      throw Error('occupied');
    }),
    /occupied/,
  );
  assert.deepEqual(events, ['closed']);
  const work = superviseDesktop(bridge, options, run, acquire);
  done(false);
  await assert.rejects(work, /helper exited/);
  assert.deepEqual(events, ['closed', 'restore', 'closed']);
});
