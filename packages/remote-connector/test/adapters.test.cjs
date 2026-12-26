const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { realpathSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { OBSERVATION_LIMIT } = require('@agent-chamber/remote-protocol');
const { AdapterPool, withTransports, registeredAdapter } = require('../dist/adapters');
const { grantedHarnesses, harnessSelection, workspaceGrants } = require('../dist/pairing');

const root = realpathSync.native(__dirname);

function fixture(t, selection = 'codex,kimi-web') {
  const previous = process.env.KIMI_CODE_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = previous;
  });
  process.env.KIMI_CODE_HOME = root;
  const grants = workspaceGrants([root], selection);
  process.env.KIMI_CODE_HOME = join(root, 'other');
  return grants;
}

test('a legacy pairing stays Codex-only and an explicit selection cannot alias two Kimi services', (t) => {
  const old = workspaceGrants([root]);
  assert.equal(grantedHarnesses(old), 'codex');
  assert.equal(old[0].view.create, true);
  assert.equal('kimiHome' in old[0], false);
  assert.throws(() => workspaceGrants([root, root]));
  for (const invalid of ['', 'codex,', 'codex,codex', 'kimi-web,kimi-desktop', 'kimi', 'other'])
    assert.throws(() => harnessSelection(invalid));
  const [a, b] = fixture(t);
  assert.notEqual(a.view.installationId, b.view.installationId);
  assert.notEqual(a.view.workspaceId, b.view.workspaceId);
  assert.equal(b.view.create, true);
  const oldKimi = { ...b, view: { ...b.view, create: false } };
  assert.equal(grantedHarnesses([a, oldKimi]), 'codex,kimi-web');
  assert.equal(oldKimi.view.create, false);
  assert.equal(b.kimiHome, root);
  assert.deepEqual(Object.keys(b.view).sort(), [
    'create',
    'harness',
    'installationId',
    'label',
    'workspaceId',
  ]);
  assert.equal(grantedHarnesses([a, b]), 'codex,kimi-web');
  for (const bad of [
    { ...b, kimiHome: undefined },
    { ...b, kimiHome: 'relative' },
    { ...b, view: { ...b.view, installationId: a.view.installationId } },
    { ...b, view: { ...b.view, workspaceId: a.view.workspaceId } },
    { ...b, view: { ...b.view, harness: 'unknown' } },
  ])
    assert.throws(() => grantedHarnesses([a, bad]));
});

test('Kimi-only install and run never invoke Codex desktop or discover a proxy', async (t) => {
  const signal = new AbortController().signal;
  for (const selection of ['kimi-desktop', 'kimi-web']) {
    const grants = fixture(t, selection);
    for (const codex of ['desktop', 'auto', undefined]) {
      let calls = 0;
      await withTransports(
        grants,
        { signal, codex },
        async (owner, source) => {
          ++calls;
          assert.equal(owner, signal);
          assert.equal(source(), undefined);
          const adapter = registeredAdapter(
            grants,
            () => assert.fail('Codex lookup'),
            {},
            {},
            () => {},
            () => {},
            () => {},
          );
          assert.deepEqual(
            adapter.workspaces,
            grants.map((g) => g.view),
          );
          await adapter.close();
        },
        () => assert.fail('desktop setup'),
      );
      assert.equal(calls, 1);
    }
  }
});

test('legacy desktop waits for a local client, mixed mode runs before consent and loses the peer on abort', async (t) => {
  const controller = new AbortController();
  const options = { signal: controller.signal, codex: 'desktop' };
  const peer = { codex: { url: 'local', token: 'fixture' }, signal: controller.signal };
  const grants = fixture(t);
  const events = [];
  await withTransports(
    [grants[0]],
    options,
    async (_, source) => {
      events.push('serve');
      assert.equal(source(), peer);
    },
    async (_, run) => {
      events.push('connected');
      await run(peer);
    },
  );
  assert.deepEqual(events, ['connected', 'serve']);
  let connect;
  const waiting = Promise.withResolvers();
  await withTransports(
    grants,
    options,
    async (_, source) => {
      assert.equal(source(), undefined);
      const work = connect(peer);
      assert.equal(source(), peer);
      controller.abort();
      await work;
      assert.equal(source(), undefined);
      waiting.resolve();
    },
    async (_, run) => {
      connect = run;
      await waiting.promise;
    },
  );
});

test('an already bound local desktop survives offline startup without probing CLI', async (t) => {
  let starts = 0;
  const signal = new AbortController().signal;
  await withTransports(
    fixture(t),
    { signal, codex: 'discover' },
    async (_, source) => {
      assert.equal(starts, 1);
      assert.equal(source(), undefined);
      source.enable();
      assert.equal(starts, 1);
    },
    async ({ signal }) => {
      starts++;
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    },
    { codexBinding: () => 'ws' },
    () => assert.fail('legacy desktop must not switch to the CLI'),
  );
});

test('desktop discovery failure does not disable Kimi', async (t) => {
  const events = [];
  let served = false;
  await withTransports(
    fixture(t),
    {
      codex: 'desktop',
      signal: new AbortController().signal,
      log: ({ event }) => events.push(event),
    },
    async (signal, source) => {
      await delay(0);
      assert.equal(signal.aborted, false);
      assert.equal(source(), undefined);
      served = true;
    },
    async () => {
      throw Error('private install path');
    },
  );
  assert.equal(served, true);
  assert.deepEqual(events, ['codex_unavailable']);
});

function scope({ view: { installationId, workspaceId } }) {
  return { installationId, workspaceId };
}

function command(grant, create = false) {
  return {
    commandId: randomUUID(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    target: create ? null : { ...scope(grant), nativeId: 'same', runtimeId: 'runtime' },
    action: create ? { kind: 'create', ...scope(grant) } : { kind: 'open' },
  };
}

function slot(grant) {
  const state = { calls: [], starts: 0, closes: 0, failures: 0, announcements: 0 };
  const entry = {
    grants: [grant],
    unavailable: () => state.failures++,
    create(fail, origin) {
      state.fail = fail;
      state.origin = origin;
      return {
        adapter: {
          async start(publish) {
            state.starts++;
            state.publish = publish;
          },
          async discover() {
            if (state.offline) throw Error('unavailable');
          },
          announce() {
            state.announcements++;
          },
          presence: () =>
            Array.from({ length: OBSERVATION_LIMIT }, (_, i) => ({
              ...scope(grant),
              nativeId: String(i),
              runtimeId: 'runtime',
              phase: 'idle',
              turnId: null,
              observedAt: new Date().toISOString(),
            })),
          async execute(cmd, current) {
            state.calls.push(cmd);
            state.current = current;
            if (state.throw) throw Error('reply lost');
            return { commandId: cmd.commandId, state: 'applied' };
          },
          async close() {
            state.closes++;
          },
        },
      };
    },
  };
  return { entry, state };
}

async function poolFixture(t, offline) {
  const grants = fixture(t);
  const [codex, kimi] = grants.map(slot);
  kimi.state.offline = offline;
  const updates = [],
    origins = [];
  const pool = new AdapterPool(grants, [codex.entry, kimi.entry], (f) => origins.push(f));
  t.after(() => pool.close());
  await pool.start(async (update) => updates.push(update));
  assert.deepEqual(
    pool.workspaces,
    grants.map((g) => g.view),
  );
  assert.equal(kimi.state.starts, 0);
  await pool.discover();
  await pool.discover();
  await delay(0);
  return {
    pool,
    a: grants[0],
    b: grants[1],
    codex: codex.state,
    kimi: kimi.state,
    updates,
    origins,
  };
}

test('route identical native IDs by complete grant, cap shared observations and fence late callbacks', async (t) => {
  const { pool, a, b, codex, kimi, updates, origins } = await poolFixture(t);
  assert.equal(kimi.starts, 1);
  assert.equal(codex.starts, 1);
  const samples = pool.presence();
  assert.equal(samples.length, OBSERVATION_LIMIT);
  assert.equal(new Set(samples.map((o) => o.installationId)).size, 2);
  const wrong = command(a);
  wrong.target.workspaceId = b.view.workspaceId;
  assert.equal((await pool.execute(wrong)).reason, 'workspace');
  assert.equal((await pool.execute(command(b, true))).reason, 'workspace');
  const createKimi = command(b, true);
  createKimi.action.access = 'dangerFullAccess';
  assert.equal((await pool.execute(createKimi)).reason, 'workspace');
  createKimi.action.access = 'native';
  assert.equal((await pool.execute(createKimi)).state, 'applied');
  assert.equal((await pool.execute(command(b), () => false)).reason, 'expired');
  assert.equal((await pool.execute(command(a, true))).state, 'applied');
  assert.equal((await pool.execute(command(a))).state, 'applied');
  assert.equal((await pool.execute(command(b))).state, 'applied');
  assert.equal(codex.calls.length, 2);
  assert.equal(kimi.calls.length, 2);
  const update = {
    session: {
      ...command(b).target,
      phase: 'idle',
      title: 'session',
      turnId: null,
      updatedAt: new Date().toISOString(),
    },
    messages: [],
  };
  await codex.publish(update);
  codex.origin({ target: command(b).target });
  assert.equal(updates.length, 0);
  assert.equal(origins.length, 0);
  await kimi.publish(update);
  kimi.origin({ target: command(b).target });
  assert.equal(origins.length, 1);
  assert.equal(kimi.current(), true);
  kimi.fail();
  assert.equal(kimi.current(), false);
  await delay(0);
  await kimi.publish(update);
  kimi.origin({ target: command(b).target });
  assert.deepEqual(
    updates.map((u) => u.session.phase),
    ['idle', 'unknown'],
  );
  assert.equal(origins.length, 1);
  assert.equal((await pool.execute(command(b))).reason, 'unavailable');
  assert.equal(codex.current(), true);
  pool.announce();
  assert.equal(codex.announcements, 1);
  assert.equal(kimi.announcements, 0);
  assert.deepEqual(pool.workspaces, [a.view, b.view]);
});

test('Kimi startup fault recovers independently, ambiguous Codex failure never resends', async (t) => {
  const { pool, a, b, codex, kimi } = await poolFixture(t, true);
  assert.equal(kimi.failures, 1);
  assert.equal((await pool.execute(command(b))).reason, 'unavailable');
  assert.equal((await pool.execute(command(a))).state, 'applied');
  assert.deepEqual(pool.workspaces, [a.view, b.view]);
  kimi.offline = false;
  for (let tries = 0; tries < 100 && kimi.starts < 2; tries++) await delay(20);
  assert.equal((await pool.execute(command(b))).state, 'applied');
  assert.equal(codex.starts, 1);
  codex.throw = true;
  assert.equal((await pool.execute(command(a))).state, 'unknown');
  assert.equal((await pool.execute(command(b))).state, 'applied');
  assert.equal(codex.calls.length, 2);
  assert.equal(kimi.starts, 2);
  await pool.close();
  assert.equal(kimi.current(), false);
  assert.equal(codex.closes, 1);
  assert.equal(kimi.closes, 2);
});
