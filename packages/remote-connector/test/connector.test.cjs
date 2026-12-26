const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { once } = require('node:events');
const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  readdirSync,
  realpathSync,
} = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocketServer } = require('ws');
const { pairConnector, runConnector } = require('../dist');
const { deviceFrameSchema, topicReminder } = require('@agent-chamber/remote-protocol');

async function waitFor(predicate, detail) {
  for (let i = 0; i < 200; i++) {
    const value = predicate();
    if (value) return value;
    await delay(25);
  }
  throw new Error('Missing ' + detail);
}
function send(ws, frame) {
  ws.send(JSON.stringify(frame));
}
function command(id, target, action, ms = 15000) {
  return {
    type: 'command',
    command: { commandId: id, target, action, expiresAt: new Date(Date.now() + ms).toISOString() },
  };
}

test(
  'Windows DPAPI pairing, ordered replay, late join, approvals, command identity and revoke',
  { skip: process.platform !== 'win32', timeout: 40000 },
  async (t) => {
    const home = mkdtempSync(join(__dirname, 'fixture-'));
    const cwd = join(home, 'project'),
      other = join(home, 'other'),
      stateDir = join(home, 'state');
    mkdirSync(cwd);
    mkdirSync(other);
    const endpointId = randomUUID(),
      cloudToken = randomUUID(),
      nativeToken = randomUUID(),
      code = randomUUID();
    const server = createServer(async (req, res) => {
      assert.equal(req.url, '/api/v1/remote/pairings/redeem');
      let body = '';
      for await (const chunk of req) body += chunk;
      assert.deepEqual(JSON.parse(body), { name: 'test', code });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          code: 200,
          data: { endpointId, token: cloudToken },
        }),
      );
    });
    const cloud = new WebSocketServer({ server, path: '/ws/remote' });
    const local = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    let done;
    t.after(async () => {
      controller.abort();
      for (const wss of [local, cloud]) {
        for (const client of wss.clients) client.terminate();
        wss.close();
      }
      server.closeAllConnections();
      server.close();
      await done;
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    });
    await once(local, 'listening');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const paired = await pairConnector({
      server: origin,
      code,
      name: 'test',
      stateDir,
      workspaces: [cwd],
    });
    assert.deepEqual(paired, { endpointId });
    assert.equal(readFileSync(join(stateDir, 'device.dpapi')).includes(cloudToken), false);

    const events = [],
      calls = [],
      frames = [],
      answers = [],
      connections = [];
    let firstUpdate, native, holdMetadata;
    cloud.on('connection', (ws, req) => {
      assert.equal(req.headers.authorization, 'Bearer ' + cloudToken);
      assert.equal(req.headers.origin, undefined);
      assert.equal(req.headers['x-api-key'], undefined);
      assert.equal(req.headers['x-chamber-collaboration'], '1');
      assert.equal(req.headers['x-chamber-creation'], '1');
      connections.push(ws);
      const collaboration = connections.length === 2;
      ws.on('message', (raw) => {
        const frame = deviceFrameSchema.parse(JSON.parse(raw.toString()));
        frames.push(frame);
        if (frame.type === 'ping') send(ws, { type: 'pong' });
        assert.ok(!JSON.stringify(frame).includes('off-limits'));
        if (frame.type === 'hello') {
          assert.equal(frame.workspaces.length, 1);
          send(ws, { type: 'ready', version: 1, ...(collaboration && { collaboration: true }) });
        }
        if (!collaboration) {
          assert.notEqual(frame.type, 'origin');
          assert.ok(!frame.update?.session.activity);
          assert.ok(!frame.update?.messages.some((m) => m.activityKind));
        }
        if (frame.type === 'update') {
          if (!firstUpdate) {
            firstUpdate = frame;
            ws.terminate(); // 已发送，未确认
            return;
          }
          if (!frames.some((f) => f.type === 'update' && f !== firstUpdate && f !== frame)) {
            assert.deepEqual(frame, firstUpdate);
          }
          send(ws, { type: 'ack', streamId: frame.streamId, seq: frame.seq });
        }
      });
    });

    const current = {
      id: 'thread',
      cwd,
      turns: [],
      updatedAt: 1700000000,
      status: { type: 'active', activeFlags: [] },
      name: 'Current',
    };
    const created = { ...current, id: 'new-thread', name: 'New', status: { type: 'idle' } };
    const excluded = { ...current, id: 'off-limits', name: 'off-limits', cwd: other };
    const turn = {
      id: 'turn',
      status: 'inProgress',
      startedAt: 1700000000,
      items: [
        { id: 'first', type: 'userMessage', content: [{ type: 'text', text: 'original' }] },
        { id: 'assistant', type: 'agentMessage', text: 'earlier text ', completedAtMs: null },
      ],
    };
    const approval = {
      method: 'item/commandExecution/requestApproval',
      id: 0,
      params: { threadId: 'thread', turnId: 'turn', cwd, itemId: 'exec', command: 'demo' },
    };
    local.on('connection', (ws, req) => {
      assert.equal(req.headers.authorization, 'Bearer ' + nativeToken);
      native = ws;
      ws.on('message', (raw) => {
        const f = JSON.parse(raw.toString());
        if (!f.method) {
          answers.push(f);
          return;
        }
        calls.push(f);
        const result = (value) => send(ws, { id: f.id, result: value });
        switch (f.method) {
          case 'initialize':
            assert.equal(f.params.capabilities.experimentalApi, true);
            return result({ codexHome: realpathSync.native(home) });
          case 'initialized':
            return;
          case 'thread/loaded/list':
            return result({ data: ['thread', 'off-limits'] });
          case 'thread/list':
            assert.equal(f.params.cwd, realpathSync.native(cwd));
            return result(
              f.params.cursor ? { data: [current] } : { data: [excluded], nextCursor: 'more' },
            );
          case 'thread/read': {
            assert.notEqual(f.params.threadId, 'off-limits');
            assert.equal(f.params.includeTurns, false);
            const reply = () =>
              result({ thread: f.params.threadId === 'thread' ? current : created });
            if (holdMetadata) {
              holdMetadata(reply);
              return;
            }
            return reply();
          }
          case 'thread/resume':
            assert.deepEqual(f.params, { threadId: 'thread' });
            send(ws, approval);
            return result({
              thread: { ...current, turns: [turn] },
              sandbox: { type: 'workspaceWrite', writableRoots: [other] },
              approvalPolicy: 'on-request',
            });
          case 'thread/start':
            assert.equal(f.params.sandbox, 'read-only');
            assert.equal('approvalPolicy' in f.params, false);
            assert.equal(f.params.cwd, realpathSync.native(cwd));
            return result({
              thread: created,
              sandbox: { type: 'readOnly' },
              approvalPolicy: 'on-request',
            });
          case 'turn/steer':
            assert.deepEqual(Object.keys(f.params).sort(), ['expectedTurnId', 'input', 'threadId']);
            assert.equal(f.params.expectedTurnId, 'turn');
            return result({ turnId: 'turn' });
          case 'turn/start':
            assert.deepEqual(Object.keys(f.params).sort(), ['input', 'threadId']);
            assert.equal(f.params.threadId, 'new-thread');
            return result({ turn: { id: 'next' } });
          case 'turn/interrupt':
            return result({});
          default:
            assert.fail('Unexpected ' + f.method);
        }
      });
    });

    done = runConnector({
      codex: { url: 'ws://127.0.0.1:' + local.address().port, token: nativeToken },
      stateDir,
      signal: controller.signal,
      log: (info) => events.push(info.event),
    });
    const updates = () => frames.filter((x) => x.type === 'update').map((x) => x.update);
    const initial = await waitFor(() => updates()[1], 'unconfirmed fact replay');
    assert.equal(connections.length, 2);
    await waitFor(
      () => frames.some((f) => f.type === 'update' && f.seq > firstUpdate.seq),
      'fresh lease announcement',
    );
    const { installationId, workspaceId, nativeId, runtimeId } = initial.session;
    assert.deepEqual(initial.session.capabilities.access, {
      sandbox: 'unknown',
      approval: 'unknown',
    });
    const target = { installationId, workspaceId, nativeId, runtimeId };
    const execute = async (action, scope = target, id = randomUUID(), ms = 15000, notification) => {
      const before = frames.length;
      const request = command(id, scope, action, ms);
      if (notification) request.command.notification = notification;
      send(connections.at(-1), request);
      return waitFor(
        () => frames.slice(before).find((f) => f.receipt?.commandId === id)?.receipt,
        action.kind,
      );
    };
    assert.equal(
      (await execute({ kind: 'open' }, { ...target, runtimeId: 'prior' })).state,
      'rejected',
    );
    assert.equal((await execute({ kind: 'open' }, target, randomUUID(), -1000)).reason, 'expired');
    assert.equal((await execute({ kind: 'open' })).state, 'applied');
    assert.equal(calls.filter((f) => f.method === 'thread/resume').length, 1);
    assert.ok(updates().some((u) => u.messages.some((m) => m.text === 'original')));
    const pending = updates().at(-1).session;
    assert.deepEqual(pending.capabilities.access, {
      sandbox: 'workspaceWrite',
      approval: 'on-request',
    });
    assert.equal(pending.phase, 'approval');
    assert.equal(pending.approvals.length, 1);

    const approve = {
      kind: 'approve',
      decision: 'decline',
      requestId: pending.approvals[0].requestId,
      expectedTurnId: 'turn',
    };
    assert.equal((await execute(approve)).state, 'accepted');
    await waitFor(() => answers.length, 'native answer');
    assert.deepEqual(answers, [{ id: 0, result: { decision: 'decline' } }]);
    assert.equal((await execute(approve)).state, 'rejected');

    send(native, { ...approval, id: 9 });
    send(native, {
      method: 'serverRequest/resolved',
      params: { threadId: 'thread', requestId: 9 },
    });
    send(native, {
      method: 'thread/status/changed',
      params: { threadId: 'thread', status: current.status },
    });
    await waitFor(
      () => updates().at(-1).session.phase === 'active',
      'approval closed by other client',
    );
    assert.equal((await execute({ ...approve, requestId: 'n:9' })).state, 'rejected');
    // AutoMCP's HTTP proxy emits one text JSON block with the backend response envelope.
    const proof = randomUUID(),
      messageId = randomUUID();
    const post = (id) =>
      send(native, {
        method: 'item/completed',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          item: {
            id,
            type: 'mcpToolCall',
            server: 'chamber',
            tool: 'topic_controller_send_message',
            status: 'completed',
            error: null,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    code: 200,
                    message: 'success',
                    data: { id: messageId, notification: { proof } },
                  }),
                },
              ],
            },
          },
        },
      });
    post('live');
    const originProof = await waitFor(
      () => frames.find((f) => f.type === 'origin'),
      'live MCP completion',
    );
    assert.deepEqual(originProof, { type: 'origin', target, turnId: 'turn', messageId, proof });
    assert.ok(!JSON.stringify(updates()).includes(proof));
    assert.equal(updates().at(-1).session.activity.startedAt, '2023-11-14T22:13:20.000Z');
    for (const delta of ['a', 'b'])
      send(native, {
        method: 'item/agentMessage/delta',
        params: { threadId: 'thread', turnId: 'turn', itemId: 'assistant', delta },
      });
    await waitFor(
      () =>
        updates().some((u) =>
          u.messages.some((m) => m.text === 'earlier text ab' && m.status === 'streaming'),
        ),
      'snapshot plus coalesced text',
    );
    const steer = { kind: 'send', mode: 'auto', text: 'interjection', expectedTurnId: 'turn' };
    const settings = (threadId, policy) =>
      send(native, {
        method: 'thread/settings/updated',
        params: { threadId, threadSettings: { cwd, ...policy } },
      });
    settings('thread', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' });
    await waitFor(
      () => updates().at(-1).session.capabilities.access.sandbox === 'dangerFullAccess',
      'Desktop access',
    );
    const commandId = randomUUID();
    const started = execute(steer, target, commandId);
    send(connections.at(-1), command(commandId, target, steer));
    assert.equal((await started).delivery, 'steer');
    assert.equal((await execute(steer, target, commandId)).delivery, 'steer');
    assert.equal((await execute({ ...steer, expectedTurnId: 'stale' })).reason, 'stale_turn');
    assert.equal(calls.filter((f) => f.method === 'turn/steer').length, 1);

    assert.equal(
      (await execute({ kind: 'create', workspaceId: 'other', installationId }, null)).state,
      'rejected',
    );
    const createdReceipt = await execute({ kind: 'create', workspaceId, installationId }, null);
    assert.equal(createdReceipt.created.nativeId, 'new-thread');
    const createdIndex = frames.findIndex((f) => f.update?.session.nativeId === 'new-thread');
    assert.deepEqual(frames[createdIndex].update.session.capabilities.access, {
      sandbox: 'readOnly',
      approval: 'on-request',
    });
    assert.ok(
      createdIndex >= 0 && createdIndex < frames.findIndex((f) => f.receipt === createdReceipt),
    );

    // 元数据回查进行中收到新的原生权限，按最新通知判断；用户确认不会透传原生 RPC。
    const start = { kind: 'send', mode: 'auto', text: 'next', expectedTurnId: null };
    holdMetadata = (reply) => {
      settings('new-thread', {});
      reply();
    };
    assert.equal(
      (await execute(start, createdReceipt.created)).reason,
      'access_confirmation_required',
    );
    holdMetadata = undefined;
    assert.equal(calls.filter((f) => f.method === 'turn/start').length, 0);
    assert.equal(
      (await execute({ ...start, confirmUnknownAccess: true }, createdReceipt.created)).delivery,
      'newTurn',
    );
    assert.equal((await execute(start, createdReceipt.created)).state, 'rejected');
    assert.equal(calls.filter((f) => f.method === 'turn/start').length, 1);
    const notification = { topicId: randomUUID(), messageId };
    const notice = { ...steer, text: topicReminder(notification) };
    const deliveryId = randomUUID();
    const notify = () => execute(notice, target, deliveryId, 15000, notification);
    const beforeNotice = calls.length;
    assert.equal((await notify()).delivery, 'steer');
    assert.equal((await notify()).delivery, 'steer');
    assert.deepEqual(
      calls
        .slice(beforeNotice)
        .filter((f) => f.method === 'turn/steer')
        .map((f) => f.params),
      [
        {
          threadId: 'thread',
          expectedTurnId: 'turn',
          input: [{ type: 'text', text: topicReminder(notification) }],
        },
      ],
    );
    settings('thread', { approvalPolicy: 'never' });
    await waitFor(
      () =>
        updates().at(-1).session.nativeId === 'thread' &&
        updates().at(-1).session.capabilities.access.sandbox === 'unknown',
      'access unknown',
    );
    assert.equal((await execute(steer)).reason, 'access_confirmation_required');
    assert.equal(calls.filter((f) => f.method === 'turn/steer').length, 2);
    assert.equal(
      (await execute({ ...steer, mode: 'steer', confirmUnknownAccess: true })).delivery,
      'steer',
    );

    let release;
    holdMetadata = (reply) => {
      release = reply;
    };
    const oldSocket = connections.at(-1);
    const oldCommand = randomUUID();
    send(oldSocket, command(oldCommand, target, { kind: 'stop', expectedTurnId: 'turn' }));
    await waitFor(() => release, 'read before expiry');
    oldSocket.terminate();
    await waitFor(() => connections.length === 3, 'new lease');
    holdMetadata = undefined;
    release();
    await waitFor(
      () => frames.find((f) => f.receipt?.commandId === oldCommand),
      'old connection result',
    );
    assert.equal(calls.filter((f) => f.method === 'turn/interrupt').length, 0);
    post('legacy');
    assert.equal(
      (await execute(notice, target, randomUUID(), 15000, notification)).reason,
      'unsupported',
    );
    assert.equal(frames.filter((f) => f.type === 'origin').length, 1);
    assert.equal((await execute({ kind: 'stop', expectedTurnId: 'turn' })).state, 'accepted');
    assert.ok(updates().every((u) => !u.turnOutcomes));
    assert.equal(calls.filter((f) => f.method === 'thread/resume').length, 1);
    current.cwd = other;
    current.name = 'off-limits';
    assert.equal((await execute(steer)).reason, 'workspace');
    assert.equal(calls.filter((f) => f.method === 'turn/steer').length, 3);
    send(connections.at(-1), { type: 'revoked' });
    await done;
    assert.ok(events.includes('revoked'));
    assert.deepEqual(readdirSync(stateDir), []);
  },
);
