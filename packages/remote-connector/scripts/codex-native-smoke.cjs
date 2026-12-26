/** RH-22 · 仅在独立进程中运行，RH_CODEX_BIN 指向已安装的 CLI。只使用新建的临时 HOME 和回环模型。 */
const assert = require('node:assert/strict');
const children = require('node:child_process');
const { spawn } = children;
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { isAbsolute, join } = require('node:path');
const { updateSchema } = require('@agent-chamber/remote-protocol');
const { hasControlSocket } = require('../dist/codex-access');
const { CodexAdapter } = require('../dist/codex');
const { workspaceGrants } = require('../dist/pairing');

async function smoke() {
  assert.ok(process.env.RH_CODEX_BIN && isAbsolute(process.env.RH_CODEX_BIN));
  const proxy = realpathSync.native(process.env.RH_CODEX_BIN);
  const { connect, fixtureModel, isolatedEnv, until } =
    await import('../../../scripts/codex-live-probe.mjs');
  const base = realpathSync.native(tmpdir());
  assert.ok(
    Buffer.byteLength(join(base, 'cXXXXXX', 'app-server-control', 'app-server-control.sock')) <
      (process.platform === 'darwin' ? 104 : 108),
    'Use a shorter temporary directory for the isolated native socket',
  );
  const home = mkdtempSync(join(base, 'c'));
  const cwd = join(home, 'project');
  mkdirSync(cwd);
  mkdirSync(join(cwd, '.git'));
  const env = isolatedEnv(home);
  process.env = env;
  const options = { env, cwd, windowsHide: true, stdio: 'ignore' };
  const { calls, server } = fixtureModel();
  let service, client, adapter;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model = "gpt-5.4"',
        'model_provider = "fixture"',
        'check_for_update_on_startup = false',
        'sandbox_mode = "read-only"',
        'approval_policy = "on-request"',
        '[analytics]',
        'enabled = false',
        '[model_providers.fixture]',
        'name = "fixture"',
        'wire_api = "responses"',
        'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
        'request_max_retries = 0',
        'stream_max_retries = 0',
        '[projects.' + JSON.stringify(cwd) + ']',
        'trust_level = "trusted"',
      ].join('\n'),
    );
    service = spawn(proxy, ['app-server', '--listen', 'unix://'], options);
    await until(() => hasControlSocket(home), 'initial server');
    client = await connect(options, { experimentalApi: true });
    const {
      thread: { id: threadId },
    } = await client.rpc('thread/start', { cwd, sandbox: 'read-only', modelProvider: 'fixture' });
    const nonce = randomUUID();
    const { turn } = await client.rpc('turn/start', {
      threadId,
      input: [{ type: 'text', text: nonce }],
    });
    await until(() => calls[0], 'first turn');
    calls[0].delta('offline reply');
    calls[0].finish();
    await until(
      () => client.find((e) => e.method === 'turn/completed' && e.params?.turn?.id === turn.id),
      'completed',
    );
    const journal = {
      bindProfile: (profile) => assert.equal(profile, 'proxy:' + home),
      wasOpened: () => false,
      remember: (id) => assert.equal(id, threadId),
    };
    const snapshots = [];
    adapter = new CodexAdapter(
      { proxy, expectedHome: home },
      workspaceGrants([cwd]),
      journal,
      () => {},
    );
    const messages = [];
    await adapter.start(async (u) => {
      messages.push(...u.messages);
      snapshots.push(updateSchema.parse(u).session);
    });
    await adapter.discover();
    const latest = () => snapshots.findLast((s) => s.nativeId === threadId);
    const { installationId, workspaceId, runtimeId } = latest();
    const run = async (action) => {
      const result = await adapter.execute({
        commandId: randomUUID(),
        target: { installationId, workspaceId, runtimeId, nativeId: threadId },
        expiresAt: new Date(Date.now() + 30000).toISOString(),
        action,
      });
      assert.equal(
        result.state,
        'applied',
        JSON.stringify({ kind: action.kind, operation: action.operation, result }),
      );
    };
    await run({ kind: 'open' });
    assert.equal(latest().capabilities.native.rename, true);
    await run({ kind: 'rename', expectedTitle: latest().title, title: 'RH-22 原生改名' });
    assert.equal(
      (await client.rpc('thread/read', { threadId, includeTurns: false })).thread.name,
      'RH-22 原生改名',
    );
    // An independent client must also be able to change the same title without a refresh.
    await client.rpc('thread/name/set', { threadId, name: '工作台改名' });
    await until(() => latest().title === '工作台改名', 'external-title');
    const objective = 'Check the local fixture and wait';
    await client.rpc('thread/goal/set', { threadId, objective, origin: 'user', status: 'paused' });
    const goal = () => latest().capabilities.native?.goal;
    await until(() => goal()?.status === 'paused', 'paused notification');
    assert.equal(goal().objective, objective);
    const change = (operation) =>
      run({ kind: 'goal', operation, expectedRevision: goal().revision });
    await change('resume');
    assert.equal((await client.rpc('thread/goal/get', { threadId })).goal.status, 'active');
    await until(() => calls[1], 'native automatic continuation after resume');
    await change('pause');
    assert.equal((await client.rpc('thread/goal/get', { threadId })).goal.status, 'paused');
    await change('cancel');
    assert.equal((await client.rpc('thread/goal/get', { threadId })).goal, null);
    // The local HTTP fixture drives both the parent and one child. A real
    // App Server (no credentials or external provider) owns all lifecycle events.
    const namespace = calls[1].tools.find((t) => t.name === 'multi_agent_v1');
    assert.ok(namespace?.tools.some((t) => t.name === 'spawn_agent'));
    const marker = 'RH22-private-' + randomUUID();
    const children = () => latest().capabilities.native?.subagents;
    const childCall = async (offset, text) => {
      await until(
        () => calls.length >= offset + 2 && children()?.running === 1,
        'direct child running',
      );
      const pair = calls.slice(offset, offset + 2);
      const child = pair.find((c) => JSON.parse(c.input).at(-1)?.content?.[0]?.text === text);
      assert.ok(child);
      assert.deepEqual(children(), { dispatched: 1, running: 1 });
      child.delta(marker + ' output');
      child.finish();
      await until(() => children()?.running === 0, 'child turn ended');
      return pair.find((c) => c !== child);
    };
    calls[1].tool('spawn_agent', { message: marker }, namespace.name);
    const parent = await childCall(2, marker);
    const dispatched = client.find(
      (e) => e.params?.item?.tool === 'spawnAgent' && e.params.item.status === 'completed',
    ).params.item;
    const target = dispatched.receiverThreadIds[0];
    parent.tool('send_input', { target, message: marker + ' again' }, namespace.name);
    const final = await childCall(4, marker + ' again');
    final.delta('fixture done');
    final.finish();
    await until(() => !children(), 'parent completion');
    const outbound = JSON.stringify({ messages, snapshots });
    assert.ok(
      !outbound.includes(marker) && !outbound.includes(target),
      'private child content or ID escaped',
    );
    console.log(
      'RH-22 title, native goal continuation, pause, clear, direct dispatch, finish and reuse passed',
    );
  } finally {
    await adapter?.close();
    client?.close();
    if (service && service.exitCode === null && service.signalCode === null) {
      const exited = once(service, 'exit');
      service.kill();
      await exited;
    }
    server.closeAllConnections();
    server.close();
    assert.equal(realpathSync.native(home), home);
    assert.ok(home.startsWith(join(base, 'c')) && home.length === join(base, 'c').length + 6);
    assert.equal(options.env.CODEX_HOME, home);
    rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
}

smoke().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
