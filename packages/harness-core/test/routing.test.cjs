const test = require('node:test');
const assert = require('node:assert/strict');
const { planSend } = require('../dist');

test('attachment delivery never falls back to text or crosses compaction', () => {
  const s = { phase: 'idle', turnId: null, capabilities: { send: true } };
  const a = {
    kind: 'send',
    text: '',
    mode: 'auto',
    expectedTurnId: null,
    attachments: [{ kind: 'image' }],
  };
  assert.equal(planSend(s, a).error, 'unsupported');
  s.capabilities.media = { images: true, files: false, fetch: false };
  assert.equal(planSend(s, a).route, 'newTurn');
  s.capabilities.controls = { compaction: { status: 'running' } };
  assert.equal(planSend(s, a).error, 'unavailable');
});

test('use native delivery only when the user has not pinned the current turn', () => {
  const action = { kind: 'send', text: 'hello', mode: 'auto', expectedTurnId: '7' };
  for (const busySend of ['steer', 'queue', 'native', 'none']) {
    const session = { phase: 'active', turnId: '7', capabilities: { send: true, busySend } };
    assert.deepEqual(
      planSend(session, action),
      busySend === 'none' ? { error: 'unsupported' } : { route: busySend },
    );
    assert.deepEqual(
      planSend(session, { ...action, mode: 'steer' }),
      busySend === 'steer' ? { route: 'steer' } : { error: 'unsupported' },
    );
    assert.deepEqual(planSend({ ...session, turnId: '8' }, action), { error: 'stale_turn' });
    for (const phase of ['approval', 'input', 'error', 'unknown', 'unloaded'])
      assert.equal(planSend({ ...session, phase }, action).error, 'unavailable');
    assert.deepEqual(
      planSend({ ...session, phase: 'idle', turnId: null }, { ...action, expectedTurnId: null }),
      { route: 'newTurn' },
    );
  }
});
