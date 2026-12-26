const test = require('node:test');
const assert = require('node:assert/strict');
const { realpathSync } = require('node:fs');
const { setImmediate: flush } = require('node:timers/promises');
const { withTransports } = require('../dist/adapters');
const { selectAccess } = require('../dist/codex-access');
const { CodexAdapter } = require('../dist/codex');
const { WebSocketServer } = require('ws');
const { once } = require('node:events');
const home = realpathSync.native(__dirname);
const profile = (binding) => ({ codexBinding: () => binding });
const wanted = { kind: 'proxy', transport: { proxy: 'native', expectedHome: home } };

test('prefer an initialized server over hosting, never infer a service from a file', async () => {
  const signal = new AbortController().signal;
  const calls = [];
  const host = {
    hasControlSocket: (p) => p === home,
    proxyCandidates: () => ['stale', 'native'],
    identify: async (path) => {
      calls.push(path);
      return path === 'native' ? home : undefined;
    },
  };
  const choose = (kind) => selectAccess(profile(kind), signal, home, host);
  assert.equal((await choose('ws')).kind, 'boundDesktop');
  assert.equal((await choose('external')).kind, 'wait');
  await assert.rejects(choose('other'), /Different/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await choose('unbound'), wanted);
  assert.deepEqual(calls, ['stale', 'native']);
  host.identify = async () => home + '-different';
  await assert.rejects(choose('unbound'), /Unexpected/);
  host.identify = async () => undefined;
  assert.equal((await choose('proxy')).kind, 'wait');
  assert.equal((await choose('unbound')).kind, 'desktop');
  host.hasControlSocket = () => false;
  host.proxyCandidates = () => assert.fail('no socket');
  assert.equal((await choose('unbound')).kind, 'desktop');
});

test('one stuck proxy cannot starve the next candidate or authorize desktop fallback', async (t) => {
  let deadline;
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    const controller = new AbortController();
    if (ms < 5000) deadline = controller;
    return controller.signal;
  });
  const host = {
    hasControlSocket: () => true,
    proxyCandidates: async () => ['slow', 'native'],
    identify: async (path, signal) => {
      if (path !== 'slow') return home;
      deadline.abort();
      assert.ok(signal.aborted);
      return home;
    },
  };
  const choose = () => selectAccess(profile('unbound'), new AbortController().signal, home, host);
  assert.deepEqual(await choose(), wanted);
  host.proxyCandidates = async () => ['slow'];
  assert.equal((await choose()).kind, 'wait');
});

test('repeat home check precedes durable profile binding and session discovery', async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => server.close());
  const methods = [];
  server.on('connection', (socket) =>
    socket.on('message', (frame) => {
      const { id, method } = JSON.parse(frame);
      methods.push(method);
      if (method === 'initialize') socket.send(JSON.stringify({ id, result: { codexHome: home } }));
    }),
  );
  const adapter = new CodexAdapter(
    {
      url: 'ws://127.0.0.1:' + server.address().port,
      token: 'fixture',
      expectedHome: home + '-other',
    },
    [],
    { bindProfile: () => assert.fail('bound another profile') },
    () => {},
  );
  t.after(() => adapter.close());
  await assert.rejects(
    adapter.start(() => {}),
    /profile changed/,
  );
  await adapter.close();
  assert.equal(methods[0], 'initialize');
  assert.ok(methods.every((m) => ['initialize', 'initialized'].includes(m)));
});

function automatic(serve, desktop, choose) {
  return withTransports(
    [],
    { codex: 'discover', signal: new AbortController().signal },
    async (_, source) => serve(source),
    desktop,
    profile('unbound'),
    choose,
  );
}

test('authorization triggers one probe, reuses proxy and never fails over after disconnect', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  let attempts = 0;
  await automatic(
    async (source) => {
      assert.equal(source(), undefined);
      assert.equal(attempts, 0);
      source.enable();
      source.enable();
      await flush();
      assert.equal(attempts, 1);
      assert.deepEqual(source().codex, wanted.transport);
      source.lost();
      t.mock.timers.tick(3100);
      source.enable();
      await flush();
      assert.equal(source(), undefined);
      t.mock.timers.tick(3100);
      source.enable();
      await flush();
      assert.equal(source().codex.proxy, 'upgraded');
    },
    () => assert.fail('must not change runtime'),
    async () => {
      attempts++;
      return attempts === 1
        ? wanted
        : attempts === 2
          ? { kind: 'desktop' }
          : { kind: 'proxy', transport: { proxy: 'upgraded' } };
    },
  );
});

test('late proxy retires only an unused bridge, never a desktop handshake or active session', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  for (const busy of [false, true]) {
    let joined,
      released = false,
      attempts = 0;
    await automatic(
      async (source) => {
        source.enable();
        await flush();
        assert.equal(source(), undefined);
        t.mock.timers.tick(3100);
        source.enable();
        await flush();
        assert.equal(released, !busy);
        if (busy) {
          assert.equal(source(), undefined);
          joined();
          await flush();
          t.mock.timers.tick(3100);
          source.enable();
          assert.equal(source().codex.url, 'desktop');
          assert.equal(attempts, 2);
        } else assert.deepEqual(source().codex, wanted.transport);
      },
      async ({ signal, onWaiting }, run) => {
        onWaiting(() => !busy);
        joined = () => run({ signal, codex: { url: 'desktop', token: 'fixture' } });
        await once(signal, 'abort');
        released = true;
      },
      async () => (++attempts === 1 ? { kind: 'desktop' } : wanted),
    );
  }
});

test('replacement asks the unbound waiting bridge before taking a late CLI service', async () => {
  const trace = [];
  await withTransports(
    [],
    {
      codex: 'discover',
      signal: new AbortController().signal,
      resumeDesktop: true,
      desktopClient: async ({ onWaiting, signal }) => {
        trace.push('attach');
        onWaiting(async () => {
          trace.push('claim');
          return true;
        });
        await once(signal, 'abort');
      },
    },
    async (_, source) => {
      source.enable();
      await flush();
      assert.deepEqual(trace, ['attach']);
      source.enable();
      await flush();
      assert.deepEqual(trace, ['attach', 'probe', 'claim']);
      assert.equal(source().codex.proxy, 'native');
    },
    undefined,
    profile('unbound'),
    async () => {
      trace.push('probe');
      return wanted;
    },
  );
});

test('revoking the Codex scope during discovery discards a late desktop plan', async () => {
  const scope = new AbortController();
  let hosts = 0;
  await automatic(
    async (source) => {
      source.enable(scope.signal);
      scope.abort();
      await flush();
      assert.equal(hosts, 0);
      assert.equal(source(), undefined);
    },
    async () => {
      hosts++;
    },
    async (_, signal) => {
      await once(signal, 'abort');
      return { kind: 'desktop' };
    },
  );
});

test('shutdown aborts pending identification and discards late completion', async () => {
  let after;
  await automatic(
    async (source) => {
      after = source;
      source.enable();
    },
    () => assert.fail('no desktop'),
    async (_, signal) => {
      await once(signal, 'abort');
      return wanted;
    },
  );
  assert.equal(after(), undefined);
});
