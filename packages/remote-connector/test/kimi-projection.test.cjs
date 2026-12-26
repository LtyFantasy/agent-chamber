const test = require('node:test');
const assert = require('node:assert/strict');
const { updateSchema, MAX_FRAME_BYTES } = require('@agent-chamber/remote-protocol');
const { KimiProjection } = require('../dist/kimi-projection');

const at = '2026-12-20T12:56:53.456Z';
const target = { session_id: 'session_a', agent_id: 'main' };
const idle = { id: target.session_id, activity: 'idle', pending_interaction: 'none' };
const active = { ...idle, activity: 'turn' };
const empty = { items: [] };
const agent = {
  ...target,
  type: 'agent',
  status: 'running',
  compacting: false,
  permission_mode: 'manual',
  model: 'flash',
  thinking: 'off',
  profile_revision: 10,
};
const turn = { turn_id: 't_a', ordinal: 0, kind: 'agent', started_at: at, status: 'running' };
const assistant = {
  type: 'assistant_message',
  item_id: 'msg:0',
  status: 'running',
  text: 'one ',
  created_at: at,
};
const message = { ...target, turn_id: turn.turn_id, item_id: assistant.item_id };
const snapshot = (items = []) => ({ ...target, type: 'turns', turns: [{ ...turn, items }] });

function create() {
  return new KimiProjection({
    nativeId: target.session_id,
    installationId: 'desktop',
    workspaceId: 'w',
    runtimeId: 'r',
    title: 'isolated',
    updatedAt: at,
    phase: 'idle',
    turnId: null,
    approvals: [],
    capabilities: {
      send: true,
      busySend: 'steer',
      stop: false,
      approve: false,
      resume: true,
      media: { files: true, images: true, fetch: true },
    },
  });
}

test('a native model switch clears usage until a current sample arrives', () => {
  const p = create();
  p.ingest({ ...agent, event_created_at: at });
  p.ingest({ type: 'context', context_tokens: 11, max_context_tokens: 99, event_created_at: at });
  assert.equal(p.state.capabilities.controls.usage.used, 11);
  const later = new Date(Date.parse(at) + 5000).toISOString();
  p.ingest({ ...agent, event_created_at: later, model: 'new-model', profile_revision: 11 });
  assert.equal(p.state.capabilities.controls.usage, undefined);
  p.ingest({ type: 'context', context_tokens: 20, max_context_tokens: 99, event_created_at: at });
  assert.equal(p.state.capabilities.controls.usage, undefined);
  p.ingest({
    type: 'context',
    context_tokens: 60,
    max_context_tokens: 200,
    event_created_at: later,
  });
  assert.equal(p.state.capabilities.controls.usage.limit, 200);
});

test('only corroborated idle can send, no inherited access or control writes', () => {
  const p = create();
  assert.equal(p.ready, false);
  assert.equal(p.state.phase, 'unknown');
  p.ingest({ ...snapshot(), agent_id: 'child' });
  p.ingest({ type: 'turns.failed' });
  assert.equal(p.ready, false);
  p.ingest({ type: 'turns', turns: [] });
  assert.equal(p.ready, true);
  p.reconcile(idle, empty);
  assert.equal(p.state.phase, 'unknown');
  assert.equal(p.state.capabilities.access.nativeMode, undefined);
  p.ingest({ ...agent, status: 'idle', permission_mode: 'auto' });
  p.ingest({
    ...agent,
    status: 'idle',
    permission_mode: 'yolo',
    profile_revision: 9,
    model: 'old',
  });
  p.ingest({ type: 'context', context_tokens: 11, max_context_tokens: 99, event_created_at: at });
  const [first] = p.reconcile(idle, empty);
  updateSchema.parse(first);
  const caps = first.session.capabilities;
  assert.equal(first.session.phase, 'idle');
  assert.equal(caps.send, true);
  assert.equal(caps.busySend, 'native');
  assert.deepEqual(caps.access, { sandbox: 'unknown', approval: 'unknown', nativeMode: 'auto' });
  assert.deepEqual(caps.controls, {
    accessModes: ['manual', 'auto', 'yolo'],
    compact: true,
    source: 'current',
    model: 'flash',
    effort: 'off',
    usage: { used: 11, limit: 99, at },
  });
  assert.equal(caps.media, undefined);
  assert.equal(caps.historyPage, undefined);
  for (const frame of [
    { ...agent, compacting: true },
    { ...agent, pending_compaction: {} },
    { ...agent, status: 'ended' },
    { ...agent, status: 'running' },
  ]) {
    p.ingest(frame);
    p.reconcile(idle, empty);
    assert.equal(p.state.phase, 'unknown');
    assert.equal(p.state.capabilities.send, false);
  }
  p.ingest({ ...agent, status: 'idle', permission_mode: 'invalid' });
  assert.equal(p.state.capabilities.access.nativeMode, undefined);
  p.reconcile({ ...idle, activity: 'background' }, empty);
  assert.equal(p.state.phase, 'unknown');
  p.ingest({ type: 'queue', inputs: [{ content: 'queued' }] });
  p.reconcile(idle, empty);
  assert.equal(p.state.phase, 'unknown');
  p.ingest({ type: 'queue', inputs: [] });
  assert.equal(p.state.phase, 'unknown');
  p.reconcile(idle, empty);
  assert.equal(p.state.phase, 'idle');
  p.reconcile(idle, {});
  assert.equal(p.state.phase, 'unknown');
  assert.equal(first.session.phase, 'idle');
});

test('late join, REST ahead of WebSocket, repeated text and terminal overlap', () => {
  const p = create();
  p.ingest(agent);
  p.ingest({ type: 'todo', items: [{ title: 'Check', status: 'in_progress' }] });
  const [start] = p.ingest(snapshot([assistant]));
  const delta = { ...message, type: 'item.delta', field: 'text', delta: 'two ' };
  p.reconcile(active, empty);
  assert.equal(p.state.phase, 'active');
  assert.deepEqual(p.state.activity, {
    turnId: 't_a',
    startedAt: at,
    steps: [{ step: 'Check', status: 'inProgress' }],
  });
  assert.equal(p.state.capabilities.stop, true);
  const [ahead] = p.ingest(snapshot([{ ...assistant, text: 'one two ' }]));
  assert.deepEqual(p.ingest(delta), []);
  const [second] = p.ingest({ ...delta, event_created_at: '2026-12-20T12:56:54.456Z' });
  assert.equal(second.messages[0].text, 'one two two ');
  assert.equal(start.messages[0].text, 'one ');
  assert.equal(ahead.messages[0].text, 'one two ');
  assert.equal(second.messages[0].messageId, start.messages[0].messageId);
  assert.deepEqual(p.ingest(snapshot([assistant])), []);
  assert.deepEqual(p.ingest({ ...delta, session_id: 'wrong' }), []);
  assert.deepEqual(p.ingest({ ...delta, agent_id: 'child' }), []);
  assert.deepEqual(
    p.ingest({ ...message, type: 'turn.updated', step: { outcome: 'completed' } }),
    [],
  );
  assert.equal(p.state.turnId, 't_a');
  const ended = { ...assistant, text: 'one two two ', status: 'ended', outcome: 'completed' };
  const [finish] = p.ingest({ ...message, type: 'item.ended', item: ended });
  assert.equal(finish.messages[0].status, 'completed');
  assert.deepEqual(p.ingest(delta), []);
  const end = {
    ...target,
    type: 'turn.ended',
    turn: { ...turn, status: 'ended', outcome: 'interrupted', continuation: 'turn' },
  };
  const [result] = p.ingest(end);
  assert.deepEqual(result.turnOutcomes, [{ turnId: 't_a', status: 'interrupted' }]);
  assert.equal(p.state.phase, 'unknown');
  const next = { ...turn, ordinal: 1, turn_id: 't_b' };
  p.ingest({ ...target, type: 'turn.started', turn: next });
  p.reconcile(active, empty);
  assert.deepEqual(p.ingest(end), []);
  assert.deepEqual(p.ingest({ type: 'turns', turns: [{ ...end.turn, items: [ended] }] }), []);
  assert.equal(p.state.turnId, 't_b');
  assert.equal(p.state.activity.steps, undefined);
  assert.equal(p.state.phase, 'active');
});

test('approval requires a pending main-agent tool and authoritative inbox, never a question', () => {
  const p = create();
  const tool = {
    type: 'tool_call',
    item_id: 'call',
    status: 'running',
    name: 'Write',
    stage: 'awaiting_approval',
    interaction_id: 'approval_a',
    input: { text: 'private' },
    display: { path: 'private' },
  };
  const entry = {
    ...target,
    kind: 'approval',
    tool_call_id: 'call',
    interaction_id: 'approval_a',
    request: { tool_name: 'Write', action: 'private', tool_input_display: 'private' },
  };
  const approval = { ...active, pending_interaction: 'approval' };
  p.ingest(agent);
  const [history] = p.ingest(snapshot([tool]));
  assert.equal(history.messages[0].text, 'File change · inProgress');
  for (const change of [
    { agent_id: 'other' },
    { session_id: 'other' },
    { tool_call_id: 'other' },
    { interaction_id: 'other' },
    { kind: 'question' },
    { status: 'ended' },
    { request: { tool_name: 'Shell' } },
    { request: { tool_name: 'Write', expires_at: '2001-01-01T00:00:00Z' } },
  ]) {
    p.reconcile(approval, { items: [{ ...entry, ...change }] });
    assert.equal(p.state.phase, 'approval');
    assert.equal(p.state.capabilities.approve, false);
  }
  const [update] = p.reconcile(approval, { items: [entry, entry] });
  updateSchema.parse(update);
  assert.doesNotMatch(JSON.stringify([history, update]), /private/);
  assert.equal(p.state.approvals.length, 1);
  assert.equal(p.state.approvals[0].requestId, 'approval_a');
  assert.deepEqual(p.state.approvals[0].decisions, ['accept', 'decline']);
  assert.equal(p.state.capabilities.send, false);
  p.reconcile({ ...active, pending_interaction: 'question' }, { items: [entry] });
  assert.equal(p.state.phase, 'input');
  assert.deepEqual(p.state.approvals, []);
  p.reconcile(active, empty);
  assert.equal(p.state.phase, 'active');
  p.reconcile(approval, { items: [entry] });
  p.ingest({ ...message, type: 'item.updated', item_id: 'call', set: { stage: 'executing' } });
  assert.deepEqual(p.state.approvals, []);
  p.reconcile(approval, { items: [entry] });
  assert.equal(p.state.capabilities.approve, false);
  const [done] = p.ingest({
    ...message,
    type: 'item.ended',
    item: { ...tool, status: 'ended', outcome: 'failed', error: 'private' },
  });
  assert.equal(done.messages[0].text, 'File change · failed');
  assert.doesNotMatch(JSON.stringify(done), /private/);
});

test('no reasoning, tool data, embedded credentials, synthetic user text or attachments', () => {
  const p = create();
  p.ingest(agent);
  const item = { ...assistant, status: 'ended', outcome: 'completed' };
  const [history] = p.ingest(
    snapshot([
      { ...item, type: 'reasoning', item_id: 'r', text: 'private' },
      { ...item, type: 'user_message', origin: { kind: 'system' }, item_id: 's', text: 'private' },
      {
        ...item,
        type: 'user_message',
        origin: { kind: 'user' },
        item_id: 'u',
        text: 'hello',
        attachments: [{ content: 'private' }],
      },
      {
        ...item,
        type: 'tool_call',
        item_id: 'm',
        name: 'mcp__chamber__topic_controller_send_message',
        input: 'private',
        output: 'private',
      },
      { ...item, type: 'tool_call', item_id: 'b', name: 'Shell', input_text: 'private' },
      { ...item, item_id: 's2', text: 'Bearer private' },
      { ...assistant, text: 'sk', debug: { text: 'private' } },
    ]),
  );
  assert.deepEqual(
    history.messages.map((m) => m.text),
    ['hello', 'MCP tool · completed', 'Command · completed', '[已隐藏]', 'sk'],
  );
  assert.doesNotMatch(JSON.stringify(history), /private/);
  const delta = { ...message, type: 'item.delta', field: 'text', delta: '-private' };
  assert.deepEqual(p.ingest({ ...delta, item_id: 'r' }), []);
  assert.deepEqual(p.ingest({ ...delta, field: 'output' }), []);
  assert.equal(p.ingest(delta)[0].messages[0].text, '[已隐藏]');
  assert.deepEqual(p.ingest(delta), []);
});

test('history is bounded, ordered and split by count and escaped UTF-8 bytes', () => {
  const p = create();
  const items = Array.from({ length: 280 }, (_, i) => ({
    ...assistant,
    item_id: String(i),
    status: 'ended',
    outcome: 'completed',
    text: i < 30 ? '\u0001'.repeat(35000) : 'x',
  }));
  const frames = p.ingest(snapshot(items));
  assert.ok(frames.length >= 4);
  for (const frame of frames) {
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) + 256 < MAX_FRAME_BYTES);
    assert.ok(frame.messages.length <= 200);
    updateSchema.parse(frame);
  }
  const all = frames.flatMap((f) => f.messages);
  assert.equal(all.length, 256);
  assert.ok(all[0].truncated);
  assert.equal(all[0].at, at);
  assert.ok(all[0].historyOrderAt < all[1].historyOrderAt);
  assert.equal(p.state.incomplete, true);
  assert.deepEqual(p.ingest(snapshot(items)), []);
});

test('REST can introduce an item before item.started without duplicating later deltas', () => {
  const p = create();
  p.ingest(agent);
  p.ingest(snapshot());
  p.reconcile(active, empty);
  const [ahead] = p.ingest(snapshot([{ ...assistant, text: 'one two ' }]));
  assert.equal(ahead.messages[0].text, 'one two ');
  assert.deepEqual(p.ingest({ ...message, type: 'item.started', item: assistant }), []);
  assert.deepEqual(p.ingest({ ...message, type: 'item.delta', field: 'text', delta: 'two ' }), []);
  const [live] = p.ingest({ ...message, type: 'item.delta', field: 'text', delta: 'three' });
  assert.equal(live.messages[0].text, 'one two three');
});

test('malformed history cannot confirm a session idle', () => {
  const p = create();
  p.ingest({ ...agent, status: 'idle' });
  p.ingest({ type: 'turns', turns: [null] });
  p.reconcile(idle, empty);
  assert.equal(p.ready, false);
  assert.equal(p.state.phase, 'unknown');
  p.ingest({ type: 'turns', turns: [] });
  p.reconcile(idle, empty);
  assert.equal(p.state.phase, 'idle');
  p.ingest({ type: 'turns', turns: [{ ...turn, kind: 'system', items: [] }] });
  p.reconcile(idle, empty);
  assert.equal(p.state.phase, 'unknown');
});
