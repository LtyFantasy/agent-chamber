const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { commandRequestSchema, deviceFrameSchema, serverFrameSchema } = require('../dist');

test('presence requires bounded observations and a committed stream, legacy handshakes stay intact',()=>{
  const ready={type:'ready',version:1};
  assert.deepEqual(serverFrameSchema.parse(ready),ready);
  assert.ok(serverFrameSchema.safeParse({...ready,presence:true}).success);
  assert.deepEqual(deviceFrameSchema.parse({type:'ping'}),{type:'ping'});
  const item={installationId:'i',workspaceId:'w',nativeId:'n',runtimeId:'r',turnId:null,phase:'idle',observedAt:new Date().toISOString()};
  const ping={type:'ping',presence:{streamId:randomUUID(),through:1,observations:[item]}};
  assert.deepEqual(deviceFrameSchema.parse(ping),ping);
  for(const override of [{through:0},{observations:[{...item,title:'private'}]},{observations:Array(97).fill(item)}])
    assert.equal(deviceFrameSchema.safeParse({...ping,presence:{...ping.presence,...override}}).success,false);
});
const { capabilitiesSchema, needsAccessConfirmation, turnOutcomeSchema } = require('../dist');

test('known native access is displayed as-is, missing access requires a decision', () => {
  const capabilities = { send: true, stop: true, approve: true, resume: true, busySend: 'steer' };
  assert.deepEqual(capabilitiesSchema.parse(capabilities), capabilities);
  assert.equal(needsAccessConfirmation(), true);
  const full = { sandbox: 'dangerFullAccess', approval: 'never' };
  for (const access of [
    full,
    { sandbox: 'readOnly', approval: 'on-request' },
    { sandbox: 'workspaceWrite', approval: 'untrusted' },
  ]) {
    assert.deepEqual(capabilitiesSchema.parse({ ...capabilities, access }).access, access);
    assert.equal(needsAccessConfirmation(access), false);
  }
  assert.ok(needsAccessConfirmation({ ...full, approval: 'unknown' }));
  assert.ok(needsAccessConfirmation({ ...full, sandbox: 'unknown' }));
  const send = {
    commandId: randomUUID(),
    sessionId: randomUUID(),
    expectedRuntimeId: 'r',
    action: {
      kind: 'send',
      text: 'test',
      mode: 'auto',
      expectedTurnId: null,
      confirmUnknownAccess: true,
    },
  };
  assert.deepEqual(commandRequestSchema.parse(send), send);
  for (const patch of [
    { confirmUnknownAccess: 'yes' },
    { sandbox: 'dangerFullAccess' },
    { approvalPolicy: 'never' },
  ])
    assert.equal(
      commandRequestSchema.safeParse({ ...send, action: { ...send.action, ...patch } }).success,
      false,
    );
});

test('Antigravity native input is an idle human send, never a confirmation or a notification', () => {
  const { deviceCommandSchema, topicReminder } = require('../dist');
  const notification = { topicId: randomUUID(), messageId: randomUUID() };
  const action = {
    kind: 'send', text: topicReminder(notification), mode: 'auto',
    expectedTurnId: null, antigravityAccess: 'native',
  };
  const commandId = randomUUID();
  const request = { commandId, sessionId: randomUUID(), expectedRuntimeId: 'r', action };
  const frame = {
    commandId, action, expiresAt: '2099-01-01T00:00:00Z',
    target: { installationId: 'i', workspaceId: 'w', nativeId: 'n', runtimeId: 'r' },
  };
  assert.deepEqual(commandRequestSchema.parse(request), request);
  assert.deepEqual(deviceCommandSchema.parse(frame), frame);
  for (const patch of [
    { confirmUnknownAccess: true }, { mode: 'steer' }, { expectedTurnId: 'turn' },
    { antigravityAccess: 'full' },
  ]) {
    assert.equal(commandRequestSchema.safeParse({ ...request, action: { ...action, ...patch } }).success, false);
  }
  for (const patch of [{ notification }, { idleWake: true }])
    assert.equal(deviceCommandSchema.safeParse({ ...frame, ...patch }).success, false);
});

test('terminal evidence is scoped to this session and legacy frames retain their exact payload', () => {
  const update = {
    session: {
      installationId: 'i',
      workspaceId: 'w',
      nativeId: 'n',
      runtimeId: 'r',
      title: 'fixture',
      phase: 'idle',
      turnId: null,
      updatedAt: '2026-12-18T00:00:00Z',
      capabilities: { send: true, stop: false, approve: false, resume: true, busySend: 'none' },
      approvals: [],
    },
    messages: [],
  };
  const frame = { type: 'update', streamId: randomUUID(), seq: 1, update };
  assert.deepEqual(deviceFrameSchema.parse(frame), frame);
  const terminal = { turnId: 't1', status: 'interrupted' };
  const valid = { ...frame, update: { ...update, turnOutcomes: [terminal] } };
  assert.deepEqual(deviceFrameSchema.parse(valid), valid);
  for (const field of [
    { runtimeId: 'foreign' },
    { turnId: '' },
    { status: 'accepted' },
    { status: 'idle' },
  ])
    assert.equal(turnOutcomeSchema.safeParse({ ...terminal, ...field }).success, false);
  assert.equal(
    deviceFrameSchema.safeParse({
      ...frame,
      update: { ...update, turnOutcomes: Array(201).fill(terminal) },
    }).success,
    false,
  );
});

test('only paired endpoint can speak v1; disallow unnegotiated or malformed frames', () => {
  const hello = { type: 'hello', version: 1, workspaces: [] };
  assert.deepEqual(deviceFrameSchema.parse(hello), hello);
  for (const bad of [{ version: 2 }, { owner: 'other' }, { type: 'ready' }, { workspaces: [{}] }]) {
    assert.equal(deviceFrameSchema.safeParse({ ...hello, ...bad }).success, false);
  }
  assert.equal(serverFrameSchema.safeParse(hello).success, false);
});
test('command identity is separate from executable native target', () => {
  const c = {
    commandId: randomUUID(),
    sessionId: randomUUID(),
    expectedRuntimeId: 'runtime',
    action: { kind: 'send', text: 'hello', mode: 'auto', expectedTurnId: null },
  };
  assert.deepEqual(commandRequestSchema.parse(c), c);
  for (const bad of [
    { sessionId: null },
    { action: { ...c.action, text: ' ' } },
    { action: { kind: 'approve', decision: 'allowAlways' } },
    { nativeId: 'other' },
    { action: { kind: 'create', workspaceId: 'w', installationId: 'i' } },
  ]) {
    assert.equal(commandRequestSchema.safeParse({ ...c, ...bad }).success, false);
  }
});
