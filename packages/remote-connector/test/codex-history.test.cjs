const test = require('node:test');
const assert = require('node:assert/strict');
const { realpathSync, statSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { CodexAdapter } = require('../dist/codex');
const { CodexSession } = require('../dist/codex-session');
const { nativeFeatures } = require('../dist/codex-rpc');
const { historyBatch, HistoryError } = require('../dist/codex-history');
const { updateSchema, commandRequestSchema } = require('@agent-chamber/remote-protocol');

const cwd = realpathSync.native(__dirname);
const info = statSync(cwd, { bigint: true });
const grant = {
  cwd,
  identity: info.dev + ':' + info.ino,
  view: { installationId: 'i', workspaceId: 'w' },
};
const head = (id, status = 'completed') => ({
  id,
  status,
  startedAt: 1700000000,
  items: [],
  itemsView: 'notLoaded',
});
const item = (turnId, id, text = id) => ({
  turnId,
  item: { id, type: 'agentMessage', text },
  startedAtMs: 1700000000100,
  completedAtMs: 1700000000300,
});
const thread = { id: 'only', cwd, turns: [], status: { type: 'idle' }, updatedAt: 1700000001 };
function setup(t, heads, read) {
  const calls = [],
    frames = [],
    remembered = [];
  const adapter = new CodexAdapter(
    {},
    [grant],
    {
      remember(id) {
        remembered.push(id);
      },
    },
    () => assert.fail('disconnected'),
  );
  const target = {
    installationId: 'i',
    workspaceId: 'w',
    runtimeId: adapter.runtimeId,
    nativeId: thread.id,
  };
  const active = heads[0]?.status === 'inProgress';
  const current = { ...thread, status: { type: active ? 'active' : 'idle' } };
  const session = new CodexSession(
    grant,
    adapter.runtimeId,
    current,
    async (update) => {
      frames.push(updateSchema.parse(update));
    },
    () => assert.fail('invalid frame'),
  );
  adapter.sessions.set(thread.id, session);
  adapter.rpc = {
    paginated: true,
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'thread/read') return { thread: current };
      assert.equal(method, 'thread/resume');
      return {
        thread: current,
        initialTurnsPage: { data: heads },
        approvalPolicy: 'never',
        sandbox: { type: 'dangerFullAccess' },
      };
    },
    read,
  };
  const open = (historyPage, live) =>
    adapter.execute(
      {
        target,
        action: { kind: 'open', historyPage },
        commandId: randomUUID(),
        expiresAt: new Date(Date.now() + 15000).toISOString(),
      },
      live,
    );
  t.after(() => session.close());
  return { session, open, calls, frames, remembered };
}

test('paged open does not ask for an unbounded response. Older pages only use the one-time local continuation', async (t) => {
  const reads = [];
  const { session, open, calls, frames } = setup(
    t,
    Array.from({ length: 8 }, (_, i) => head(String(8 - i))),
    async (method, p) => {
      reads.push(p);
      assert.equal(method, 'thread/items/list');
      assert.equal(p.threadId, 'only');
      assert.ok(p.deferImages && p.deferOutput.commandExecution && p.deferOutput.mcpToolCall);
      assert.ok(p.limit <= 16);
      return { data: [item(p.turnId, p.turnId + '-end'), item(p.turnId, p.turnId + '-start')] };
    },
  );
  assert.equal((await open()).state, 'applied');
  const resume = calls.find((c) => c.method === 'thread/resume');
  assert.equal(resume.params.excludeTurns, true);
  assert.equal(resume.params.initialTurnsPage.itemsView, 'notLoaded');
  assert.ok(reads.length < 8);
  const token = session.state.capabilities.historyPage;
  assert.ok(token);
  assert.equal((await open(randomUUID())).reason, 'stale_target');
  const before = reads.length;
  assert.equal((await open(token)).state, 'applied');
  assert.ok(reads.length > before);
  assert.equal((await open(token)).reason, 'stale_target');
  assert.equal(calls.filter((c) => c.method === 'thread/resume').length, 1);
  assert.equal(session.state.capabilities.historyPage, undefined);
  assert.equal(frames.at(-1).session.capabilities.send, true);
  assert.deepEqual(frames.at(-1).session.capabilities.access, {
    sandbox: 'dangerFullAccess',
    approval: 'never',
  });
  assert.equal(new Set(frames.flatMap((f) => f.messages.map((m) => m.messageId))).size, 16);
  assert.deepEqual(
    frames
      .at(-1)
      .messages.slice(0, 2)
      .map((m) => m.text),
    ['1-start', '1-end'],
  );
  const ordered = [...frames.at(-1).messages, ...frames.slice(0, -1).flatMap((f) => f.messages)];
  assert.equal(new Set(ordered.map((m) => m.at)).size, 1);
  const keys = ordered.map((m) => m.historyOrderAt ?? m.at);
  assert.equal(new Set(keys).size, 16);
  assert.deepEqual(keys, [...keys].sort());
});

test('active turn and buffered approval survive metadata-only resume. Late history cannot replace live messages', async (t) => {
  const { session, open, frames } = setup(
    t,
    [head('now', 'inProgress'), ...Array.from({ length: 7 }, (_, i) => head('old' + i))],
    async (_, p) => {
      if (p.turnId === 'now') {
        session.event({
          method: 'item/commandExecution/requestApproval',
          id: 17,
          params: { threadId: 'only', turnId: 'now', cwd, itemId: 'exec', command: 'demo' },
        });
      }
      return { data: [item(p.turnId, p.turnId === 'old5' ? 'answer' : p.turnId)] };
    },
  );
  assert.equal((await open()).state, 'applied');
  assert.equal(session.state.turnId, 'now');
  assert.equal(session.state.approvals.length, 1);
  session.event({
    method: 'item/completed',
    params: {
      threadId: 'only',
      turnId: 'now',
      item: { id: 'answer', type: 'agentMessage', text: 'live' },
    },
  });
  assert.equal((await open(session.history.token)).state, 'applied');
  assert.deepEqual(
    frames
      .flatMap((f) => f.messages)
      .filter((m) => m.messageId === 'answer')
      .map((m) => m.text),
    ['live'],
  );
  assert.equal(frames.at(-1).session.approvals.length, 1);
  assert.equal(frames.at(-1).session.phase, 'approval');
});

test('out-of-scope pages, expiration or invalid continuations fail closed before remembering the session', async (t) => {
  for (const mode of ['foreign', 'expired', 'loop']) {
    let live = true;
    const { session, open, remembered, frames } = setup(t, [head('t')], async () => {
      if (mode === 'expired') live = false;
      return {
        data: [item(mode === 'foreign' ? 'foreign' : 't', 'x')],
        nextCursor: mode === 'loop' ? 'repeat' : undefined,
      };
    });
    assert.equal((await open(undefined, () => live)).reason, 'history_unavailable');
    assert.equal(session.attached, false);
    assert.deepEqual(remembered, []);
    assert.equal(frames.length, 0);
  }
});

test('an interrupted older read keeps its checkpoint and cannot change a closed subscription', async (t) => {
  let closed = false;
  const { session, open, frames } = setup(t, [head('a')], async (_, p) => {
    const n = Number(p.cursor || 0);
    if (n === 6) {
      if (!closed) throw new HistoryError();
      session.close();
    }
    return { data: [item('a', String(n))], nextCursor: String(n + 1) };
  });
  await open();
  const page = session.history.token;
  assert.equal((await open(page)).state, 'rejected');
  assert.equal(session.history.token, page);
  closed = true;
  assert.equal((await open(page)).state, 'rejected');
  assert.equal(frames.length, 1);
  assert.equal(session.history, undefined);
  assert.equal(session.attached, false);
});

test('version gate, item-less turn and continuation from a native anchored cursor', async () => {
  assert.equal(nativeFeatures('app/0.179.0-alpha.5.1').history, true);
  assert.equal(nativeFeatures('app/0.159.2').history, false);
  const request = {
    commandId: randomUUID(),
    sessionId: randomUUID(),
    expectedRuntimeId: 'r',
    action: { kind: 'open', historyPage: 'native-cursor' },
  };
  assert.equal(commandRequestSchema.safeParse(request).success, false);
  const batch = await historyBatch(
    {
      read: async (method, p) => {
        if (method === 'thread/turns/list') {
          assert.equal(p.cursor, 'anchor');
          return { data: [head('a', 'inProgress')] };
        }
        assert.equal(p.turnId, 'a');
        return { data: [] };
      },
    },
    thread,
    { turnsBackwardsCursor: 'anchor' },
    () => true,
  );
  assert.equal(batch.turns[0].status, 'inProgress');
  assert.equal(batch.next, undefined);
});
