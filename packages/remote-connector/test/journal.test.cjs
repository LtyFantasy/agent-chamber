const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { Journal } = require('../dist/journal');
const { chamberOrigin } = require('../dist/origin');
const { localServer } = require('../dist/codex-rpc');

function create(t, limit) {
  const dir = mkdtempSync(join(__dirname, 'scratch-'));
  const path = join(dir, 'device.sqlite');
  const streamId = randomUUID();
  const key = randomBytes(32).toString('base64');
  let journal;
  t.after(() => {
    journal?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    path,
    streamId,
    open(initialize = false) {
      if (journal) journal.close();
      journal = new Journal(path, streamId, key, initialize, limit);
      return journal;
    },
  };
}

test('read-only discovery preserves old WS and proxy identities across restarts', (t) => {
  for (const kind of ['proxy', 'ws']) {
    const file = create(t);
    const db = file.open(true);
    assert.equal(db.codexBinding('home'), 'unbound');
    db.bindProfile(kind + ':home');
    const resumed = file.open();
    assert.equal(resumed.codexBinding('home'), kind);
    assert.equal(resumed.codexBinding('other'), 'other');
    assert.throws(() => resumed.bindProfile((kind === 'ws' ? 'proxy:' : 'ws:') + 'home'));
    assert.equal(resumed.codexBinding('home'), kind);
  }
});

test('an external server never silently becomes a hosted desktop on reinstall', (t) => {
  const db = create(t);
  db.open(true).bindProfile('ws:home', 'external');
  const journal = db.open();
  assert.equal(journal.codexBinding('home'), 'external');
  assert.throws(() => journal.bindProfile('ws:home', 'desktop'));
  assert.equal(journal.codexBinding('home'), 'external');
  journal.bindProfile('ws:home', 'external');
});

test('paginated reconnect restores only encrypted usage for the exact completed turn and current model', (t) => {
  const { CodexControls } = require('../dist/codex-controls');
  const db = create(t);
  const scope = ['i', 'w', 'native'];
  const journal = db.open(true);
  // 模拟从无快照表的旧版原地升级，保留配对和历史水位。
  journal.remember('native', 'w');
  journal.db.exec('DROP TABLE turn_usage');
  const active = db.open();
  assert.equal(active.wasOpened('native', 'w'), true);
  const cache = active.usageCache(...scope);
  const createControls = (
    store,
    id = 'turn-secret',
    status = 'completed',
    model = 'model-secret',
  ) => {
    const controls = new CodexControls(true, [], () => {}, store);
    controls.history({ turns: [{ id, status }] });
    controls.settings({ model });
    controls.restoreUsage();
    return controls;
  };
  const live = createControls(cache, 'turn-secret', 'inProgress');
  live.tokens('turn-secret', { last: { totalTokens: 45600 }, modelContextWindow: 100000 });
  assert.equal(cache.read('turn-secret', 'model-secret'), undefined);
  live.turnCompleted({ id: 'turn-secret', status: 'completed' });
  const original = live.snapshot(true).usage;
  const reopened = db.open();
  const next = reopened.usageCache(...scope);
  assert.deepEqual(createControls(next).snapshot(true).usage, JSON.parse(JSON.stringify(original)));
  for (const args of [
    [next, 'other'],
    [next, undefined, 'inProgress'],
    [next, undefined, undefined, 'other'],
    [reopened.usageCache('i', 'other', 'native')],
    [reopened.usageCache('i', 'w', 'other')],
  ])
    assert.equal(createControls(...args).snapshot(true).usage, undefined);
  const resumed = createControls(next);
  resumed.turnStarted('later');
  resumed.turnCompleted({ id: 'later', status: 'completed' });
  assert.equal(next.read('later', 'model-secret'), undefined);
  resumed.tokens('later', { last: { totalTokens: 123 } });
  assert.equal(next.read('later', 'model-secret').used, 123);
  assert.equal(next.read('turn-secret', 'model-secret'), undefined);
  const data = readFileSync(db.path);
  for (const value of ['model-secret', 'turn-secret', original.at])
    assert.equal(data.includes(value), false);
});

const update = {
  session: {
    installationId: 'test',
    workspaceId: 'test',
    runtimeId: 'native',
    nativeId: 'session',
    title: 'classified workspace name',
    phase: 'idle',
    turnId: null,
    updatedAt: new Date().toISOString(),
    capabilities: { send: true, busySend: 'steer', stop: false, approve: false, resume: true },
    approvals: [],
  },
  messages: [],
};

test('only HTTPS Chamber origins or local development and authenticated local Codex are allowed', () => {
  for (const origin of [
    'http://example.org',
    'https://a:test@localhost',
    'ws://localhost',
    'https://example.org/api',
    'https://example.org?code=1',
    'https://example.org/#token',
  ]) {
    assert.throws(() => chamberOrigin(origin));
  }
  assert.equal(chamberOrigin('http://127.0.0.1:123').port, '123');
  assert.equal(chamberOrigin('https://example.org').origin, 'https://example.org');
  for (const address of [
    'ws://example.com',
    'ws://localhost?a=1',
    'http://localhost',
    'ws://x:y@localhost',
  ]) {
    assert.throws(() => localServer(address, 'token'));
  }
  assert.throws(() => localServer('ws://localhost', ''));
  assert.throws(() => localServer('ws://localhost', 'a\nb'));
  assert.equal(localServer('ws://localhost:4242', 'token').hostname, '127.0.0.1');
});

test('unknown command and completed receipt survive a restart and cannot be repeated', (t) => {
  const db = create(t);
  const id = randomUUID(),
    other = randomUUID();
  const journal = db.open(true);
  journal.bindProfile('profile-one');
  assert.equal(journal.claim(id), undefined);
  assert.equal(journal.claim(other), undefined);
  const result = { commandId: other, state: 'applied', delivery: 'steer', turnId: 'one' };
  journal.finish(result);
  const restored = db.open();
  assert.throws(() => restored.bindProfile('profile-two'));
  assert.deepEqual(restored.claim(id), { commandId: id, state: 'unknown' });
  assert.deepEqual(restored.claim(other), result);
  assert.equal(restored.recent().length, 2);
  assert.throws(() => new Journal(db.path, db.streamId, randomBytes(32).toString('base64')));
});

test(
  'a slow gateway can drain large updates and a day of receipts without exceeding its queue',
  { timeout: 15000 },
  async (t) => {
    const { Lease } = require('../dist/connector');
    const { WebSocketServer } = require('ws');
    const { once } = require('node:events');
    const { MAX_FRAME_BYTES } = require('@agent-chamber/remote-protocol');
    const db = create(t);
    const journal = db.open(true);
    const messages = Array.from({ length: 15 }, (_, i) => ({
      messageId: 'm' + i,
      turnId: 't',
      role: 'assistant',
      text: 'x'.repeat(32768),
      status: 'completed',
      at: update.session.updatedAt,
    }));
    // A rich unacknowledged frame may survive a server rollback. Legacy peers reject unknown keys.
    journal.enqueue({
      session: {
        ...update.session,
        phase: 'active',
        turnId: 't',
        activity: { turnId: 't', steps: [{ step: 'private', status: 'pending' }] },
      },
      messages: [{ ...messages[0], role: 'system', activityKind: 'plan' }, ...messages.slice(1)],
    });
    for (let i = 1; i < 9; i++) journal.enqueue({ ...update, messages });
    const ids = new Set();
    for (let i = 0; i < 161; i++) {
      const commandId = randomUUID();
      ids.add(commandId);
      journal.claim(commandId);
      journal.finish({ commandId, state: 'applied' });
    }
    const controller = new AbortController();
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    t.after(() => {
      controller.abort();
      server.close();
    });
    await once(server, 'listening');
    let count = 0,
      bytes = 0,
      seq = 0,
      drains = 0;
    server.on('connection', (socket) => {
      const reply = (frame) => socket.send(JSON.stringify(frame));
      let chain = Promise.resolve();
      socket.on('message', (raw) => {
        count++;
        bytes += raw.length;
        assert.ok(count <= 128 && bytes <= 4 * MAX_FRAME_BYTES);
        const frame = JSON.parse(raw.toString());
        chain = chain.then(async () => {
          if (frame.type !== 'receipt') await new Promise((resolve) => setTimeout(resolve, 12));
          count--;
          bytes -= raw.length;
          if (frame.type === 'hello') reply({ type: 'ready', version: 1 });
          if (frame.type === 'update') {
            assert.equal(frame.seq, ++seq);
            assert.ok(!('activity' in frame.update.session));
            assert.ok(!frame.update.messages.some((m) => 'activityKind' in m));
            if (seq === 1) assert.equal(frame.update.messages[0].role, 'system');
            reply({ type: 'ack', seq, streamId: db.streamId });
          }
          if (frame.type === 'ping') {
            drains++;
            reply({ type: 'pong' });
          }
          if (frame.type === 'receipt') {
            assert.equal(seq, 9);
            assert.ok(ids.delete(frame.receipt.commandId));
            if (ids.size === 0) controller.abort();
          }
        });
      });
    });
    const noop = () => {};
    const adapter = {
      workspaces: [
        {
          installationId: 'test',
          workspaceId: 'test',
          harness: 'codex',
          label: 'test',
          create: true,
        },
      ],
      announce: noop,
    };
    const lease = new Lease(adapter, journal, controller.signal, noop, assert.fail, new Map(), {
      online: noop,
      offline: noop,
      acknowledged: noop,
    });
    const exit = await lease.connect(
      { server: 'http://127.0.0.1:' + server.address().port, token: 'test' },
      noop,
      assert.fail,
    );
    assert.equal(exit, 'closed');
    assert.equal(ids.size, 0);
    assert.ok(drains >= 5);
    assert.equal(journal.next(0), undefined);
  },
);

test('handover only opens after the quiet window, replies, media and durable journal drain', (t) => {
  const { Lease } = require('../dist/connector');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const ctl = new AbortController();
  const commands = new Map();
  const media = { idle: true };
  let queued;
  const lease = new Lease(
    {},
    { next: () => queued },
    ctl.signal,
    assert.fail,
    assert.fail,
    commands,
    media,
  );
  lease.socket = { readyState: 1, bufferedAmount: 0 };
  lease.ready = true;
  assert.equal(lease.canRestart(), false);
  t.mock.timers.tick(30001);
  assert.equal(lease.canRestart(), true);
  for (const key of ['originsInFlight', 'receiptsInFlight', 'catalogFrames', 'awaitingPong']) {
    lease[key] = 1;
    assert.equal(lease.canRestart(), false, key);
    lease[key] = 0;
  }
  for (const container of [commands, lease.pending, lease.receipts, lease.catalog]) {
    if (container instanceof Map) container.set('id', {});
    else container.add(1);
    assert.equal(lease.canRestart(), false);
    container.clear();
  }
  media.idle = false;
  assert.equal(lease.canRestart(), false);
  media.idle = true;
  queued = { seq: 1 };
  assert.equal(lease.canRestart(), false);
  queued = undefined;
  assert.equal(lease.canRestart(), true);
  ctl.abort();
  assert.equal(lease.canRestart(), false);
});

test('legacy malformed display fields replay on the original sequence without granting approval', (t) => {
  const db = create(t);
  const journal = db.open(true);
  journal.enqueue({
    ...update,
    session: {
      ...update.session,
      title: '遗留\ud801',
      approvals: [
        {
          requestId: 'one',
          turnId: 'turn',
          title: 'Command',
          detail: 'a\0b',
          decisions: ['accept', 'decline'],
        },
      ],
    },
  });
  journal.enqueue(update);
  const restored = db.open();
  const frame = JSON.parse(restored.next(0).text);
  assert.equal(frame.seq, 1);
  assert.equal(frame.update.session.title, '遗留�');
  assert.equal(frame.update.session.approvals[0].detail, 'a�b');
  assert.deepEqual(frame.update.session.approvals[0].decisions, ['decline']);
  restored.ack(1);
  assert.equal(restored.next(1).seq, 2);
});

test('only unacknowledged facts replay from encrypted outbox with stable device sequence', (t) => {
  const db = create(t),
    journal = db.open(true);
  journal.enqueue(update);
  assert.throws(() => journal.enqueue({ ...update, messages: [{}] }));
  journal.enqueue({ ...update, session: { ...update.session, nativeId: 'other' } });
  assert.equal(journal.highWater, 2);
  assert.ok(!readFileSync(db.path).includes(update.session.title));
  assert.deepEqual(JSON.parse(journal.next(0).text), {
    type: 'update',
    seq: 1,
    streamId: db.streamId,
    update,
  });
  journal.ack(1);
  const after = db.open();
  assert.equal(after.next(0).seq, 2);
  after.ack(2);
  assert.equal(after.next(0), undefined);
  after.enqueue(update);
  assert.equal(after.next(0).seq, 3);
});

test('full outbox stops new facts but preserves command outcomes and resumes after ACK', (t) => {
  const db = create(t, 1),
    journal = db.open(true);
  journal.enqueue(update);
  assert.equal(journal.full, true);
  assert.throws(() => journal.enqueue(update));
  const commandId = randomUUID();
  journal.claim(commandId);
  journal.finish({ commandId, state: 'rejected', reason: 'outbox_full' });
  const restored = db.open();
  assert.equal(restored.claim(commandId).reason, 'outbox_full');
  assert.equal(restored.highWater, 1);
  restored.ack(1);
  assert.equal(restored.full, false);
  restored.enqueue(update);
  assert.equal(restored.next(0).seq, 2);
});
