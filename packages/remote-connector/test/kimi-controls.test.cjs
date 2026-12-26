const test = require('node:test');
const assert = require('node:assert/strict');
const { KimiCompaction, kimiModels, profilePatch } = require('../dist/kimi-controls');

test('only configured model aliases and distinct, valid efforts reach the client', async () => {
  const host = {
    api: async (route) => {
      assert.equal(route, 'models');
      return {
        items: [
          {
            model: 'flash',
            support_efforts: ['high', 'off', 'high', null, '<bad>'],
            provider: 'private',
          },
          { model: 'flash', support_efforts: ['low'] },
          { model: 'https://local.invalid' },
          { model: 'sk-secret' },
          { model: 'other' },
        ],
      };
    },
  };
  assert.deepEqual(await kimiModels(host), [
    { id: 'flash', efforts: ['high', 'off'] },
    { id: 'other', efforts: [] },
  ]);
  assert.deepEqual(profilePatch({ type: 'model', value: 'flash', effort: 'off' }), {
    model: 'flash',
    thinking: 'off',
  });
  assert.deepEqual(profilePatch({ type: 'effort', value: 'high' }), { thinking: 'high' });
});

function track(t) {
  const states = [];
  const compaction = new KimiCompaction('cmd', (p) => {
    assert.equal(p.commandId, 'cmd');
    states.push(p.status);
  });
  t.after(() => compaction.close());
  const frame = (type, data) => compaction.event({ type, ...data });
  return {
    states,
    admit: () => compaction.admit(),
    start: () => {
      frame('agent', { compacting: true });
      frame('turn.started', { turn: { kind: 'system', turn_id: 'turn' } });
    },
    item: (extra = {}, turn_id = 'turn') =>
      frame('item.ended', {
        turn_id,
        item: {
          kind: 'compaction',
          type: 'system',
          status: 'ended',
          trigger: 'manual',
          outcome: 'completed',
          ...extra,
        },
      }),
    end: (outcome = 'completed') =>
      frame('turn.ended', { turn: { kind: 'system', turn_id: 'turn', status: 'ended', outcome } }),
    idle: () => frame('agent', { compacting: false }),
  };
}
test('early live result requires admission and correlated manual completion', (t) => {
  const c = track(t);
  c.start();
  c.item();
  c.end();
  c.idle();
  assert.deepEqual(c.states, []);
  c.admit();
  assert.deepEqual(c.states, ['running', 'completed']);
});
test('idle, automatic, wrong prompt or wrong turn cannot prove manual success', (t) => {
  for (const item of [
    () => {},
    (c) => c.item({ trigger: 'auto' }),
    (c) => c.item({ prompt_id: 'other' }),
    (c) => c.item({}, 'other'),
  ]) {
    const c = track(t);
    c.admit();
    c.start();
    item(c);
    c.end();
    assert.deepEqual(c.states, ['running']);
    c.idle();
    assert.deepEqual(c.states, ['running', 'unknown']);
  }
});
test('native compression failure remains a failure when the system turn ends', (t) => {
  const c = track(t);
  c.admit();
  c.start();
  c.item({ outcome: 'failed' });
  c.end();
  c.idle();
  assert.deepEqual(c.states, ['running', 'failed']);
});
