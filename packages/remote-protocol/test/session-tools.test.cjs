const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  commandRequestSchema,
  deviceCommandSchema,
  controlsSchema,
  messageSchema,
  supportsControl,
  nativeSessionToolsSchema,
  capabilitiesSchema,
  supportsNative,
  supportsAttachments,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
} = require('../dist');
const now = new Date().toISOString();
const scope = { commandId: randomUUID(), sessionId: randomUUID(), expectedRuntimeId: 'native' };
const target = { nativeId: 'n', installationId: 'i', workspaceId: 'w', runtimeId: 'native' };
const tools = {
  model: 'a',
  models: [
    { id: 'a', efforts: ['high', 'low'] },
    { id: 'b', efforts: ['medium'] },
  ],
  effort: 'high',
  compact: true,
  accessModes: ['readOnly', 'workspaceWrite'],
};
const image = {
  id: randomUUID(),
  name: '图1.png',
  kind: 'image',
  size: 500,
  mime: 'image/png',
  status: 'ready',
};
const send = { kind: 'send', mode: 'auto', expectedTurnId: null, text: '', attachments: [image] };
const fetchFile = { kind: 'fetch', messageId: 'msg', attachmentId: randomUUID() };
const set = (type, value) => ({ kind: 'settings', change: { type, value } });
function verify(action, expected = true) {
  assert.equal(commandRequestSchema.safeParse({ ...scope, action }).success, expected);
  const cmd = { commandId: scope.commandId, target, action, expiresAt: now };
  assert.equal(deviceCommandSchema.safeParse(cmd).success, expected);
  assert.equal(deviceCommandSchema.safeParse({ ...cmd, target: null }).success, false);
  assert.equal(
    commandRequestSchema.safeParse({ commandId: scope.commandId, action }).success,
    false,
  );
}
test('UI commands never authorize arbitrary native calls, paths or combined policy edits', () => {
  for (const a of [
    send,
    fetchFile,
    { ...fetchFile, offset: 0 },
    set('access', 'dangerFullAccess'),
    set('model', 'x'),
    set('effort', 'high'),
    { kind: 'compact' },
  ])
    verify(a);
  for (const a of [
    { kind: 'compact', force: true },
    set('access', 'unknown'),
    { kind: 'settings', change: { type: 'effort', value: 'high', sandbox: 'workspaceWrite' } },
    { kind: 'thread/settings/update' },
    { ...fetchFile, path: 'C:/secret' },
    { ...fetchFile, offset: -1 },
    { ...fetchFile, messageId: '' },
  ])
    verify(a, false);
});
test('native writes pin an existing title or goal, never a new objective or child target', () => {
  const rename = { kind: 'rename', title: '交付检查', expectedTitle: '之前的会话' };
  const pause = { kind: 'goal', operation: 'pause', expectedRevision: 'current' };
  verify(rename);
  for (const operation of ['pause', 'resume', 'cancel']) verify({ ...pause, operation });
  for (const title of ['', ' ', 'a\nb', 'a\0b', 'a'.repeat(201)])
    verify({ ...rename, title }, false);
  for (const a of [
    { ...rename, expectedTitle: undefined },
    { ...rename, agentId: 'child' },
    { ...pause, operation: 'complete' },
    { ...pause, expectedRevision: '' },
    { ...pause, objective: 'overwrite' },
  ])
    verify(a, false);
  const goal = {
    objective: '检查',
    status: 'active',
    operations: ['pause', 'cancel'],
    revision: 'current',
  };
  const subagents = { dispatched: 2, running: 1 };
  const native = nativeSessionToolsSchema.parse({ rename: true, goal, subagents });
  const s = { title: rename.expectedTitle, capabilities: { native } };
  for (const action of [rename, pause]) {
    assert.ok(supportsNative(s, action));
    assert.equal(supportsNative({ ...s, capabilities: {} }, action), false);
    assert.equal(
      supportsNative(
        {
          ...s,
          capabilities: {
            native,
            controls: { compaction: { status: 'running' } },
          },
        },
        action,
      ),
      false,
    );
  }
  assert.equal(supportsNative({ ...s, title: 'newer' }, rename), false);
  for (const titleMaxBytes of [11, 12]) {
    assert.equal(
      supportsNative({ ...s, capabilities: { native: { ...native, titleMaxBytes } } }, rename),
      titleMaxBytes === 12,
    );
  }
  assert.equal(supportsNative(s, { ...pause, expectedRevision: 'old' }), false);
  assert.equal(supportsNative(s, { ...pause, operation: 'resume' }), false);
  for (const bad of [
    { goal: { ...goal, status: 'complete' } },
    { goal: { ...goal, status: 'unknown' } },
    { goal: { ...goal, operations: ['pause', 'pause'] } },
    { goal: { ...goal, objective: 'x'.repeat(4097) } },
    { subagents: { dispatched: 1, running: 2 } },
    { subagents: { ...subagents, messages: [] } },
  ])
    assert.equal(nativeSessionToolsSchema.safeParse(bad).success, false);
  const offline = {
    offline: 'history',
    send: false,
    busySend: 'none',
    stop: false,
    approve: false,
    resume: true,
  };
  assert.equal(capabilitiesSchema.safeParse({ ...offline, native }).success, false);
  assert.equal(
    capabilitiesSchema.safeParse({ ...offline, claude: 'history', native }).success,
    false,
  );
  assert.equal(
    capabilitiesSchema.safeParse({ ...offline, claude: 'history', native: { rename: true } })
      .success,
    true,
  );
});
test('read-only metadata, old devices and running compaction never imply write support', () => {
  const compact = { kind: 'compact' };
  const caps = { controls: tools };
  for (const a of [compact, set('access', 'readOnly'), set('effort', 'low'), set('model', 'b')]) {
    assert.equal(supportsControl(caps, a), true);
    assert.equal(supportsControl({}, a), false);
    assert.equal(supportsControl({ controls: { model: 'a', effort: 'low' } }, a), false);
    assert.equal(
      supportsControl(
        { controls: { ...tools, compaction: { commandId: scope.commandId, status: 'running' } } },
        a,
      ),
      false,
    );
  }
  assert.equal(supportsControl(caps, set('effort', 'medium')), false);
  assert.equal(supportsControl(caps, set('access', 'dangerFullAccess')), false);
  assert.equal(
    supportsControl(caps, {
      kind: 'settings',
      change: { type: 'model', value: 'b', effort: 'high' },
    }),
    false,
  );
  assert.equal(
    supportsControl(caps, {
      kind: 'settings',
      change: { type: 'model', value: 'b', effort: 'medium' },
    }),
    true,
  );
});
test('usage separates totals and current context, including missing window', () => {
  for (const usage of [
    { at: now, used: 20, limit: 80, total: 120 },
    { at: now, total: 30 },
    { at: now, used: 0, limit: 0 },
  ])
    assert.deepEqual(controlsSchema.parse({ usage }), { usage });
  for (const used of [-1, 0.7, Number.MAX_SAFE_INTEGER + 1])
    assert.equal(controlsSchema.safeParse({ usage: { at: now, used } }).success, false);
});
test('replay can carry pending attachments, sending requires unique uploaded copies', () => {
  const message = {
    role: 'user',
    text: '',
    at: now,
    status: 'completed',
    turnId: 't',
    messageId: 'msg',
    attachments: [{ ...image, status: 'pending' }],
  };
  assert.deepEqual(messageSchema.parse(message), message);
  for (const attachments of [
    [],
    [image, image],
    message.attachments,
    [{ ...image, kind: 'reference' }],
    [{ ...image, size: MAX_ATTACHMENT_BYTES + 1 }],
    [{ ...image, name: '../not-a-filename' }],
    [{ ...image, url: 'data:secret' }],
    Array.from({ length: MAX_ATTACHMENTS + 1 }, () => ({ ...image, id: randomUUID() })),
  ])
    verify({ ...send, attachments }, false);
  verify({
    ...send,
    text: 'hello',
    attachments: [
      image,
      {
        ...image,
        id: randomUUID(),
        kind: 'file',
        name: '笔记.txt',
        mime: 'application/octet-stream',
      },
    ],
  });
  assert.equal(supportsAttachments({}, [image]), false);
  assert.equal(supportsAttachments({ media: { images: true } }, [image]), true);
  assert.equal(
    supportsAttachments({ media: { images: true } }, [{ ...image, kind: 'file' }]),
    false,
  );
});
