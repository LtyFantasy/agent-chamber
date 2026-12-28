/**
 * RH-05d · Windows only, pnpm build first. Real Store engine, separate processes,
 * DPAPI, local lease and device journal. No user setting, real model or login.
 */
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { WebSocket, WebSocketServer } = require('ws');
const { desktopClient, prepareDesktopHost } = require('../dist/desktop/client');
const { serveDesktop } = require('../dist/desktop/host');
const { startBridge } = require('../dist/desktop/bridge');
const { discoverDesktop } = require('../dist/desktop/windows');
const { DesktopPeerVerifier } = require('../dist/desktop/peer');
const { acquireDesktopLease } = require('../dist/desktop/lease');
const { dpapi, pairConnector } = require('../dist/pairing');
const { authorizationFixture } = require('../test/authorization-fixture.cjs');
const { runConnector } = require('../dist/connector');

async function child(role) {
  const [{ root, stateDir, identity, launch, store, cwd }] = await once(process, 'message');
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  process.once('disconnect', stop);
  if (role === 'bridge') {
    let registered = store;
    process.on('message', (msg) => {
      if (msg === 'new-package') {
        registered = { ...store, version: store.version + '-next' };
        process.send({ registered: true });
      }
    });
    await serveDesktop(root, launch, identity, ctl.signal, {
      async start(report) {
        return startBridge(
          store,
          cwd,
          process.env,
          report,
          (image, pid) => {
            const engine = new DesktopPeerVerifier(image, pid);
            // Substitute only the parent Node process for the actual ChatGPT window.
            const desktop = new DesktopPeerVerifier({ codex: process.execPath }, process.ppid);
            process.send({ engine: pid });
            return {
              verify: (role, local, remote) =>
                (role === 'desktop' ? desktop : engine).verify('server', local, remote),
              close: async () => {
                await Promise.all([engine.close(), desktop.close()]);
              },
            };
          },
          { discover: async () => registered },
        );
      },
      async acquire(address) {
        const lease = await acquireDesktopLease(address, 'Process');
        process.send({ address });
        return lease;
      },
      protect: (buf) => dpapi('Protect', buf),
    });
  } else {
    const db = new DatabaseSync(join(root, 'control.sqlite'));
    const desktop = desktopClient(db, stateDir, launch, identity, '', assert.fail);
    let safe = () => false;
    process.on('message', (cmd) => {
      if (cmd === 'stop') stop();
      if (cmd === 'probe') process.send({ safe: safe() });
    });
    try {
      await runConnector({
        stateDir,
        signal: ctl.signal,
        codex: 'desktop',
        desktopClient: desktop,
        onIdleProbe: (probe) => {
          safe = probe;
        },
        log: ({ event }) => process.send({ event }),
      });
    } finally {
      db.close();
    }
  }
  if (process.connected) process.disconnect();
}

async function smoke() {
  assert.equal(process.platform, 'win32');
  const { fixtureModel, isolatedEnv, until } =
    await import('../../../scripts/codex-live-probe.mjs');
  const store = await discoverDesktop();
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'rh-bridge-')));
  const cwd = join(home, 'project');
  const stateDir = join(home, 'device');
  const root = join(stateDir, 'background');
  const { server: model, calls } = fixtureModel();
  const identity = { id: randomUUID(), endpointId: randomUUID(), home };
  const auth = authorizationFixture(identity.endpointId, 'isolated');
  const server = createServer(auth.handle);
  const cloud = new WebSocketServer({ server, path: '/ws/remote' });
  const frames = [];
  const children = new Set();
  let socket, db, desktop, worker, bridge, address, engine, safe;
  let launch = randomUUID();
  const send = (obj) => socket.send(JSON.stringify(obj));
  cloud.on('connection', (ws, req) => {
    assert.equal(req.headers.authorization, 'Bearer ' + auth.token);
    socket = ws;
    ws.on('message', (body) => {
      const frame = JSON.parse(body);
      frames.push(frame);
      if (frame.type === 'hello') send({ type: 'ready', version: 1 });
      if (frame.type === 'ping') send({ type: 'pong' });
      if (frame.type === 'update') send({ type: 'ack', streamId: frame.streamId, seq: frame.seq });
    });
  });
  const start = (role) => {
    const proc = fork(__filename, [role], {
      cwd,
      env: isolatedEnv(home),
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    children.add(proc);
    proc.once('exit', () => children.delete(proc));
    proc.on('message', (msg) => {
      if (msg.address) address = msg.address;
      if (msg.engine) engine = msg.engine;
      if ('safe' in msg) safe = msg.safe;
      if (msg.event) console.log('worker', proc.pid, msg.event);
    });
    proc.send({ root, stateDir, identity, launch, store, cwd });
    return proc;
  };
  try {
    mkdirSync(join(cwd, '.git'), { recursive: true });
    mkdirSync(root, { recursive: true });
    for (const s of [server, model]) {
      s.listen(0, '127.0.0.1');
      await once(s, 'listening');
    }
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model = "gpt-5.4"',
        'model_provider = "fixture"',
        'check_for_update_on_startup = false',
        'sandbox_mode = "read-only"',
        'approval_policy = "on-request"',
        '[analytics]',
        'enabled = false',
        '[model_providers.fixture]',
        'name = "fixture"',
        'wire_api = "responses"',
        'base_url = "http://127.0.0.1:' + model.address().port + '/v1"',
        'request_max_retries = 0',
        'stream_max_retries = 0',
        '[projects.' + JSON.stringify(cwd) + ']',
        'trust_level = "trusted"',
      ].join('\n'),
    );
    db = new DatabaseSync(join(root, 'control.sqlite'));
    db.exec(
      'PRAGMA busy_timeout=3000;CREATE TABLE lifecycle(slot INTEGER PRIMARY KEY,requested TEXT,reason TEXT,enabled INTEGER)',
    );
    db.prepare('INSERT INTO lifecycle VALUES(1,?,NULL,1)').run(launch);
    prepareDesktopHost(db);
    await pairConnector(
      {
        server: 'http://127.0.0.1:' + server.address().port,
        browser: false,
        signal: AbortSignal.timeout(15000),
        name: 'isolated',
        stateDir,
        workspaces: [cwd],
      },
      auth.ui,
    );
    bridge = start('bridge');
    await until(
      () => address && db.prepare('SELECT instance FROM desktop_host').get(),
      'desktop lease',
      30000,
    );
    const events = [];
    desktop = new WebSocket(address, { handshakeTimeout: 15000 });
    desktop.on('message', (data) => events.push(JSON.parse(data)));
    await once(desktop, 'open');
    let seq = 0;
    const rpc = async (method, params) => {
      const id = ++seq;
      desktop.send(JSON.stringify({ method, id, params }));
      const response = await until(() => events.find((e) => !e.method && e.id === id), method);
      assert.ok(!response.error, method + ' failed');
      return response.result;
    };
    await rpc('initialize', {
      clientInfo: { name: 'chamber_native_fixture', version: '1' },
      capabilities: { experimentalApi: true },
    });
    desktop.send(JSON.stringify({ method: 'initialized' }));
    const { thread } = await rpc('thread/start', {
      cwd,
      sandbox: 'read-only',
      modelProvider: 'fixture',
    });
    const threadId = thread.id;
    const { turn } = await rpc('turn/start', {
      threadId,
      input: [{ type: 'text', text: 'test-only' }],
    });
    await until(() => calls.length === 1, 'isolated Responses stream');
    const latest = () =>
      frames.filter((f) => f.update?.session.nativeId === threadId).at(-1)?.update.session;
    const instance = () => db.prepare('SELECT instance FROM desktop_host').get()?.instance;
    const original = instance();
    worker = start('worker');
    const { nativeId, installationId, workspaceId, runtimeId } = await until(
      latest,
      'first catalog',
      25000,
    );
    const target = { nativeId, installationId, workspaceId, runtimeId };
    const command = async (action, commandId = randomUUID()) => {
      const start = frames.length;
      send({
        type: 'command',
        command: {
          target,
          commandId,
          action,
          expiresAt: new Date(Date.now() + 30000).toISOString(),
        },
      });
      return until(
        () => frames.slice(start).find((f) => f.receipt?.commandId === commandId)?.receipt,
        action.kind,
      );
    };
    assert.equal((await command({ kind: 'open' })).state, 'applied');
    const id = randomUUID();
    const steer = {
      kind: 'send',
      mode: 'auto',
      expectedTurnId: turn.id,
      text: 'one interjection',
      confirmUnknownAccess: true,
    };
    assert.equal((await command(steer, id)).delivery, 'steer');
    assert.equal(latest().turnId, turn.id);
    // Some engines cancel the old model stream immediately on steer. Others
    // wait for its final item. Follow the actual request that carries the input.
    calls[0].finish();
    await until(() => calls.length === 2, 'steered model request');
    assert.equal(calls[1].input.split('one interjection').length, 2);
    console.log('PASS actual desktop engine and remote subscription, one steering command');
    await until(
      async () => {
        safe = undefined;
        worker.send('probe');
        await until(() => safe !== undefined, 'handover gate');
        return safe;
      },
      'safe handover during active turn',
      49000,
    );
    assert.equal(
      (await rpc('thread/read', { threadId, includeTurns: true })).thread.status.type,
      'active',
    );
    worker.send('stop');
    assert.equal((await once(worker, 'exit'))[0], 0);
    assert.equal(desktop.readyState, WebSocket.OPEN);
    assert.equal(
      (await rpc('thread/read', { threadId, includeTurns: true })).thread.status.type,
      'active',
    );
    calls[1].delta('while worker offline\n\n');
    await until(
      () => JSON.stringify(events).includes('while worker offline'),
      'desktop traffic while switching',
    );
    launch = randomUUID();
    db.prepare('UPDATE lifecycle SET requested=?').run(launch);
    frames.length = 0;
    worker = start('worker');
    await until(
      () => latest()?.turnId === turn.id && latest().capabilities.busySend !== 'none',
      'same active turn',
      22000,
    );
    assert.notEqual(latest().runtimeId, runtimeId);
    assert.equal(instance(), original);
    assert.equal((await command(steer, id)).delivery, 'steer');
    assert.equal(calls.length, 2);
    // 模拟同一注册目录切代。新窗口接入触发换代复核，但仍在跑的普通轮次必须留在这一代。
    const oldPid = engine;
    const before = latest().runtimeId;
    const registered = once(bridge, 'message');
    bridge.send('new-package');
    assert.equal((await registered)[0].registered, true);
    const other = new WebSocket(address, { handshakeTimeout: 12000 });
    await once(other, 'open');
    other.close();
    await once(other, 'close');
    assert.equal(engine, oldPid);
    calls[1].delta('after worker reconnect\n\n');
    calls[1].finish();
    await until(
      () =>
        JSON.stringify(events).includes('after worker reconnect') &&
        JSON.stringify(frames).includes('after worker reconnect'),
      'dual delivery',
    );
    await until(() => latest()?.phase === 'idle', 'completion');
    assert.equal(calls.length, 2);
    console.log(
      'PASS bridge PID',
      bridge.pid,
      'engine PID',
      engine,
      'unchanged, original turn and receipt restored, no replay',
    );
    await until(
      () => engine !== oldPid && latest()?.runtimeId !== before && latest()?.phase === 'idle',
      'automatic worker reconnect after engine replacement',
      45000,
    );
    assert.equal(instance(), original);
    assert.equal((await rpc('server/diagnostics', {})).process.id, engine);
    assert.equal((await rpc('thread/loaded/list', {})).data.includes(threadId), true);
    assert.equal(latest().nativeId, nativeId);
    assert.equal(latest().installationId, installationId);
    assert.equal(latest().workspaceId, workspaceId);
    assert.equal((await command(steer, id)).delivery, 'steer');
    assert.equal(calls.length, 2);
    target.runtimeId = latest().runtimeId;
    assert.equal((await command({ kind: 'open' })).state, 'applied');
    const sent = await command({
      kind: 'send',
      mode: 'auto',
      expectedTurnId: null,
      text: 'after store rollover',
      confirmUnknownAccess: true,
    });
    assert.equal(sent.state, 'applied');
    await until(() => calls.length === 3, 'new remote turn');
    assert.equal(calls[2].input.split('after store rollover').length, 2);
    calls[2].delta('native after shift');
    calls[2].finish();
    await until(
      () =>
        JSON.stringify(events).includes('native after shift') &&
        JSON.stringify(frames).includes('native after shift') &&
        latest()?.phase === 'idle',
      'same dual stream',
    );
    console.log(
      'PASS Store engine PID',
      engine,
      'new adapter, same instance, thread, worker and receipt',
    );
    const exited = once(bridge, 'exit');
    db.exec("UPDATE lifecycle SET reason='revoked'");
    worker.send('stop');
    await once(worker, 'exit');
    assert.equal((await rpc('thread/read', { threadId, includeTurns: true })).thread.id, thread.id);
    desktop.terminate();
    assert.equal((await exited)[0], 0);
    assert.equal(instance(), undefined);
    console.log('PASS local desktop remains usable during revoke and drains on exit');
  } finally {
    desktop?.terminate();
    db?.exec('UPDATE lifecycle SET requested=NULL');
    for (const proc of children) if (proc.connected) proc.disconnect();
    for (const peer of cloud.clients) peer.terminate();
    cloud.close();
    for (const s of [server, model]) {
      s.closeAllConnections();
      s.close();
    }
    await until(() => !children.size, 'process cleanup', 20000);
    db?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 });
  }
}
(process.argv[2] ? child(process.argv[2]) : smoke()).catch((error) => {
  console.error(error);
  if (process.connected) process.disconnect();
  process.exitCode = 1;
});
