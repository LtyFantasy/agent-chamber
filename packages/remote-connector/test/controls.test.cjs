const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { statSync, realpathSync } = require('node:fs');
const { CodexSession } = require('../dist/codex-session');
const { CodexAdapter } = require('../dist/codex');
const { NativeRejection, nativeFeatures } = require('../dist/codex-rpc');
const { CodexControls, modelOption } = require('../dist/codex-controls');
const { updateSchema, topicReminder } = require('@agent-chamber/remote-protocol');

function fixture(t, supported = true) {
  const cwd = realpathSync.native(__dirname);
  const info = statSync(cwd, { bigint: true });
  const grant = {
    cwd,
    identity: info.dev + ':' + info.ino,
    view: { installationId: 'i', workspaceId: 'w' },
  };
  const thread = {
    cwd,
    id: 'thread',
    status: { type: 'idle' },
    turns: [],
    model: 'last',
    reasoningEffort: 'low',
    updatedAt: 1700000000,
  };
  const updates = [];
  const adapter = new CodexAdapter({}, [grant], {}, () => assert.fail('disconnected'));
  const target = {
    installationId: 'i',
    workspaceId: 'w',
    nativeId: 'thread',
    runtimeId: adapter.runtimeId,
  };
  const models = [
    modelOption({
      model: 'foo',
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'low' }],
    }),
  ];
  const session = new CodexSession(
    grant,
    adapter.runtimeId,
    thread,
    async (update) => updates.push(updateSchema.parse(update)),
    () => assert.fail('invalid update'),
    false,
    supported,
    models,
  );
  adapter.sessions.set(thread.id, session);
  const calls = [];
  const event = (method, p) => session.event({ method, params: { threadId: thread.id, ...p } });
  const execute = (action, commandId = randomUUID()) =>
    adapter.execute({
      target,
      action,
      commandId,
      expiresAt: new Date(Date.now() + 10000).toISOString(),
    });
  adapter.rpc = {
    call: async (method, params) => {
      if (method === 'thread/read') return { thread };
      calls.push({ method, params });
      if (method === 'thread/settings/update')
        event('thread/settings/updated', { threadSettings: { cwd, ...params } });
      return {};
    },
  };
  t.after(() => session.close());
  const controls = () => updates.at(-1).session.capabilities.controls;
  const attach = () =>
    session.attach(thread, {
      model: 'foo',
      reasoningEffort: 'low',
      sandbox: { type: 'dangerFullAccess' },
      approvalPolicy: 'never',
    });
  return { adapter, session, updates, calls, thread, event, execute, controls, attach };
}

test('Codex handover distinguishes native generation from pending interactions and compact', (t) => {
  const { adapter, session, event, attach } = fixture(t);
  attach();
  event('turn/started', { turn: { id: 'live' } });
  const status = (...activeFlags) =>
    event('thread/status/changed', { status: { type: 'active', activeFlags } });
  assert.equal(adapter.handoverBlocked(), false);
  for (const flag of ['waitingOnApproval', 'waitingOnUserInput']) {
    status(flag);
    assert.equal(adapter.handoverBlocked(), true);
    status();
    assert.equal(adapter.handoverBlocked(), false);
  }
  session.controls.start(randomUUID());
  assert.equal(adapter.handoverBlocked(), true);
  session.controls.end('completed');
  assert.equal(adapter.handoverBlocked(), false);
});

test('Codex creation separates native defaults, explicit policies and legacy read-only requests', async (t) => {
  const { adapter, session, thread, calls, updates } = fixture(t);
  const { cwd } = thread;
  const scope = { installationId: 'i', workspaceId: 'w' };
  Object.assign(session.grant.view, { harness: 'codex', create: true });
  adapter.publish = async (update) => updates.push(updateSchema.parse(update));
  adapter.journal.remember = () => {};
  adapter.rpc.call = async (method, params) => {
    calls.push({ method, params });
    // The host can constrain an explicit choice. Only the actual result may be displayed.
    return {
      thread: { ...thread, id: 'new-' + calls.length },
      sandbox: { type: 'readOnly' },
      approvalPolicy: 'on-request',
    };
  };
  const create = (access, target = null) =>
    adapter.execute({
      target,
      action: { kind: 'create', ...scope, access },
      commandId: randomUUID(),
      expiresAt: new Date(Date.now() + 10000).toISOString(),
    });
  for (const [access, overrides] of [
    [undefined, { sandbox: 'read-only' }],
    ['native', {}],
    ['readOnly', { sandbox: 'read-only', approvalPolicy: 'on-request' }],
    ['workspaceWrite', { sandbox: 'workspace-write', approvalPolicy: 'on-request' }],
    ['dangerFullAccess', { sandbox: 'danger-full-access', approvalPolicy: 'never' }],
  ]) {
    const result = await create(access);
    assert.equal(result.state, 'applied');
    assert.deepEqual(calls.at(-1), { method: 'thread/start', params: { cwd, ...overrides } });
    const created = adapter.sessions.get(result.created.nativeId);
    assert.deepEqual(created.state.capabilities.access, {
      sandbox: 'readOnly',
      approval: 'on-request',
    });
    created.close();
  }
  for (const access of ['manual', 'auto', 'yolo', 'invalid', null])
    assert.equal((await create(access)).state, 'rejected');
  assert.equal((await create('native', scope)).state, 'rejected');
  session.grant.view.create = false;
  assert.equal((await create('native')).state, 'rejected');
  Object.assign(session.grant.view, { harness: 'kimi-desktop', create: true });
  assert.equal((await create('native')).state, 'rejected');
  assert.equal(calls.length, 5);
});

test('Topic reminders require known access and a matching live turn, with no other native action', async (t) => {
  const { adapter, session, thread, attach, event, calls } = fixture(t);
  const notification = { topicId: randomUUID(), messageId: randomUUID() };
  const text = topicReminder(notification);
  const send = { kind: 'send', mode: 'auto', expectedTurnId: null, text };
  const target = {
    installationId: 'i',
    workspaceId: 'w',
    nativeId: 'thread',
    runtimeId: adapter.runtimeId,
  };
  const execute = (action = send) =>
    adapter.execute({
      target,
      notification,
      action,
      commandId: randomUUID(),
      expiresAt: new Date(Date.now() + 10000).toISOString(),
    });
  const rejected = async (action) => assert.equal((await execute(action)).state, 'rejected');
  await rejected();
  session.attach(thread);
  await rejected();
  attach();
  for (const action of [
    { ...send, text: 'replace approval' },
    { ...send, confirmUnknownAccess: true },
    { ...send, attachments: [{ id: randomUUID(), name: 'input', kind: 'file' }] },
    { kind: 'create', workspaceId: 'w', installationId: 'i' },
    { kind: 'open' },
    { kind: 'compact' },
    { kind: 'approve', decision: 'accept', requestId: 'id', expectedTurnId: 'active' },
  ])
    await rejected(action);
  assert.deepEqual(calls, []);
  let beforeRead,
    reportedTurn = 'turn';
  adapter.rpc.call = async (method, params) => {
    if (method === 'thread/read') {
      beforeRead?.();
      return { thread };
    }
    calls.push({ method, params });
    if (method === 'turn/start') return { turn: { id: 'next' } };
    if (method === 'turn/steer') return { turnId: reportedTurn };
    assert.fail('Unexpected ' + method);
  };
  beforeRead = () => {
    event('turn/started', { turn: { id: 'race' } });
    event('turn/completed', { turn: { id: 'race', status: 'completed' } });
  };
  const idle = { ...target, turnId: null, phase: 'idle', observedAt: new Date().toISOString() };
  adapter.observations = [{ sample: idle, phase: session.phaseIdentity }];
  assert.deepEqual(adapter.presence(), [idle]);
  await rejected();
  assert.deepEqual(adapter.presence(), []);
  beforeRead = undefined;
  assert.equal((await execute()).delivery, 'newTurn');
  assert.deepEqual(calls, [
    { method: 'turn/start', params: { threadId: thread.id, input: [{ type: 'text', text }] } },
  ]);
  thread.status = { type: 'active' };
  event('turn/started', { turn: { id: 'turn' } });
  const steer = { ...send, mode: 'steer', expectedTurnId: 'turn' };
  await rejected();
  await rejected({ ...steer, expectedTurnId: 'prior' });
  for (const flag of ['waitingOnUserInput', 'waitingOnApproval']) {
    thread.status = { type: 'active', activeFlags: [flag] };
    await rejected(steer);
    event('thread/status/changed', { status: thread.status });
    await rejected(steer);
    thread.status = { type: 'active' };
    event('thread/status/changed', { status: thread.status });
  }
  assert.equal(calls.length, 1);
  reportedTurn = 'other';
  assert.equal((await execute(steer)).state, 'unknown');
  assert.equal(calls.length, 2);
  assert.equal(calls.at(-1).method, 'turn/steer');
  beforeRead = () => event('thread/settings/updated', { threadSettings: { cwd: thread.cwd } });
  await rejected(steer);
  assert.equal(calls.length, 2);
});

test('patch versions retain controls and new releases cannot silently acquire write methods', () => {
  for (const version of ['0.159.2', '0.159.3', '0.179.0-alpha.5.1', '0.179.1']) {
    const features = nativeFeatures('client/' + version + ' (Windows)');
    assert.equal(features.controls, true);
    assert.equal(features.media, true);
  }
  assert.equal(nativeFeatures('client/0.180.1').controls, false);
  assert.equal(nativeFeatures('client/0.180.1').media, true);
  assert.equal(nativeFeatures().media, false);
});

test('an incomplete transfer, changed original turn or expired lease forbids native delivery', async (t) => {
  const { session, attach, adapter, event, thread, calls } = fixture(t);
  let live = true;
  session.media = {
    clear() {},
    inputs: async () => {
      throw Error('missing');
    },
  };
  attach();
  const target = {
    installationId: 'i',
    workspaceId: 'w',
    nativeId: 'thread',
    runtimeId: adapter.runtimeId,
  };
  const execute = () =>
    adapter.execute(
      {
        commandId: randomUUID(),
        target,
        expiresAt: new Date(Date.now() + 10000).toISOString(),
        action: {
          kind: 'send',
          text: '',
          mode: 'steer',
          expectedTurnId: 'busy',
          attachments: [{ kind: 'image', id: randomUUID(), name: 'picture.png' }],
        },
      },
      () => live,
    );
  const begin = () => {
    thread.status.type = 'active';
    event('turn/started', { turn: { id: 'busy' } });
  };
  begin();
  assert.equal((await execute()).reason, 'transfer_failed');
  session.media.inputs = async () => {
    event('turn/started', { turn: { id: 'changed' } });
    return [{ type: 'localImage', path: 'picture.png' }];
  };
  assert.equal((await execute()).reason, 'stale_turn');
  begin();
  session.media.inputs = async () => {
    live = false;
    return [{ type: 'localImage', path: 'picture.png' }];
  };
  assert.equal((await execute()).reason, 'expired');
  assert.deepEqual(calls, []);
});

test('current settings replace catalogue values and changes require real matching notifications', async (t) => {
  const { adapter, session, thread, event, execute, calls, controls, attach } = fixture(t);
  session.announce();
  assert.deepEqual(controls(), { model: 'last', effort: 'low', source: 'last' });
  attach();
  assert.equal(controls().source, 'current');
  assert.equal(controls().model, 'foo');
  const change = (type, value) => execute({ kind: 'settings', change: { type, value } });
  assert.equal((await change('model', 'not-listed')).state, 'rejected');
  assert.equal((await change('effort', 'impossible')).state, 'rejected');
  assert.equal(calls.length, 0);
  assert.equal((await change('effort', 'high')).state, 'applied');
  assert.deepEqual(calls[0], {
    method: 'thread/settings/update',
    params: { threadId: 'thread', effort: 'high' },
  });
  assert.equal((await change('access', 'dangerFullAccess')).state, 'applied');
  assert.deepEqual(calls.at(-1).params, {
    threadId: 'thread',
    sandboxPolicy: { type: 'dangerFullAccess' },
    approvalPolicy: 'never',
  });
  assert.equal((await change('access', 'workspaceWrite')).state, 'applied');
  assert.equal(calls.at(-1).params.approvalPolicy, 'on-request');
  const original = adapter.rpc.call;
  adapter.rpc.call = async (method, params) => {
    if (method === 'thread/read') return original(method, params);
    event('thread/settings/updated', {
      threadSettings: {
        cwd: thread.cwd,
        model: 'foo',
        effort: 'low',
        approvalPolicy: 'on-request',
        sandboxPolicy: { type: 'readOnly' },
      },
    });
    return {};
  };
  assert.equal((await change('access', 'dangerFullAccess')).reason, 'settings_changed');
  assert.equal(session.state.capabilities.access.sandbox, 'readOnly');
  session.close();
  assert.equal(session.state.capabilities.controls.source, 'last');
  assert.equal(session.state.capabilities.controls.models, undefined);
});

test('legacy builds cannot mutate thread settings or run compaction', async (t) => {
  const { attach, execute, controls, calls } = fixture(t, false);
  attach();
  assert.equal(controls().model, 'foo');
  assert.equal(controls().compact, undefined);
  assert.equal((await execute({ kind: 'compact' })).state, 'rejected');
  assert.equal(
    (await execute({ kind: 'settings', change: { type: 'access', value: 'readOnly' } })).state,
    'rejected',
  );
  assert.equal(calls.length, 0);
  assert.equal(modelOption({ hidden: true, model: 'hidden' }), undefined);
});

test('join, latest occupancy, measured window, compaction order and late usage are distinct', async (t) => {
  const { event, session, execute, controls, calls, attach } = fixture(t);
  const tokens = (turnId, used, total, limit) =>
    event('thread/tokenUsage/updated', {
      turnId,
      tokenUsage: {
        last: { totalTokens: used },
        total: { totalTokens: total },
        modelContextWindow: limit,
      },
    });
  const turn = (type, id, status) => event('turn/' + type, { turn: { id, status } });
  session.beginAttach();
  tokens('previous', 15, 15, 121600);
  attach();
  assert.equal(controls().usage.used, 15);
  turn('started', 'next', 'inProgress');
  tokens('next', 15, 30, 121600);
  assert.equal(controls().usage.used, 15);
  assert.equal(controls().usage.total, 30);
  assert.equal(controls().usage.limit, 121600);
  assert.equal((await execute({ kind: 'compact' })).reason, 'busy');
  turn('completed', 'next', 'completed');
  const id = randomUUID();
  assert.equal((await execute({ kind: 'compact' }, id)).state, 'accepted');
  assert.equal((await execute({ kind: 'compact' })).state, 'rejected');
  assert.deepEqual(calls, [{ method: 'thread/compact/start', params: { threadId: 'thread' } }]);
  turn('started', 'compact', 'inProgress');
  const item = { turnId: 'compact', item: { type: 'contextCompaction', id: 'item' } };
  event('item/started', item);
  assert.equal(controls().usage, undefined);
  tokens('compact', 21, 45, null);
  event('item/completed', item);
  event('thread/status/changed', { status: { type: 'idle' } });
  assert.deepEqual(controls().compaction, { commandId: id, status: 'running' });
  turn('completed', 'compact', 'completed');
  tokens('next', 234, 999, 134);
  assert.deepEqual(controls().compaction, { commandId: id, status: 'completed' });
  assert.equal(controls().usage.used, 21);
  assert.equal(controls().usage.limit, undefined);
});

test('a late token frame cannot fill or persist the previous window after a model switch', () => {
  const writes = [];
  const controls = new CodexControls(true, [], () => {}, {
    write: (turn, model) => writes.push([turn, model]),
    read: () => undefined,
  });
  const raw = { last: { totalTokens: 500 }, modelContextWindow: 121600 };
  controls.settings({ model: 'foo' });
  controls.turnStarted('old');
  assert.ok(controls.tokens('old', raw));
  controls.turnCompleted({ id: 'old', status: 'completed' });
  controls.settings({ model: 'foo', reasoningEffort: 'high' });
  assert.equal(controls.snapshot(true).usage.limit, 121600);
  controls.settings({ model: 'bar' });
  controls.settings({ model: 'bar', reasoningEffort: 'low' });
  assert.equal(controls.tokens('old', raw), false);
  controls.restoreUsage();
  assert.equal(controls.snapshot(true).usage, undefined);
  controls.turnStarted('new');
  controls.turnCompleted({ id: 'new', status: 'completed' });
  assert.equal(controls.tokens('old', raw), false);
  assert.ok(controls.tokens('new', { ...raw, modelContextWindow: 64000 }));
  assert.equal(controls.snapshot(true).usage.limit, 64000);
  assert.deepEqual(writes, [
    ['old', 'foo'],
    ['new', 'bar'],
  ]);
  controls.close();
  controls.history({ model: 'foo', turns: [{ id: 'old', status: 'completed' }] });
  controls.settings({ model: 'bar' });
  assert.equal(controls.tokens('old', raw), false);
  assert.equal(controls.snapshot(true).usage, undefined);
});

test('compact rejection, disconnection and unrelated turns never report completion', async (t) => {
  const { event, adapter, thread, session, execute, controls, attach } = fixture(t);
  attach();
  const original = adapter.rpc.call;
  adapter.rpc.call = async (method) => {
    if (method === 'thread/read') return { thread };
    throw new NativeRejection();
  };
  assert.equal((await execute({ kind: 'compact' })).state, 'rejected');
  assert.equal(controls().compaction.status, 'failed');
  adapter.rpc.call = original;
  await execute({ kind: 'compact' });
  event('turn/started', { turn: { id: 'other' } });
  event('turn/completed', { turn: { id: 'other', status: 'completed' } });
  assert.equal(controls().compaction.status, 'unknown');
  await execute({ kind: 'compact' });
  session.close();
  assert.equal(session.state.capabilities.controls.compaction.status, 'unknown');
});
