const test = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { discoverDesktop } = require('../dist/desktop/windows');
const { nodePeer } = require('./desktop-fixture.cjs');
const { startBridge, serverEnvironment } = require('../dist/desktop/bridge');
const { chamberOrigin } = require('../dist/origin');

test('only HTTPS and local development origins can receive device credentials', () => {
  assert.equal(chamberOrigin('http://localhost:1234').port, '1234');
  for (const invalid of [
    'http://example.org',
    'https://user:pass@example.org',
    'https://example.org/redirect',
    'https://example.org/?key=2',
  ])
    assert.throws(() => chamberOrigin(invalid));
});
test('the model and its tools cannot inherit a connector token or stale server path', () => {
  assert.deepEqual(
    serverEnvironment({
      PATH: 'tools',
      CODEX_HOME: 'profile',
      CODEX_APP_SERVER_WS_URL: 'old',
      chamber_pairing_code: 'secret',
      CHAMBER_CODEX_WS_TOKEN: 'secret',
      RH_TEST: 'no',
    }),
    { PATH: 'tools', CODEX_HOME: 'profile' },
  );
});

const run = process.platform === 'win32' && process.env.CHAMBER_TEST_STORE === '1';
test(
  'isolated Store server verifies image and both ends of the loopback connection',
  { skip: !run, timeout: 60000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'chamber-test-desktop-'));
    let bridge, desktop;
    t.after(async () => {
      desktop?.terminate();
      await bridge?.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    });
    const install = await discoverDesktop();
    // Only this isolated fixture trusts the actual test-process image on the desktop side.
    bridge = await startBridge(
      install,
      dir,
      {
        ...process.env,
        CODEX_HOME: dir,
      },
      undefined,
      nodePeer,
    );

    const deny = new WebSocket(bridge.address + '-wrong');
    deny.on('error', () => {});
    const [, res] = await once(deny, 'unexpected-response');
    assert.equal(res.statusCode, 403);
    res.destroy();
    deny.terminate();
    for (let id = 1; id <= 3; ++id) {
      const start = performance.now();
      desktop = new WebSocket(bridge.address, { handshakeTimeout: 12000 });
      await once(desktop, 'open');
      const elapsed = performance.now() - start;
      t.diagnostic('Store desktop handshake ' + id + ': ' + Math.round(elapsed) + ' ms');
      assert.ok(elapsed < 12000);
      assert.equal(bridge.clients, 1);
      assert.equal(bridge.retireIfIdle(), false);
      desktop.send(
        JSON.stringify({
          method: 'initialize',
          id,
          params: { clientInfo: { name: 'chamber_desktop_test', version: '1' }, capabilities: {} },
        }),
      );
      const [data] = await once(desktop, 'message');
      const reply = JSON.parse(data);
      assert.equal(reply.id, id);
      assert.ok(reply.result);
      desktop.close();
      await once(desktop, 'close');
      for (let wait = 0; bridge.clients && wait < 100; wait++) await delay(20);
      assert.equal(bridge.clients, 0);
    }
    // Once the user has joined, even a short disconnect cannot transfer ownership.
    assert.equal(bridge.retireIfIdle(), false);
  },
);

test(
  'a valid Store route still rejects any desktop image except the selected application',
  { skip: !run, timeout: 60000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'chamber-test-desktop-deny-'));
    let bridge, desktop;
    t.after(async () => {
      desktop?.terminate();
      await bridge?.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    });
    const install = await discoverDesktop();
    assert.notEqual(install.app.toLowerCase(), process.execPath.toLowerCase());
    bridge = await startBridge(install, dir, { ...process.env, CODEX_HOME: dir });
    desktop = new WebSocket(bridge.address, { handshakeTimeout: 12000 });
    desktop.on('error', () => {});
    const [, res] = await once(desktop, 'unexpected-response');
    assert.equal(res.statusCode, 403);
    res.destroy();
    assert.equal(bridge.clients, 0);
  },
);
