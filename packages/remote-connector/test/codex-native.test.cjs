const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { workspaceGrants } = require('../dist/pairing');
const { CodexSession } = require('../dist/codex-session');
const { CodexAdapter } = require('../dist/codex');
const { nativeFeatures, NativeRejection } = require('../dist/codex-rpc');
const { nativeGoal } = require('../dist/codex-native');
const { updateSchema } = require('@agent-chamber/remote-protocol');

async function fixture(t, enabled = true) {
  const [grant] = workspaceGrants([__dirname]);
  const thread = {
    id: randomUUID(),
    cwd: grant.cwd,
    name: 'old',
    turns: [],
    updatedAt: 1700000000,
    status: { type: 'idle' },
  };
  const updates = [],
    writes = [];
  const adapter = new CodexAdapter({}, [grant], {}, assert.fail);
  const session = new CodexSession(
    grant,
    adapter.runtimeId,
    thread,
    async (update) => updates.push(updateSchema.parse(update)),
    assert.fail,
  );
  const { installationId, workspaceId, runtimeId, nativeId } = session.state;
  adapter.sessions.set(thread.id, session);
  const f = {
    session,
    thread,
    updates,
    writes,
    adapter,
    goal: {
      threadId: thread.id,
      objective: 'finish test',
      status: 'active',
      tokensUsed: 4,
      createdAt: 100,
    },
    event: (method, params) =>
      session.event({ method, params: { threadId: thread.id, ...params } }),
    exec: (action) =>
      adapter.execute({
        action,
        target: { installationId, workspaceId, runtimeId, nativeId },
        commandId: randomUUID(),
        expiresAt: new Date(Date.now() + 30000).toISOString(),
      }),
    native: () => session.state.capabilities.native,
  };
  adapter.rpc = {
    sessionNative: enabled,
    read: async (method, params) => {
      assert.equal(method, 'thread/goal/get');
      assert.equal(params.threadId, thread.id);
      return { goal: f.goal };
    },
    call: async (method, params) => {
      if (method === 'thread/read') return { thread };
      writes.push([method, params]);
      if (method === 'thread/name/set') {
        thread.name = params.name;
        return {};
      }
      if (method === 'thread/goal/set') {
        f.goal.status = params.status;
        return { goal: f.goal };
      }
      assert.equal(method, 'thread/goal/clear');
      f.goal = null;
      return { cleared: true };
    },
  };
  session.attach(thread);
  await session.nativeTools(adapter.rpc);
  t.after(() => session.close());
  return f;
}

test('Codex revises on a new goal or status, not accounting, and bounds the displayed objective', () => {
  const raw = { threadId: 'a', objective: 'X'.repeat(4095) + '😀', status: 'active', createdAt: 1 };
  const g = nativeGoal('a', raw);
  assert.equal(g.truncated, true);
  assert.equal(g.objective.length, 4095);
  assert.equal(
    g.revision,
    nativeGoal('a', { ...raw, tokensUsed: 1, timeUsedSeconds: 22 }).revision,
  );
  assert.notEqual(g.revision, nativeGoal('a', { ...raw, createdAt: 2 }).revision);
  assert.equal(nativeGoal('b', raw), undefined);
  for (const status of ['complete', 'newStatus'])
    assert.deepEqual(nativeGoal('a', { ...raw, status }).operations, []);
  assert.equal(nativeFeatures('codex/0.179.0-alpha.5.1').native, true);
  assert.equal(nativeFeatures('codex/0.180.1').native, true);
  assert.equal(nativeFeatures('codex/0.159.2').native, false);
});

test('Codex writes native controls only and obtains matching snapshots before applied', async (t) => {
  const f = await fixture(t);
  assert.equal(
    (await f.exec({ kind: 'rename', expectedTitle: 'old', title: '新标题' })).state,
    'applied',
  );
  assert.equal(f.updates.at(-1).session.title, '新标题');
  for (const operation of ['pause', 'resume', 'cancel']) {
    const expectedRevision = f.native().goal.revision;
    assert.equal((await f.exec({ kind: 'goal', operation, expectedRevision })).state, 'applied');
    assert.equal(
      f.updates.at(-1).session.capabilities.native.goal?.status,
      operation === 'pause' ? 'paused' : operation === 'resume' ? 'active' : undefined,
    );
  }
  const threadId = f.thread.id;
  assert.deepEqual(f.writes, [
    ['thread/name/set', { threadId, name: '新标题' }],
    ['thread/goal/set', { threadId, status: 'paused', origin: 'user' }],
    ['thread/goal/set', { threadId, status: 'active', origin: 'user' }],
    ['thread/goal/clear', { threadId, origin: 'user' }],
  ]);
  f.event('thread/goal/updated', {
    goal: { threadId, objective: 'new', createdAt: 5, status: 'blocked' },
  });
  assert.deepEqual(f.native().goal.operations, ['cancel']);
  f.event('thread/goal/cleared', {});
  assert.equal(f.native().goal, undefined);
});

test('Codex rejects stale commands and an older server; missing goal reads cannot clear a goal', async (t) => {
  const f = await fixture(t);
  const rename = { kind: 'rename', expectedTitle: 'old', title: 'new' };
  const goal = { kind: 'goal', operation: 'cancel', expectedRevision: f.native().goal.revision };
  f.thread.name = 'changed';
  f.goal.createdAt++;
  assert.equal((await f.exec(rename)).state, 'rejected');
  assert.equal((await f.exec(goal)).state, 'rejected');
  f.adapter.rpc.read = async () => {
    throw new NativeRejection();
  };
  assert.equal(
    (await f.exec({ ...goal, expectedRevision: f.native().goal.revision })).state,
    'rejected',
  );
  assert.deepEqual(f.writes, []);
  const older = await fixture(t, false);
  assert.equal(older.native(), undefined);
  assert.equal((await older.exec(rename)).state, 'rejected');
  assert.deepEqual(older.writes, []);
});

test('Codex projects only same-turn child counts and clears late events on completion', async (t) => {
  const f = await fixture(t);
  const turn = { id: randomUUID(), status: 'inProgress', items: [] };
  f.event('turn/started', { turn });
  const child = 'secret-child';
  const dispatch = {
    type: 'collabAgentToolCall',
    id: 'tool',
    senderThreadId: f.thread.id,
    status: 'completed',
    tool: 'spawnAgent',
    receiverThreadIds: [child],
    prompt: 'secret-prompt',
    agentsStates: {},
  };
  const push = (item) => f.event('item/completed', { turnId: turn.id, item });
  push(dispatch);
  assert.deepEqual(f.native().subagents, { dispatched: 1 });
  push({ ...dispatch, agentsStates: { [child]: { status: 'running', message: 'secret-output' } } });
  assert.deepEqual(f.native().subagents, { dispatched: 1, running: 1 });
  push({ id: 'end', type: 'subAgentActivity', kind: 'completed', agentThreadId: child });
  assert.deepEqual(f.native().subagents, { dispatched: 1, running: 0 });
  f.session.childTurn(child, 'next', true);
  f.session.childTurn(child, 'old', false);
  assert.deepEqual(f.native().subagents, { dispatched: 1, running: 1 });
  f.session.childTurn(child, 'next', false);
  push({ ...dispatch, tool: 'followupTask', agentsStates: { [child]: { status: 'completed' } } });
  assert.deepEqual(f.native().subagents, { dispatched: 1 });
  f.session.childTurn(child, 'followup', true);
  assert.deepEqual(f.native().subagents, { dispatched: 1, running: 1 });
  f.event('turn/completed', { turn: { ...turn, status: 'completed' } });
  push(dispatch);
  assert.equal(f.native().subagents, undefined);
  assert.equal(JSON.stringify(f.updates).includes('secret-'), false);
});
