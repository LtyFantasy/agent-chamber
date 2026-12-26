const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { WebSocket } = require('ws');
const { Activity } = require('../dist/desktop/relay');
const { engineIdle } = require('../dist/desktop/readiness');
const { Rollover } = require('../dist/desktop/rollover');

function counters(live, active = 0, queued = 0, inFlight = 1) {
  return {
    process: { id: 42 },
    gauges: [
      ['app.requests.in_flight', inFlight],
      ['app.requests.queued', queued],
      ['core.threads.live', live],
      ['core.turns.active', active],
    ].map(([name, value]) => ({ name, value })),
  };
}
test('only an idle engine can move, including detached work, later pages, approvals, queue and terminals', async () => {
  const methods = [];
  let reply = counters(2);
  let blocked;
  const call = async (method, params) => {
    methods.push(method);
    if (method === 'server/diagnostics') return reply;
    if (method === 'thread/loaded/list')
      return params.cursor ? { data: ['outside'] } : { data: ['visible'], nextCursor: 'p2' };
    if (method === 'thread/queue/list' || method === 'thread/backgroundTerminals/list') {
      assert.equal(params.limit, 1);
      return { data: method === blocked && params.threadId === 'outside' ? [{}] : [] };
    }
    assert.fail(method);
  };
  assert.equal(await engineIdle(call, 42), true);
  assert.equal(methods.filter((m) => m === 'thread/loaded/list').length, 2);
  for (blocked of ['thread/queue/list', 'thread/backgroundTerminals/list'])
    assert.equal(await engineIdle(call, 42), false);
  blocked = undefined;
  for (reply of [
    counters(2, 1),
    counters(2, 0, 1),
    counters(2, 0, 0, 2),
    counters(3),
    { process: { id: 42 }, gauges: [] },
  ]) {
    assert.equal(await engineIdle(call, 42), false);
  }
  reply = counters(2);
  reply.gauges.pop();
  assert.equal(await engineIdle(call, 42), false);
  assert.equal(await engineIdle(call, 43), false);
  const blank = { process: { id: 42 }, gauges: [{ name: 'app.requests.in_flight', value: 1 }] };
  assert.equal(
    await engineIdle(async (m) => (m === 'server/diagnostics' ? blank : { data: [] }), 42),
    true,
  );
  assert.equal(
    await engineIdle(
      async (m) => (m === 'server/diagnostics' ? reply : { data: ['x'], nextCursor: 'p' }),
      42,
    ),
    false,
  );
  assert.equal(
    await engineIdle(
      async (m) =>
        m === 'server/diagnostics'
          ? counters(1)
          : m === 'thread/loaded/list'
            ? { data: ['x'] }
            : {},
      42,
    ),
    false,
  );
  await assert.rejects(
    engineIdle(async () => {
      throw Error('unsupported');
    }, 42),
  );
});

test('opposite RPC ids, approvals, pending input, streams and subscriptions are independent', () => {
  const state = new Activity();
  const client = (data) => state.observe(true, Buffer.from(JSON.stringify(data)));
  const server = (data) => state.observe(false, Buffer.from(JSON.stringify(data)));
  const id = 'same';
  client({ method: 'initialize', params: { clientInfo: { name: 'test' } }, id });
  assert.equal(state.idle, false);
  server({ id, result: {} });
  assert.equal(state.idle, true);
  client({ method: 'thread/resume', id, params: { threadId: 'a' } });
  server({ method: 'item/commandExecution/requestApproval', id, params: { threadId: 'a' } });
  server({ id, result: { thread: { id: 'a', path: 'fixture' } } });
  assert.equal(state.idle, false);
  client({ id, result: { decision: 'decline' } });
  assert.equal(state.idle, true);
  server({ method: 'item/tool/requestUserInput', id });
  assert.equal(state.idle, false);
  server({ method: 'serverRequest/resolved', params: { requestId: id } });
  assert.equal(state.idle, true);
  for (const flag of ['waitingOnApproval', 'waitingOnUserInput']) {
    server({
      method: 'thread/status/changed',
      params: { threadId: 'a', status: { type: 'active', activeFlags: [flag] } },
    });
    assert.equal(state.idle, false);
    server({
      method: 'thread/status/changed',
      params: { threadId: 'a', status: { type: 'idle' } },
    });
    assert.equal(state.idle, true);
  }
  client({ method: 'process/spawn', id, params: { processHandle: 'p' } });
  server({ id, result: {} });
  assert.equal(state.idle, false);
  server({ method: 'process/exited', params: { processHandle: 'p' } });
  assert.equal(state.idle, true);
  assert.deepEqual([...state.subscriptions], ['a']);
  client({ method: 'thread/unsubscribe', params: { threadId: 'a' }, id });
  server({ id, result: { status: 'unsubscribed' } });
  assert.equal(state.subscriptions.size, 0);
  client({ method: 'thread/start', id });
  server({ id, result: { thread: { id: 'b', ephemeral: true, path: null } } });
  server({ method: 'turn/completed', params: { threadId: 'b' } });
  assert.equal(state.idle, false);
  server({ method: 'thread/closed', params: { threadId: 'b' } });
  assert.equal(state.idle, true);
  client({ method: 'thread/start', id });
  server({ id, result: { thread: { id: 'draft', path: 'allocated-but-not-persisted' } } });
  assert.equal(state.idle, false);
  server({ method: 'turn/completed', params: { threadId: 'draft' } });
  assert.equal(state.idle, true);
  state.observe(false, Buffer.from('unknown'));
  assert.equal(state.idle, false);
});

test('a concurrent request, package supersession or shutdown cancels only the staged engine', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'chamber-stage-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const pkg = { app: join(home, 'ChatGPT.exe'), codex: join(home, 'codex.exe'), version: '2' };
  for (const p of [pkg.app, pkg.codex, join(home, 'codex-code-mode-host.exe')])
    await writeFile(p, 'placeholder');
  for (const mode of [
    'traffic',
    'registration',
    'shutdown',
    'failed',
    'profile',
    'handshake',
    'success',
  ]) {
    let launches = 0,
      reads = 0,
      checks = 0,
      disposed = 0,
      release;
    const events = [];
    const engine = (version) => {
      let done;
      return {
        install: { ...pkg, version },
        pid: 42,
        exited: new Promise((resolve) => {
          done = resolve;
        }),
        closed: false,
        live() {
          return !this.closed;
        },
        async close() {
          this.closed = true;
          done();
        },
        async connection() {
          const socket = new EventEmitter();
          socket.readyState = WebSocket.OPEN;
          socket.terminate = () => socket.emit('close');
          socket.send = (raw) => {
            const { id, method } = JSON.parse(raw);
            if (!id) return;
            let result;
            if (method === 'initialize')
              result = { codexHome: version === '2' && mode === 'profile' ? tmpdir() : home };
            else if (method === 'thread/loaded/list') result = { data: [] };
            else {
              assert.equal(method, 'server/diagnostics');
              if (version === '1' && ++checks === 4) {
                if (mode === 'traffic') rotation.changed();
                if (mode === 'handshake') release = rotation.claim();
                if (mode === 'shutdown') rotation.stop();
              }
              result = counters(0);
            }
            queueMicrotask(() =>
              socket.emit('message', Buffer.from(JSON.stringify({ id, result }))),
            );
          };
          return socket;
        },
      };
    };
    const old = engine('1'),
      candidate = engine('2');
    const rotation = new Rollover(
      old,
      async () => {
        launches++;
        if (mode === 'failed') throw Error('startup');
        return candidate;
      },
      (event) => events.push(event),
      () => disposed++,
      {
        discover: async () =>
          ++reads === 2 && mode === 'registration' ? { ...pkg, version: '3' } : pkg,
      },
    );
    try {
      await rotation.refresh(false);
      assert.equal(reads, 0, 'no recurring PowerShell calls on unchanged packages');
      const a = rotation.refresh(true);
      assert.equal(a, rotation.refresh(true));
      await a;
      assert.equal(launches, 1);
      assert.equal(disposed, 0);
      assert.equal(rotation.current === candidate, mode === 'success', mode);
      assert.equal(old.closed, mode === 'success', mode);
      if (mode !== 'failed') assert.equal(candidate.closed, mode !== 'success');
      if (mode === 'failed' || mode === 'profile')
        assert.deepEqual(events, ['desktopServerUnavailable']);
    } finally {
      release?.();
      await rotation.close();
    }
  }
});
