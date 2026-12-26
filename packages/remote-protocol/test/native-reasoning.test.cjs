const test = require('node:test');
const assert = require('node:assert/strict');
const { serverFrameSchema, updateSchema } = require('../dist');

const time = '2026-12-25T12:00:00.000Z';
const session = {
  installationId: 'i',
  workspaceId: 'w',
  nativeId: 'n',
  runtimeId: 'r',
  title: 'Fixture',
  updatedAt: time,
  phase: 'idle',
  turnId: null,
  approvals: [],
  capabilities: { send: true, busySend: 'steer', stop: true, approve: true, resume: true },
};
const message = {
  role: 'assistant',
  messageId: 'm',
  turnId: '1',
  text: '想😊答',
  at: time,
  status: 'completed',
};
const accepts = (reasoningRanges, extra = {}) =>
  updateSchema.safeParse({ session, messages: [{ ...message, reasoningRanges, ...extra }] })
    .success;

test('RH-33 negotiates visible native reasoning without changing legacy ready frames', () => {
  const ready = { type: 'ready', version: 1 };
  assert.deepEqual(serverFrameSchema.parse(ready), ready);
  assert.ok(serverFrameSchema.safeParse({ ...ready, reasoningRanges: true }).success);
  assert.ok(accepts(undefined));
  assert.ok(
    accepts([
      [0, 1],
      [1, 3],
    ]),
  );
  assert.ok(
    accepts([[0, 3]], {
      text: '想',
      textPart: {
        offset: 0,
        revision: require('node:crypto').randomUUID(),
        final: false,
      },
    }),
  );
});

test('RH-33 rejects forged roles, split surrogate pairs, overlapping and out-of-bounds spans', () => {
  for (const spans of [
    [],
    [[0, 0]],
    [[1, 2]],
    [[2, 3]],
    [[0, 5]],
    [
      [3, 4],
      [0, 1],
    ],
    [
      [0, 3],
      [1, 4],
    ],
    [[-1, 1]],
    [[0, 1, 3]],
    [[1.5, 3]],
  ]) {
    assert.equal(accepts(spans), false, JSON.stringify(spans));
  }
  for (const role of ['user', 'tool', 'system']) assert.equal(accepts([[0, 1]], { role }), false);
});
