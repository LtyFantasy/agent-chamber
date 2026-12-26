const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtempSync, mkdirSync, rmSync, realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket, WebSocketServer } = require('ws');
const { startBridge } = require('../dist/desktop/bridge');
const engine = require('../dist/desktop/engine');
const { prepareDesktopHost, desktopClient } = require('../dist/desktop/client');
const { activeHost, serveDesktop } = require('../dist/desktop/host');
const { dpapi } = require('../dist/pairing');
const { withTransports } = require('../dist/codex-access');

async function denied(peer) {
  const client = new WebSocket(peer.url, { headers: { Authorization: 'Bearer ' + peer.token } });
  client.on('error', () => {});
  const [, res] = await once(client, 'unexpected-response');
  assert.equal(res.statusCode, 403);
  res.destroy();
  client.terminate();
}

async function until(predicate) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await delay(25);
  }
  assert.fail('Waiting for local bridge');
}

async function fakeEngine(t) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.mock.method(engine, 'launchEngine', async () => ({
    exited: new Promise(() => {}),
    check: { verify: async () => false },
    live: () => true,
    async connection() {
      const ws = new WebSocket('ws://127.0.0.1:' + server.address().port);
      await once(ws, 'open');
      return ws;
    },
    async close() {
      for (const client of server.clients) client.terminate();
      server.close();
    },
  }));
  return startBridge({}, '', {});
}

test('an unbound waiting bridge checks for a newly connected CLI immediately before claiming', async () => {
  const ctl = new AbortController();
  let checks = 0;
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), 'rh20-claim-'));
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    await withTransports(
      [],
      { codex: 'discover', signal: ctl.signal },
      async (signal, source) => {
        source.enable();
        await until(() => source.canResume());
        const peer = await source.resume(home, signal, () => true);
        assert.equal(peer.codex.proxy, 'existing');
        assert.equal(checks, 2);
      },
      async ({ onWaiting, signal }) => {
        onWaiting(
          () => true,
          () => assert.fail('must not claim a second runtime'),
        );
        await once(signal, 'abort');
      },
      { codexBinding: () => 'unbound' },
      async () =>
        ++checks === 1 ? { kind: 'desktop' } : { kind: 'proxy', transport: { proxy: 'existing' } },
    );
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
});

test('separate remote route requires a valid ticket and expires with its worker pipe', async (t) => {
  const bridge = await fakeEngine(t);
  t.after(() => bridge.close());
  await denied(bridge.codex);
  const scope = new AbortController();
  const peer = bridge.remoteWorker(scope.signal);
  assert.equal(bridge.retireIfIdle(), false);
  assert.equal(bridge.workerAttached, false);
  await denied({ ...peer, token: randomUUID() });
  await denied(bridge.codex);
  const ws = new WebSocket(peer.url, { headers: { Authorization: 'Bearer ' + peer.token } });
  await once(ws, 'open');
  assert.equal(bridge.workerAttached, true);
  assert.equal(bridge.clients, 0);
  await denied(bridge.codex);
  const closed = once(ws, 'close');
  scope.abort();
  await closed;
  await denied(peer);
  await until(() => bridge.retireIfIdle());
  assert.throws(() => bridge.remoteWorker(new AbortController().signal));
});

test(
  'the waiting bridge can authorize only the current launch and rejoin a verified worker',
  {
    skip: process.platform !== 'win32',
    timeout: 60000,
  },
  async (t) => {
    const home = mkdtempSync(join(realpathSync.native(tmpdir()), 'rh20-worker-'));
    const root = join(home, 'background');
    mkdirSync(root);
    const db = new DatabaseSync(join(root, 'control.sqlite'));
    const saved = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    const launch = randomUUID();
    db.exec(
      'CREATE TABLE lifecycle(slot INTEGER PRIMARY KEY,requested TEXT,enabled INTEGER,reason TEXT)',
    );
    prepareDesktopHost(db);
    db.prepare('INSERT INTO lifecycle VALUES(1,?,1,NULL)').run(launch);
    const bridge = await fakeEngine(t);
    const identity = { id: randomUUID(), home, endpointId: randomUUID() };
    const host = new AbortController();
    const done = serveDesktop(root, launch, identity, host.signal, {
      start: async () => bridge,
      acquire: async () => ({ ended: new Promise(() => {}), release: async () => {} }),
      protect: (bytes) => dpapi('Protect', bytes),
    });
    t.after(async () => {
      host.abort();
      await done;
      if (saved === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = saved;
      db.close();
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    });
    await until(() => activeHost(root, db));
    const attach = async (worker, serve) => {
      const client = desktopClient(db, home, worker, identity, '', assert.fail);
      const signal = new AbortController().signal;
      return withTransports(
        [],
        { codex: 'discover', signal, desktopClient: client },
        async (_, source) => {
          source.enable();
          await serve(source, signal);
        },
        undefined,
        { codexBinding: () => 'ws' },
      );
    };
    await attach(randomUUID(), async (source, signal) => {
      await until(() => source.canResume());
      assert.equal(await source.resume(home, signal, () => true), undefined);
      assert.equal(bridge.workerAttached, false);
    });
    let issued;
    await attach(launch, async (source, signal) => {
      await until(() => source.canResume());
      assert.equal(source(), undefined);
      assert.equal(await source.resume(home, signal, () => false), undefined);
      issued = await source.resume(home, signal, () => true);
      assert.ok(issued?.codex.managed);
      const ws = new WebSocket(issued.codex.url, {
        headers: { Authorization: 'Bearer ' + issued.codex.token },
      });
      await once(ws, 'open');
      assert.equal(bridge.workerAttached, true);
      assert.equal(bridge.clients, 0);
      ws.terminate();
    });
    await until(() => issued.signal.aborted);
    await denied(issued.codex);
    await attach(launch, async (source) => {
      await until(source);
      assert.notEqual(source().codex.url, issued.codex.url);
      assert.equal(bridge.clients, 0);
    });
  },
);

test(
  'the signed Store engine accepts explicit worker attachment before the desktop handshake',
  {
    skip: process.platform !== 'win32' || process.env.CHAMBER_TEST_STORE !== '1',
    timeout: 60000,
  },
  async (t) => {
    const { isolatedEnv } = await import('../../../scripts/codex-live-probe.mjs');
    const { discoverDesktop } = require('../dist/desktop/windows');
    const { CodexRpc } = require('../dist/codex-rpc');
    const home = mkdtempSync(join(realpathSync.native(tmpdir()), 'rh20-store-'));
    const stop = new AbortController();
    let bridge, client;
    t.after(async () => {
      client?.close();
      stop.abort();
      await bridge?.close();
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    });
    bridge = await startBridge(await discoverDesktop(), home, isolatedEnv(home));
    await denied(bridge.codex);
    const peer = bridge.remoteWorker(stop.signal);
    client = new CodexRpc(
      peer,
      () => {},
      () => {},
    );
    assert.equal(await client.initialize(), home);
    assert.deepEqual((await client.call('thread/loaded/list', {})).data, []);
    assert.equal(bridge.clients, 0);
    assert.equal(bridge.workerAttached, true);
    await denied(bridge.codex);
    stop.abort();
    await denied(peer);
  },
);
