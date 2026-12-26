const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { canResumeNative, serverFrameSchema, deviceFrameSchema, updateSchema } = require('../dist');

test('offline metadata, history and native runtime have distinct wire capabilities', () => {
  const at = new Date().toISOString();
  const session = {
    nativeId: 's',
    workspaceId: 'w',
    installationId: 'i',
    title: 'fixture',
    updatedAt: at,
    runtimeId: 'offline',
    turnId: null,
    phase: 'unloaded',
    approvals: [],
    capabilities: {
      offline: 'catalog',
      send: false,
      stop: false,
      approve: false,
      resume: true,
      busySend: 'none',
    },
  };
  const messages = [
    { messageId: 'm', role: 'user', text: 'local text', at, turnId: null, status: 'completed' },
  ];
  const history = {
    ...session,
    capabilities: { ...session.capabilities, offline: 'history', historyPage: randomUUID() },
  };
  const accepted = (s, msgs = []) => updateSchema.safeParse({ session: s, messages: msgs }).success;
  assert.ok(accepted(session));
  assert.ok(!accepted(session, messages));
  assert.ok(accepted(history, messages));
  const textPart = { revision: randomUUID(), offset: 0, final: false };
  const part = { ...messages[0], textPart };
  assert.ok(accepted(history, [part]));
  assert.ok(accepted(history, [{ ...part, textPart: { ...textPart, offset: 10, final: true } }]));
  assert.ok(!accepted(history, [part, ...messages]));
  assert.ok(!accepted(history, [{ ...part, textPart: { ...textPart, final: true } }]));
  assert.ok(!accepted(history, [{ ...part, text: 'x'.repeat(32769) }]));
  assert.ok(!canResumeNative(session));
  assert.ok(canResumeNative(history));
  for (const patch of [
    { send: true },
    { stop: true },
    { approve: true },
    { busySend: 'queue' },
    { access: { approval: 'never', sandbox: 'dangerFullAccess' } },
    { controls: { compact: true } },
    { claude: 'live' },
  ]) {
    assert.ok(!accepted({ ...history, capabilities: { ...history.capabilities, ...patch } }));
  }
  for (const patch of [
    { turnId: 't' },
    { phase: 'active' },
    { phase: 'idle' },
    { phase: 'approval' },
  ]) {
    assert.ok(!accepted({ ...history, ...patch }));
    assert.ok(!canResumeNative({ ...history, ...patch }));
  }
  const claude = { ...history, capabilities: { ...history.capabilities, claude: 'history' } };
  assert.ok(accepted(claude, messages));
  assert.ok(
    !canResumeNative({ ...history, capabilities: { ...history.capabilities, resume: false } }),
  );
  assert.ok(
    !accepted({ ...session, capabilities: { ...session.capabilities, historyPage: randomUUID() } }),
  );
});

test('accepts only explicit ready capabilities and bounded resume identities', () => {
  const old = { type: 'ready', version: 1 };
  assert.deepEqual(serverFrameSchema.parse(old), old);
  assert.ok(serverFrameSchema.safeParse({ ...old, offline: true }).success);
  assert.ok(!serverFrameSchema.safeParse({ ...old, offline: 'yes' }).success);
  const receipt = { commandId: randomUUID(), state: 'applied', resumedRuntimeId: 'live' };
  const frame = { type: 'receipt', receipt };
  assert.deepEqual(deviceFrameSchema.parse(frame), frame);
  for (const resumedRuntimeId of ['', 'a'.repeat(257)]) {
    assert.ok(
      !deviceFrameSchema.safeParse({ ...frame, receipt: { ...receipt, resumedRuntimeId } }).success,
    );
  }
});
