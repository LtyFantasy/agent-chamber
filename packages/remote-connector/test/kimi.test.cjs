const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, mkdir, realpath, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocketServer } = require('ws');
const { updateSchema } = require('@agent-chamber/remote-protocol');
const { KimiAdapter } = require('../dist/kimi');
const { KapHost } = require('../dist/kimi-kap');
const { workspaceGrants } = require('../dist/pairing');

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(15);
  }
  assert.fail('Expected a native state transition');
}

// Real loopback HTTP, WS and file discovery. No Kimi install, API key or model is needed.
async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'chamber-kap-')));
  const cwd = join(home, 'approved');
  const dir = join(home, 'server', 'instances');
  await mkdir(dir, { recursive: true });
  await mkdir(cwd);
  const token = randomUUID();
  await writeFile(join(home, 'server.token'), token);
  const info = {
    product: 'kimi-code-desktop',
    host_version: '2.10.1',
    server_id: 'local',
    host: '127.0.0.1',
    pid: process.pid,
  };
  const meta = {
    product: info.product,
    server_id: 'local',
    server_version: info.host_version,
    home_dir: home,
    kimi_agent_protocol_version: '1.0.0',
    dangerous_bypass_auth: false,
    capabilities: { websocket: true },
  };
  const id = 'session_' + randomUUID();
  const at = new Date().toISOString();
  const detail = {
    id,
    cwd,
    workspace_root: cwd,
    workspace_id: 'wd_test',
    client_kind: 'desktop',
    title: 'original',
    activity: 'turn',
    pending_interaction: 'none',
    updated_at: at,
    archived: false,
  };
  const head = {
    turn_id: 't_live',
    ordinal: 1,
    kind: 'agent',
    started_at: at,
    status: 'running',
    items: [],
  };
  const events = { session_id: id, agent_id: 'main' };
  const calls = [],
    sockets = [],
    updates = [],
    saved = new Map(),
    proofs = [];
  const state = { meta, info, detail, head, sockets, calls, updates, proofs, events, token, home };
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname.slice('/api/v1/'.length);
    const session = 'sessions/' + id;
    let data,
      code = 0;
    switch (route) {
      case 'meta':
        data = meta;
        break;
      case 'models':
        data = { items: [{ model: 'flash', support_efforts: ['off', 'high'] }] };
        break;
      case 'workspaces':
        data = {
          items: [
            ...(state.otherProjects ?? []),
            { id: 'wd_test', root: cwd },
            { id: 'wd_private', root: home },
          ],
        };
        break;
      case 'sessions':
        if (req.method === 'POST') {
          let body = '';
          for await (const c of req) body += c;
          calls.push(JSON.parse(body));
          if (state.createResult) data = state.createResult;
          else code = 40902;
          break;
        }
        assert.equal(url.searchParams.get('workspace_id'), 'wd_test');
        data = {
          items: state.empty
            ? []
            : [
                detail,
                { ...detail, id: 'session_' + randomUUID(), cwd: home },
                { ...detail, id: '../bad' },
              ],
        };
        break;
      case session:
        data = detail;
        break;
      case session + '/interactions':
        data = { items: [] };
        break;
      case session + '/agents/main/turns':
        data = { turns: [head] };
        break;
      case session + '/profile': {
        let raw = '';
        for await (const c of req) raw += c;
        const body = JSON.parse(raw);
        calls.push(body);
        if (state.drop) return res.destroy();
        if (state.conflict) code = 40902;
        else if (body.title) detail.title = body.title;
        else {
          const op = body.agent_config.goal_control;
          state.goal =
            op === 'cancel'
              ? undefined
              : { ...state.goal, status: op === 'pause' ? 'paused' : 'active' };
          sockets[0].send(JSON.stringify({ ...events, type: 'goal', goal: state.goal }));
        }
        data = { session: { ...detail, ...(state.wrongProfile && { id: randomUUID() }) } };
        break;
      }
      case session + '/steer': {
        let body = '';
        for await (const c of req) body += c;
        const prompt = JSON.parse(body);
        calls.push(prompt);
        if (state.drop) return res.destroy();
        if (state.conflict) code = 40902;
        data = { prompt_id: prompt.prompt_id, status: 'queued' };
        break;
      }
      default:
        assert.fail(route);
    }
    res.end(JSON.stringify({ code, data }));
  });
  const ws = new WebSocketServer({ server, path: '/api/v1/ws' });
  ws.on('connection', (socket, request) => {
    sockets.push(socket);
    assert.equal(request.headers.authorization, 'Bearer ' + token);
    socket.once('message', (data) => {
      const sub = JSON.parse(data.toString());
      assert.equal(sub.session_id, id);
      assert.deepEqual(sub.agent_ids, ['main']);
      const emit = (event) => socket.send(JSON.stringify({ ...events, ...event }));
      emit({ type: 'response', request_id: sub.request_id, code: 0 });
      emit({
        type: 'agent',
        status: 'running',
        compacting: false,
        permission_mode: 'manual',
        model: 'flash',
      });
      if (state.goal) emit({ type: 'goal', goal: state.goal });
      if (state.tasks) emit({ type: 'task.list', tasks: state.tasks });
      emit({ type: 'turns', turns: [head] });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  info.port = server.address().port;
  state.register = async (row) =>
    writeFile(join(dir, row.server_id + '.json'), JSON.stringify(row));
  await state.register(info);
  const grants = workspaceGrants([cwd], 'kimi-desktop');
  grants[0].kimiHome = home;
  const createAdapter = () =>
    new KimiAdapter(
      grants,
      {
        remember: (k, v) => saved.set(k, v),
        wasOpened: (k, v) => saved.get(k) === v,
        kimiOwner: (nativeId) => (nativeId === id ? state.owner : undefined),
      },
      (p) => proofs.push(p),
    );
  const adapter = createAdapter();
  state.createAdapter = createAdapter;
  t.after(async () => {
    await adapter.close();
    for (const socket of sockets) socket.terminate();
    ws.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await adapter.start(async (u) => {
    updates.push(updateSchema.parse(u));
    state.last = u.session;
  });
  state.adapter = adapter;
  state.command = (action, runtimeId = state.last.runtimeId) =>
    adapter.execute({
      commandId: randomUUID(),
      target: { ...grants[0].view, nativeId: id, runtimeId },
      action,
      expiresAt: new Date(Date.now() + 15000).toISOString(),
    });
  state.create = (access) =>
    adapter.execute({
      commandId: randomUUID(),
      action: {
        kind: 'create',
        access,
        workspaceId: grants[0].view.workspaceId,
        installationId: grants[0].view.installationId,
      },
      expiresAt: new Date(Date.now() + 15000).toISOString(),
    });
  state.open = async () => {
    await adapter.discover();
    assert.equal(updates.length, 1);
    assert.equal(state.last.phase, 'unloaded');
    assert.equal(sockets.length, 0);
    assert.equal((await state.command({ kind: 'open' })).state, 'applied');
    assert.equal(state.last.phase, 'active');
    assert.equal(state.last.turnId, head.turn_id);
  };
  return state;
}

const send = { kind: 'send', text: 'test', expectedTurnId: 't_live', mode: 'auto' };

test('RH-22 KAP main tasks count direct dispatches only, without child or tool content', async (t) => {
  const f = await fixture(t);
  const task = {
    task_id: 'PRIVATE-id',
    child_agent_id: 'PRIVATE-child',
    kind: 'subagent',
    status: 'running',
    phase: 'working',
    description: 'PRIVATE-description',
    result_summary: 'PRIVATE-result',
  };
  f.tasks = [task, task, { ...task, kind: 'shell', task_id: 'bash' }];
  await f.open();
  const stats = () => f.last.capabilities.native.subagents;
  assert.deepEqual(stats(), { dispatched: 1, running: 1 });
  const emit = (e) => f.sockets[0].send(JSON.stringify({ ...f.events, type: 'task', ...e }));
  emit({ ...task, agent_id: 'child', task_id: 'grandchild' });
  emit({ ...task, session_id: 'other', task_id: 'unrelated' });
  emit({ ...task, phase: 'suspended' });
  await until(() => stats().running === undefined);
  emit({ ...task, status: 'ended' });
  await until(() => stats().running === 0);
  emit({ ...task, task_id: 'next' });
  await until(() => stats().running === 1);
  emit({ type: 'task.list', tasks: [] });
  await until(() => stats().running === 0);
  assert.deepEqual(stats(), { dispatched: 2, running: 0 });
  assert(!JSON.stringify(f.updates).includes('PRIVATE'));
});

test('RH-22 KAP native title and goal writes validate the active main session, never send prompts', async (t) => {
  const f = await fixture(t);
  f.goal = {
    objective: '完成目标',
    status: 'active',
    turns_used: 3,
    tokens_used: 44,
    wall_clock_ms: 9750,
  };
  await f.open();
  const goal = () => f.last.capabilities.native.goal;
  const action = (operation) => ({ kind: 'goal', operation, expectedRevision: goal().revision });
  const pause = action('pause');
  assert.deepEqual(goal(), {
    objective: '完成目标',
    status: 'active',
    turnsUsed: 3,
    tokensUsed: 44,
    timeUsedSeconds: 9,
    operations: ['pause', 'cancel'],
    revision: pause.expectedRevision,
  });
  assert(!pause.expectedRevision.includes(f.goal.objective));
  const emit = (e) => f.sockets[0].send(JSON.stringify({ ...f.events, type: 'goal', ...e }));
  emit({ agent_id: 'child', goal: { ...f.goal, objective: 'PRIVATE-child' } });
  emit({ goal: { ...f.goal, tokens_used: 55 } });
  await until(() => goal().tokensUsed === 55);
  assert.equal(goal().revision, pause.expectedRevision);
  assert.equal(
    (await f.command({ kind: 'rename', expectedTitle: 'other', title: 'changed' })).state,
    'rejected',
  );
  assert.equal(
    (await f.command({ kind: 'rename', expectedTitle: 'original', title: '新标题' })).state,
    'applied',
  );
  assert.equal(f.last.title, '新标题');
  f.detail.title = 'Desktop';
  assert.equal(
    (await f.command({ kind: 'rename', expectedTitle: '新标题', title: 'stale' })).state,
    'rejected',
  );
  assert.equal(f.last.title, 'Desktop');
  assert.equal((await f.command(pause)).state, 'applied');
  assert.equal(goal().status, 'paused');
  assert.deepEqual(goal().operations, ['resume', 'cancel']);
  assert.equal((await f.command(pause)).state, 'rejected');
  assert.equal((await f.command(action('resume'))).state, 'applied');
  assert.equal(goal().status, 'active');
  assert.notEqual(goal().revision, pause.expectedRevision);
  assert.equal((await f.command(action('cancel'))).state, 'applied');
  assert.equal(goal(), undefined);
  assert.equal(f.last.turnId, 't_live');
  assert.deepEqual(f.calls, [
    { title: '新标题' },
    ...['pause', 'resume', 'cancel'].map((goal_control) => ({ agent_config: { goal_control } })),
  ]);
  assert(!JSON.stringify(f.updates).includes('PRIVATE-child'));
});

test('RH-22 KAP rejects superseded goals, missing execution evidence and unconfirmed profile receipts', async (t) => {
  const f = await fixture(t);
  f.goal = { objective: 'a'.repeat(4096) + 'x', status: 'active' };
  await f.open();
  const goal = () => f.last.capabilities.native.goal;
  assert.equal(goal().objective.length, 4096);
  assert.equal(goal().truncated, true);
  const pause = { kind: 'goal', operation: 'pause', expectedRevision: goal().revision };
  // A new subscription observes the new objective before the previous subscription catches up.
  f.goal.objective = 'a'.repeat(4096) + 'y';
  assert.equal((await f.command(pause)).state, 'rejected');
  f.detail.pending_interaction = 'approval';
  assert.equal(
    (await f.command({ kind: 'rename', title: 'denied', expectedTitle: 'original' })).state,
    'rejected',
  );
  f.detail.pending_interaction = 'none';
  assert.equal(f.calls.length, 0);
  f.wrongProfile = true;
  assert.equal(
    (await f.command({ kind: 'rename', title: 'changed', expectedTitle: 'original' })).state,
    'unknown',
  );
  assert.equal(f.calls.length, 1);
});
test('RH-21 KAP JSON heartbeats keep the same subscription without echoing fields, prompts or activity', async (t) => {
  const f = await fixture(t);
  f.detail.created_at = '2025-01-01T10:00:00+08:00';
  await f.open();
  const directory = f.last.directory;
  assert.equal(f.updates[0].session.directory.origin, false);
  assert.deepEqual(directory, {
    os: process.platform,
    cwd: f.detail.cwd,
    projectRoot: f.detail.workspace_root,
    createdAt: '2025-01-01T02:00:00.000Z',
    lastActivityAt: f.detail.updated_at,
    origin: true,
  });
  const { runtimeId, turnId, phase } = f.last;
  const socket = f.sockets[0];
  const replies = [];
  socket.on('message', (data) => replies.push(JSON.parse(data.toString())));
  socket.send(JSON.stringify({ type: 'pong' }));
  for (let i = 0; i < 4; i++)
    socket.send(JSON.stringify({ type: 'ping', extra: 'not for echo', request_id: 'unrelated' }));
  await until(() => replies.length >= 4);
  assert.deepEqual(
    replies,
    Array.from({ length: 4 }, () => ({ type: 'pong' })),
  );
  assert.equal(f.sockets.length, 1);
  assert.equal(f.last.runtimeId, runtimeId);
  assert.equal(f.last.turnId, turnId);
  assert.equal(f.last.phase, phase);
  f.adapter.announce();
  assert.deepEqual(f.last.directory, directory);
  assert.equal((await f.command(send)).state, 'queued');
});

test('worker replacement rejoins the same running KAP turn without cancellation or another prompt', async (t) => {
  const f = await fixture(t);
  await f.open();
  const old = f.last;
  assert.equal((await f.command(send)).state, 'queued');
  await f.adapter.close();
  const current = f.createAdapter();
  try {
    const frames = [];
    await current.start(async (u) => frames.push(updateSchema.parse(u)));
    await current.discover();
    // The initial WS turn precedes the independent HTTP interaction check.
    await until(
      () =>
        frames.at(-1)?.session.turnId === old.turnId && frames.at(-1).session.phase === 'active',
    );
    const session = frames.at(-1).session;
    assert.notEqual(session.runtimeId, old.runtimeId);
    assert.equal(session.nativeId, old.nativeId);
    assert.equal(session.phase, 'active');
    assert.equal(f.calls.length, 1);
  } finally {
    await current.close();
  }
});

test('fixed grants do not take over an unlabelled session pinned to another installation', async (t) => {
  const f = await fixture(t);
  delete f.detail.client_kind;
  f.owner = randomUUID();
  await f.adapter.discover();
  assert.equal(f.updates.length, 0);
  assert.equal(f.sockets.length, 0);
});

test('existing Desktop sessions without client_kind support open, live state, writes and reconnect', async (t) => {
  const f = await fixture(t);
  delete f.detail.client_kind;
  await f.open();
  const old = f.last.runtimeId;
  const notify = (pending) => {
    f.detail.pending_interaction = pending;
    f.sockets[0].send(JSON.stringify({ type: 'session', session: f.detail }));
  };
  notify('question');
  await until(() => f.last.phase === 'input');
  assert.equal(f.adapter.handoverBlocked(), true);
  notify('none');
  await until(() => f.last.phase === 'active');
  assert.equal(f.adapter.handoverBlocked(), false);
  assert.equal(f.last.runtimeId, old);
  assert.equal((await f.command(send)).state, 'queued');
  f.sockets[0].terminate();
  await until(() => f.last.runtimeId !== old);
  await f.adapter.discover();
  await until(() => f.sockets.length === 2 && f.adapter.presence().length === 1);
  assert.equal((await f.command(send, old)).reason, 'stale_target');
  assert.equal(f.last.nativeId, f.detail.id);
  assert.equal(f.calls.length, 1);
});

test('only an omitted source is compatible, invalid details cannot open or keep a live channel', async (t) => {
  const f = await fixture(t);
  for (const kind of [null, '', 'unknown', 'cli', false, 1, {}]) {
    f.detail.client_kind = kind;
    await f.adapter.discover();
    assert.equal(f.updates.length, 0);
  }
  delete f.detail.client_kind;
  await f.adapter.discover();
  assert.equal(f.last.phase, 'unloaded');
  f.detail.client_kind = 'untrusted';
  assert.equal((await f.command({ kind: 'open' })).reason, 'workspace');
  assert.equal(f.sockets.length, 0);
  delete f.detail.client_kind;
  assert.equal((await f.command({ kind: 'open' })).state, 'applied');
  f.sockets[0].send(
    JSON.stringify({ type: 'session', session: { ...f.detail, client_kind: null } }),
  );
  await until(() => !f.adapter.presence().length);
  assert.equal(f.last.capabilities.send, false);
  assert.equal(f.calls.length, 0);
});

test('a verified create response can omit the source and is not submitted twice', async (t) => {
  const f = await fixture(t);
  f.empty = true;
  await f.adapter.discover();
  delete f.detail.client_kind;
  f.createResult = f.detail;
  const receipt = await f.create('native');
  assert.equal(receipt.state, 'applied');
  assert.equal(receipt.created.nativeId, f.detail.id);
  f.empty = false;
  await f.adapter.discover();
  assert.equal(f.last.runtimeId, receipt.created.runtimeId);
  assert.equal(f.sockets.length, 1);
  assert.deepEqual(f.calls, [{ workspace_id: 'wd_test' }]);
});

test('KAP discovery requires one matching existing host, authenticated metadata and approved home', async (t) => {
  const f = await fixture(t);
  const reject = () => assert.rejects(KapHost.connect(f.home, 'kimi-desktop'));
  await assert.rejects(KapHost.connect(f.home, 'kimi-web'));
  await f.register({ ...f.info, host: '192.0.2.1' });
  await reject();
  await f.register({ ...f.info, host_version: '2.1.1' });
  await reject();
  await f.register(f.info);
  f.meta.dangerous_bypass_auth = true;
  await reject();
  f.meta.dangerous_bypass_auth = false;
  f.meta.home_dir = tmpdir();
  await reject();
  f.meta.home_dir = f.home;
  await f.register({ ...f.info, server_id: 'other' });
  await reject();
  await f.adapter.discover();
  assert.equal(f.updates.length, 0);
});

test('Kimi default sends no permission override and prefers a unique managed workspace', async (t) => {
  const f = await fixture(t);
  await f.adapter.discover();
  const managed = { kind: 'managed', root: f.detail.cwd, id: 'wm_managed', additional_dirs: [] };
  f.otherProjects = [managed];
  assert.equal((await f.create('native')).reason, 'native_rejected');
  assert.equal((await f.create('manual')).reason, 'native_rejected');
  for (const choice of [undefined, 'dangerFullAccess'])
    assert.equal((await f.create(choice)).reason, 'workspace');
  f.otherProjects.push({ ...managed, id: 'wm_another' });
  assert.equal((await f.create('native')).reason, 'workspace');
  f.otherProjects = [{ ...managed, additional_dirs: [f.home] }];
  assert.equal((await f.create('native')).reason, 'workspace');
  assert.deepEqual(f.calls, [
    { workspace_id: managed.id },
    { workspace_id: managed.id, agent_config: { permission_mode: 'manual' } },
  ]);
});

test('late join uses native steer, preserves queued receipts and never retries an uncertain KAP write', async (t) => {
  const f = await fixture(t);
  await f.open();
  assert.equal((await f.command({ ...send, mode: 'steer' })).reason, 'unsupported');
  assert.equal((await f.command({ ...send, expectedTurnId: 't_old' })).reason, 'stale_turn');
  assert.equal(
    (await f.command({ ...send, attachments: [{ kind: 'image' }] })).reason,
    'unsupported',
  );
  assert.equal(f.calls.length, 0);
  const ack = await f.command(send);
  assert.equal(ack.state, 'queued');
  assert.equal(ack.delivery, 'queue');
  assert.deepEqual(f.calls, [
    { prompt_id: ack.commandId, content: [{ type: 'text', text: 'test' }] },
  ]);
  f.conflict = true;
  assert.equal((await f.command(send)).reason, 'stale_request');
  f.drop = true;
  assert.equal((await f.command(send)).state, 'unknown');
  assert.equal(f.calls.length, 3);
  assert.ok(!JSON.stringify(f.updates).includes(f.token));
});

test('reconnect requires a new runtime, a changed native turn or directory invalidates writes', async (t) => {
  const f = await fixture(t);
  await f.open();
  const old = f.last.runtimeId;
  f.sockets[0].terminate();
  await until(() => f.last.runtimeId !== old);
  assert.equal(f.adapter.presence().length, 0);
  await f.adapter.discover();
  await until(() => f.sockets.length === 2 && f.adapter.presence().length === 1);
  assert.equal((await f.command(send, old)).reason, 'stale_target');
  f.head.turn_id = 't_changed';
  assert.equal(
    (await f.command({ kind: 'stop', expectedTurnId: send.expectedTurnId })).reason,
    'stale_turn',
  );
  f.head.turn_id = send.expectedTurnId;
  f.detail.cwd = f.home;
  assert.equal((await f.command(send)).state, 'rejected');
  await f.adapter.discover();
  assert.equal(f.last.phase, 'unknown');
  assert.equal(f.last.capabilities.send, false);
  assert.equal(f.calls.length, 0);
});

test('RH-21 only a current successful main-agent tool completion can attest a Kimi Topic reply', async (t) => {
  const f = await fixture(t);
  const messageId = randomUUID();
  const item = {
    item_id: 'fixture',
    type: 'tool_call',
    status: 'ended',
    outcome: 'completed',
    name: 'mcp__chamber__topic_controller_send_message',
    output: JSON.stringify({
      code: 200,
      data: { id: messageId, notification: { proof: randomUUID() } },
    }),
  };
  f.head.items = [{ ...item, item_id: 'old' }];
  await f.open();
  const event = { ...f.events, type: 'item.ended', turn_id: 't_live', item };
  const emit = (e) => f.sockets[0].send(JSON.stringify(e));
  emit({ ...event, agent_id: 'subagent' });
  emit({ ...event, turn_id: 'wrong' });
  emit({ ...event, item: { ...item, name: 'mcp__another__topic_controller_send_message' } });
  emit({ ...event, item: { ...item, error: 'failed' } });
  emit({
    ...event,
    item: {
      ...item,
      output: JSON.stringify({ idempotentReplay: true, data: JSON.parse(item.output) }),
    },
  });
  emit(event);
  await until(() => f.proofs.length > 0);
  assert.deepEqual(
    f.proofs.map((p) => p.messageId),
    [messageId],
  );
  assert.equal(f.proofs[0].target.runtimeId, f.last.runtimeId);
  assert.equal(f.proofs[0].turnId, 't_live');
  assert.ok(!JSON.stringify(f.updates).includes(messageId));
});
