const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, rmSync, renameSync, mkdirSync, statSync, realpathSync } = require('node:fs');
const { join } = require('node:path');
const { deviceFrameSchema, MAX_FRAME_BYTES } = require('@agent-chamber/remote-protocol');
const { allows } = require('../dist/pairing');
const { CodexSession } = require('../dist/codex-session');

function project(t, legacy = false) {
  const base = mkdtempSync(join(__dirname, 'project-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const folder = join(base, 'data');
  mkdirSync(folder);
  const cwd = realpathSync.native(folder),
    stat = statSync(cwd, { bigint: true });
  const grant = {
    cwd,
    identity: stat.dev + ':' + stat.ino,
    view: { installationId: 'codex', workspaceId: 'project', create: true },
  };
  const updates = [];
  const thread = { id: 'id', cwd, turns: [], status: { type: 'idle' }, updatedAt: 1700000000 };
  const session = new CodexSession(
    grant,
    'runtime',
    thread,
    async (update) => updates.push(update),
    () => assert.fail('publish'),
    legacy,
  );
  return { base, grant, session, thread, updates };
}

test('native plans, tool categories and start time follow only the current turn', (t) => {
  const { session, thread, updates } = project(t, true);
  session.attach(thread);
  const event = (method, params) => session.event({ method, params });
  event('turn/started', { turn: { id: 'one', startedAt: 1700000000 } });
  const steps = [
    { step: ' finished ', status: 'completed' },
    { step: 'a'.repeat(255) + '🙂', status: 'inProgress', private: 'EXCLUDED' },
    ...Array.from({ length: 24 }, () => ({ step: 'next', status: 'pending' })),
  ];
  event('turn/plan/updated', { turnId: 'one', explanation: 'EXCLUDED', plan: steps });
  const current = updates.at(-1).session.activity;
  assert.equal(current.turnId, 'one');
  assert.equal(current.startedAt, '2023-11-14T22:13:20.000Z');
  assert.equal(current.steps.length, 20);
  assert.deepEqual(current.steps.slice(0, 2), [
    { step: 'finished', status: 'completed' },
    { step: 'a'.repeat(255), status: 'inProgress' },
  ]);
  const item = (type, id, status = 'completed') =>
    event('item/completed', {
      turnId: 'one',
      item: {
        type,
        id,
        status,
        text: type === 'plan' ? 'Visible plan' : 'EXCLUDED',
        arguments: 'EXCLUDED',
      },
    });
  item('plan', 'p');
  item('mcpToolCall', 'm');
  item('commandExecution', 'c');
  item('fileChange', 'f', 'EXCLUDED');
  const messages = updates.flatMap((u) => u.messages);
  assert.equal(messages[0].activityKind, 'plan');
  assert.deepEqual(
    messages.slice(1).map((m) => [m.text, m.messageId]),
    [
      ['MCP tool · completed', 'one:mcp:1'],
      ['Command · completed', 'one:tool:1'],
      ['File change · unknown', 'one:tool:2'],
    ],
  );
  assert.ok(!JSON.stringify(updates).includes('EXCLUDED'));
  event('turn/started', { turn: { id: 'two' } });
  event('turn/plan/updated', { turnId: 'one', plan: steps });
  event('turn/completed', { turn: { id: 'one', status: 'completed' } });
  assert.deepEqual(updates.at(-1).session.activity, { turnId: 'two' });
  event('turn/plan/updated', { turnId: 'two', plan: [null, { status: 'bad', step: 'hidden' }] });
  assert.deepEqual(updates.at(-1).session.activity, { turnId: 'two' });
  event('turn/completed', { turn: { id: 'two', status: 'completed' } });
  assert.equal(updates.at(-1).session.activity, undefined);
});

test('RH-21 a real-time Chamber completion proves one message, never a post body, tool argument or replay', (t) => {
  const { session, thread, updates } = project(t);
  const proof = randomUUID(),
    messageId = randomUUID();
  const message = { id: messageId, notification: { proof }, content: 'EXCLUDED' };
  const json = (value) => ({ type: 'text', text: JSON.stringify(value) });
  const result = { content: [json({ code: 200, message: 'success', data: message })] };
  const item = {
    id: 'call',
    type: 'mcpToolCall',
    server: 'chamber',
    tool: 'topic_controller_send_message',
    status: 'completed',
    arguments: { content: 'EXCLUDED' },
    error: null,
    result,
  };
  const live = (overrides = {}, params = {}, method = 'item/completed') =>
    session.event({
      method,
      params: { threadId: thread.id, turnId: 'turn', item: { ...item, ...overrides }, ...params },
    });
  const target = {
    installationId: 'codex',
    workspaceId: 'project',
    nativeId: thread.id,
    runtimeId: 'runtime',
  };
  const origin = { type: 'origin', target, turnId: 'turn', messageId, proof };
  assert.equal(live(), undefined);
  assert.equal(session.state.directory.origin, false);
  session.beginAttach();
  assert.equal(live(), undefined);
  session.attach({
    ...thread,
    status: { type: 'active' },
    turns: [
      {
        id: 'turn',
        status: 'inProgress',
        items: [
          item,
          { type: 'fileChange', id: 'current', status: 'inProgress', changes: 'EXCLUDED' },
        ],
        startedAt: 1700000000,
      },
    ],
  });
  const running = updates.flatMap((u) => u.messages).find((m) => m.messageId === 'current');
  assert.equal(running.status, 'streaming');
  assert.equal(running.text, 'File change · inProgress');
  assert.equal(updates.at(-1).session.activity.startedAt, '2023-11-14T22:13:20.000Z');
  assert.equal(live({}, {}, 'item/started'), undefined);
  assert.equal(live({}, { turnId: 'prior' }), undefined);
  assert.equal(live({}, { threadId: 'other' }), undefined);
  assert.deepEqual(live(), origin);
  assert.equal(session.state.directory.origin, true);
  assert.equal(session.state.directory.lastActivityAt, '2023-11-14T22:13:20.000Z');
  assert.deepEqual(live({ result: { structuredContent: { data: { data: message } } } }), origin);
  assert.deepEqual(live({ result: { structuredContent: message, ...result } }), origin);
  for (const invalid of [
    { server: 'other' },
    { tool: 'get_topic_digest' },
    { status: 'failed' },
    { error: { message: 'error' } },
    { result: { ...result, isError: true } },
    { result: { structuredContent: { ...message, idempotentReplay: true } } },
    { result: { content: [json({ code: 400, data: message })] } },
    { result: { content: [json({ data: { data: { data: message } } })] } },
    { result: { content: [json({ content: JSON.stringify(message) })] } },
    { result: { content: [json({ metadata: message })] } },
    { result: { content: [json({ ...message, notification: { proof: 'invalid' } })] } },
    { result: { content: [json(message), json({ ...message, id: randomUUID() })] } },
    {
      result: {
        content: [json({ ...message, idempotentReplay: true })],
        structuredContent: message,
      },
    },
    { result: { content: [{ type: 'text', text: 'prefix ' + JSON.stringify(message) }] } },
    { result: {}, arguments: message },
  ])
    assert.equal(live(invalid), undefined);
  const serialized = JSON.stringify(updates);
  for (const value of [proof, messageId, 'EXCLUDED', 'topic_controller_send_message'])
    assert.ok(!serialized.includes(value));
  session.close();
  assert.equal(live(), undefined);
  assert.equal(session.state.activity, undefined);
});

test('reject subfolders and a new directory replacing the same authorised path', (t) => {
  const { base, grant } = project(t);
  assert.ok(allows(grant, grant.cwd));
  const child = join(grant.cwd, 'inside');
  mkdirSync(child);
  assert.ok(!allows(grant, child));
  renameSync(grant.cwd, join(base, 'prior'));
  mkdirSync(grant.cwd);
  assert.ok(!allows(grant, grant.cwd));
});

test('snapshot batches fit the actual UTF-8 wire budget and mark interrupted history', (t) => {
  const { session, thread, updates } = project(t);
  const items = Array.from({ length: 214 }, (_, i) => ({
    id: 'id-' + i,
    type: 'agentMessage',
    text: i < 10 ? '文'.repeat(35000) : 'test',
  }));
  const turns = Array.from({ length: 412 }, (_, i) => ({
    id: i === 0 ? 'old' : 'turn-' + i + '字'.repeat(230),
    status: ['interrupted', 'failed', 'completed'][i % 3],
    items: i === 0 ? items : [],
  }));
  session.attach({ ...thread, turns });
  assert.deepEqual(
    updates.flatMap((u) => u.turnOutcomes ?? []),
    turns.map(({ id, status }) => ({ turnId: id, status })),
  );
  const messages = updates.flatMap((u) => u.messages);
  assert.equal(messages.length, 214);
  assert.equal(messages[0].truncated, true);
  assert.equal(messages[0].text.length, 32768);
  assert.ok(updates.length > 2);
  for (const update of updates) {
    assert.equal(update.session.incomplete, true);
    const frame = deviceFrameSchema.parse({
      type: 'update',
      streamId: 'e4204c8d-343d-4c35-824b-e822fbe26e1a',
      seq: 1,
      update,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= MAX_FRAME_BYTES);
  }
});

test('native display text remains valid across UTF-16 boundaries and damaged prompts cannot grant access', (t) => {
  const { session, thread, updates } = project(t);
  const name = '文'.repeat(511) + '🌳';
  session.attach({
    ...thread,
    name,
    status: { type: 'active', activeFlags: [] },
    turns: [
      {
        id: 'turn',
        status: 'inProgress',
        items: [{ id: 'm', type: 'agentMessage', text: '🌳\0文\ud800' }],
      },
    ],
  });
  assert.equal(updates.at(-1).session.title, '文'.repeat(511));
  assert.equal(updates.at(-1).messages[0].text, '🌳�文�');
  session.event({ method: 'thread/name/updated', params: { threadId: 'id', threadName: '💡\0' } });
  assert.equal(updates.at(-1).session.title, '💡�');
  const method = 'item/commandExecution/requestApproval';
  const params = { threadId: 'id', turnId: 'turn', itemId: 'exec', cwd: thread.cwd };
  for (const [i, command] of ['a\0b', '文'.repeat(3999) + '🌳' + 'c'.repeat(4192)].entries()) {
    session.event({ method, id: i, params: { ...params, command } });
    const approval = updates.at(-1).session.approvals.at(-1);
    assert.ok(approval.detail.endsWith('…'));
    assert.doesNotMatch(approval.detail, /[\u0000\ud800-\udfff]/u);
    assert.equal(session.decide('n:' + i, 'accept'), undefined);
  }
});

test('settings replace native access, including during resume, and unload clears it', (t) => {
  const { session, thread, updates } = project(t);
  const access = () => updates.at(-1).session.capabilities.access;
  const notify = (settings) =>
    session.event({
      method: 'thread/settings/updated',
      params: { threadId: thread.id, threadSettings: { cwd: thread.cwd, ...settings } },
    });
  const unknown = { sandbox: 'unknown', approval: 'unknown' };
  session.announce();
  assert.deepEqual(access(), unknown);
  session.beginAttach();
  notify({
    sandboxPolicy: { type: 'dangerFullAccess' },
    approvalPolicy: 'never',
    activePermissionProfile: { id: 'private-profile' },
  });
  session.attach(thread, { sandbox: { type: 'readOnly' }, approvalPolicy: 'on-request' });
  assert.deepEqual(updates.at(-2).session.capabilities.access, {
    sandbox: 'readOnly',
    approval: 'on-request',
  });
  assert.deepEqual(access(), { sandbox: 'dangerFullAccess', approval: 'never' });
  session.event({ method: 'turn/started', params: { turn: { id: 'run' } } });
  assert.deepEqual(access(), { sandbox: 'dangerFullAccess', approval: 'never' });
  assert.ok(!JSON.stringify(updates).includes('private-profile'));
  notify({
    sandboxPolicy: { type: 'externalSandbox' },
    approvalPolicy: {
      granular: { sandbox_approval: true, rules: true, mcp_elicitations: false },
    },
  });
  assert.deepEqual(access(), { sandbox: 'externalSandbox', approval: 'granular' });
  notify({ sandboxPolicy: { type: 'custom' }, approvalPolicy: { granular: {} } });
  assert.deepEqual(access(), unknown);
  notify({ sandboxPolicy: { type: 'workspaceWrite' }, approvalPolicy: 'custom' });
  assert.deepEqual(access(), { sandbox: 'workspaceWrite', approval: 'unknown' });
  notify({ sandboxPolicy: { type: 'workspaceWrite' }, approvalPolicy: 'untrusted' });
  session.event({ method: 'thread/status/changed', params: { status: { type: 'notLoaded' } } });
  assert.equal(session.attached, false);
  assert.deepEqual(access(), unknown);
  session.attach(thread);
  assert.deepEqual(access(), unknown);
  notify({
    cwd: join(thread.cwd, 'elsewhere'),
    sandboxPolicy: { type: 'dangerFullAccess' },
    approvalPolicy: 'never',
  });
  assert.equal(session.attached, false);
  assert.deepEqual(access(), unknown);
  assert.equal(updates.at(-1).session.capabilities.send, false);
});

test('an escaped message fits a full approval snapshot without losing pending requests', (t) => {
  const { session, thread, updates } = project(t);
  session.attach(thread);
  session.event({ method: 'turn/started', params: { turn: { id: 'busy' } } });
  for (let id = 0; id < 16; id++) {
    session.event({
      id,
      method: 'item/commandExecution/requestApproval',
      params: {
        turnId: 'busy',
        itemId: 'request-' + id,
        cwd: thread.cwd,
        command: '中'.repeat(8100),
      },
    });
  }
  session.event({
    method: 'item/completed',
    params: {
      turnId: 'busy',
      item: { id: 'long', type: 'agentMessage', text: '\u0001'.repeat(32768) },
    },
  });
  const update = updates.at(-1);
  assert.equal(update.session.approvals.length, 16);
  assert.equal(update.messages[0].truncated, true);
  const frame = deviceFrameSchema.parse({
    type: 'update',
    streamId: 'e4204c8d-343d-4c35-824b-e822fbe26e1a',
    seq: 1,
    update,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= MAX_FRAME_BYTES);
});

test('terminal evidence does not depend on output, activity or the last item status', (t) => {
  const { session, thread, updates } = project(t);
  const turn = (method, id, status) => session.event({ method, params: { turn: { id, status } } });
  const outcomes = () => updates.flatMap((u) => u.turnOutcomes ?? []);
  session.attach(thread);
  turn('turn/started', 'silent');
  session.event({ method: 'thread/status/changed', params: { status: { type: 'idle' } } });
  assert.deepEqual(outcomes(), []);
  turn('turn/completed', 'silent', 'interrupted');
  assert.deepEqual(updates.at(-1).messages, []);
  assert.equal(updates.at(-1).session.runtimeId, 'runtime');
  turn('turn/started', 'silent');
  assert.equal(session.state.turnId, null);
  turn('turn/started', 'item');
  for (const method of ['item/started', 'item/completed'])
    session.event({
      method,
      params: { turnId: 'item', item: { id: 'answer', type: 'agentMessage', text: 'done' } },
    });
  turn('turn/completed', 'item', 'failed');
  assert.deepEqual(updates.at(-1).messages, []);
  assert.equal(updates.at(-2).messages[0].status, 'completed');
  turn('turn/completed', 'item', 'completed');
  turn('turn/completed', 'unexpected', 'futureStatus');
  assert.deepEqual(outcomes(), [
    { turnId: 'silent', status: 'interrupted' },
    { turnId: 'item', status: 'failed' },
  ]);
});

test('late completion keeps the new turn, approval, stream and legacy item numbering', (t) => {
  const { session, thread, updates } = project(t, true);
  session.attach(thread);
  const event = (method, params, id) => session.event({ method, params, id });
  for (const turnId of ['old', 'new']) {
    event('turn/started', { turn: { id: turnId } });
    event('item/started', { turnId, item: { id: 'item-1', type: 'agentMessage', text: turnId } });
    event('item/agentMessage/delta', { turnId, itemId: 'item-1', delta: '!' });
  }
  event(
    'item/commandExecution/requestApproval',
    { turnId: 'new', itemId: 'exec', cwd: thread.cwd, command: 'command' },
    10,
  );
  event('turn/completed', { turn: { id: 'old', status: 'interrupted' } });
  const late = updates.at(-1);
  assert.deepEqual(late.turnOutcomes, [{ turnId: 'old', status: 'interrupted' }]);
  assert.equal(late.messages.length, 1);
  assert.equal(late.messages[0].text, 'old!');
  assert.equal(late.messages[0].status, 'interrupted');
  event('turn/started', { turn: { id: 'old' } });
  assert.equal(session.state.phase, 'approval');
  assert.equal(session.state.turnId, 'new');
  assert.equal(session.decide('n:10', 'decline'), 10);
  event('item/started', {
    turnId: 'new',
    item: { id: 'item-2', type: 'agentMessage', text: 'second' },
  });
  event('turn/completed', { turn: { id: 'new', status: 'completed' } });
  assert.deepEqual(
    updates.at(-1).messages.map((m) => [m.messageId, m.text, m.status]),
    [
      ['new:assistant:1', 'new!', 'completed'],
      ['new:assistant:2', 'second', 'completed'],
    ],
  );
  assert.deepEqual(updates.at(-1).turnOutcomes, [{ turnId: 'new', status: 'completed' }]);
});

test('history, buffered events and repeated snapshots agree on one result per runtime and turn', (t) => {
  const { session, thread, updates } = project(t);
  const ended = { id: 'one', status: 'interrupted', items: [] };
  session.beginAttach();
  session.event({ method: 'turn/started', params: { turn: { id: ended.id } } });
  session.event({ method: 'turn/completed', params: { turn: ended } });
  const snapshot = {
    ...thread,
    turns: [ended, { id: 'unproven', status: 'inProgress', items: [] }],
  };
  session.attach(snapshot);
  session.announce();
  session.close();
  session.attach(snapshot);
  assert.equal(session.state.turnId, null);
  assert.deepEqual(
    updates.flatMap((u) => u.turnOutcomes ?? []),
    [{ turnId: 'one', status: 'interrupted' }],
  );
});

test('unsupported or hidden approval scope cannot grant permissions', (t) => {
  const { session, thread, updates } = project(t);
  session.attach({
    ...thread,
    status: { type: 'active', activeFlags: [] },
    turns: [{ id: 'turn', status: 'inProgress', items: [] }],
  });
  const params = { threadId: 'id', turnId: 'turn', itemId: 'exec', cwd: thread.cwd };
  const method = 'item/commandExecution/requestApproval';
  session.event({ method, id: 1, params: { ...params, command: 'large '.repeat(2000) } });
  session.event({ method, id: 2, params: { ...params, command: 'example' } });
  session.event({ method, id: 3, params: { ...params, command: 'hidden', kind: 'writeStdin' } });
  session.event({ method, id: 4, params: { ...params, command: 'stale', turnId: 'old' } });
  session.event({ method: 'item/tool/requestUserInput', id: 5, params });
  const approvals = updates.at(-1).session.approvals;
  assert.equal(approvals.length, 2);
  assert.equal(session.decide('n:1', 'accept'), undefined);
  assert.equal(session.decide('n:2', 'accept'), 2);
  assert.equal(session.decide('n:2', 'accept'), undefined);
  session.event({
    method,
    id: 6,
    params: {
      ...params,
      command: 'extra',
      additionalPermissions: { fileSystem: { read: ['private-file'] } },
    },
  });
  assert.equal(session.decide('n:6', 'accept'), undefined);
  assert.equal(session.decide('n:6', 'cancel'), undefined);
  assert.equal(session.decide('n:6', 'decline'), 6);
  assert.ok(!JSON.stringify(updates).includes('private-file'));
  session.event({
    method,
    id: 7,
    params: {
      ...params,
      command: 'different',
      availableDecisions: ['acceptForSession', 'cancel'],
    },
  });
  assert.equal(session.decide('n:7', 'accept'), undefined);
  assert.equal(session.decide('n:7', 'decline'), undefined);
  assert.deepEqual(updates.at(-1).session.approvals.at(-1).decisions, ['cancel']);
  assert.equal(session.decide('n:7', 'cancel'), 7);
  assert.equal(session.decide('n:7', 'cancel'), undefined);
  session.event({
    method: 'turn/completed',
    params: { turn: { id: 'turn', status: 'interrupted' } },
  });
  assert.equal(session.decide('n:1', 'accept'), undefined);
  assert.equal(updates.at(-1).session.phase, 'idle');
  assert.deepEqual(updates.at(-1).session.approvals, []);
});

test('legacy CLI replay and live IDs agree across repeated same-text messages', (t) => {
  const { grant, thread, updates } = project(t);
  const adapter = () =>
    new CodexSession(
      grant,
      'runtime',
      thread,
      async (update) => updates.push(update),
      () => assert.fail('publish'),
      true,
    );
  const live = adapter();
  live.attach(thread);
  live.event({ method: 'turn/started', params: { turn: { id: 'one' } } });
  const user = (id) => ({ id, type: 'userMessage', content: [{ type: 'text', text: 'repeat' }] });
  for (const item of [user('uuid1'), user('uuid2')]) {
    for (const method of ['item/started', 'item/completed']) {
      live.event({ method, params: { item, turnId: 'one' } });
    }
  }
  const keys = updates.flatMap((u) => u.messages.map((m) => m.messageId));
  assert.equal(new Set(keys).size, 2);
  const other = adapter();
  other.attach({
    ...thread,
    turns: [{ id: 'one', status: 'completed', items: [user('item-1'), user('item-2')] }],
  });
  assert.deepEqual(
    updates.at(-1).messages.map((m) => m.messageId),
    [...new Set(keys)],
  );
});
