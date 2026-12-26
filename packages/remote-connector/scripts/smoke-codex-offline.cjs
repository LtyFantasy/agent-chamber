/** RH-20 · 仅在独立进程中运行，RH_CODEX_BIN 指向已安装的 CLI。只使用新建的临时 HOME 和回环模型。 */
const assert = require('node:assert/strict');
const children = require('node:child_process');
const { spawn } = children;
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { isAbsolute, join } = require('node:path');
const { updateSchema } = require('@agent-chamber/remote-protocol');
const { withTransports, hasControlSocket } = require('../dist/codex-access');
const { codexInstallation } = require('../dist/codex-offline');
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
  const stop = new AbortController();
  let service, client, resumed;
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
    const read = async () =>
      (await client.rpc('thread/read', { threadId, includeTurns: true })).thread.turns;
    const first = await read();
    client.close();
    client = undefined;
    const exited = once(service, 'exit');
    service.kill();
    await exited;
    service = undefined;
    const grants = workspaceGrants([cwd]);
    const journal = {
      codexBinding: () => 'proxy',
      bindProfile: (profile) => assert.equal(profile, 'proxy:' + home),
      wasOpened: () => false,
      remember: (id) => assert.equal(id, threadId),
    };
    // 仅记录本脚本实际启动的隔离监听器，收尾不按进程名或外部 PID 杀进程。
    children.spawn = (file, args, opts) => {
      if (args?.[0] !== 'app-server' || args[1] !== '--listen') return spawn(file, args, opts);
      assert.equal(opts?.env.CODEX_HOME, home);
      assert.deepEqual(args, ['app-server', '--listen', 'unix://']);
      assert.ok(!resumed);
      resumed = spawn(file, args, opts);
      return resumed;
    };
    await withTransports(
      grants,
      { signal: stop.signal, codex: { proxy } },
      async (signal, source) => {
        const slot = codexInstallation(
          source,
          grants,
          journal,
          undefined,
          undefined,
          () => {},
          true,
        );
        const updates = [];
        const { adapter } = slot.create(() => stop.abort(), assert.fail, signal);
        const run = (s, action) =>
          adapter.execute(
            {
              commandId: randomUUID(),
              expiresAt: new Date(Date.now() + 30000).toISOString(),
              action,
              target: {
                nativeId: threadId,
                runtimeId: s.runtimeId,
                workspaceId: s.workspaceId,
                installationId: s.installationId,
              },
            },
            () => !signal.aborted,
          );
        try {
          await adapter.start(async (update) => updates.push(updateSchema.parse(update)));
          await adapter.discover();
          const catalog = updates.at(-1);
          assert.equal(catalog?.session.nativeId, threadId);
          assert.equal(catalog.session.capabilities.offline, 'catalog');
          assert.equal(catalog.messages.length, 0);
          assert.equal((await run(catalog.session, { kind: 'open' })).state, 'applied');
          const history = updates.at(-1);
          assert.equal(history.session.capabilities.offline, 'history');
          assert.equal(history.session.capabilities.resume, true);
          assert.deepEqual(
            history.messages.map((m) => m.messageId),
            first[0].items.map((i) => i.id),
          );
          assert.equal(history.messages[0].text, nonce);
          assert.ok(history.messages[1].text.includes('offline reply'));
          assert.equal(calls.length, 1);
          assert.equal(resumed, undefined);
          const receipt = await run(history.session, { kind: 'open', resume: true });
          assert.equal(receipt.state, 'applied', JSON.stringify(receipt));
          assert.ok(resumed?.pid);
          const live = updates.at(-1).session;
          assert.equal(receipt.resumedRuntimeId, live.runtimeId);
          assert.notEqual(live.runtimeId, history.session.runtimeId);
          assert.equal(live.nativeId, threadId);
          assert.equal(live.capabilities.access.sandbox, 'readOnly');
          assert.equal(calls.length, 1);
          const send = { kind: 'send', text: 'second', mode: 'auto', expectedTurnId: null };
          assert.equal((await run(history.session, send)).state, 'rejected');
          const receipt2 = await run(live, send);
          assert.equal(receipt2.state, 'applied', JSON.stringify(receipt2));
          await until(() => calls[1], 'second turn');
          assert.ok(calls[1].input.includes(nonce));
          calls[1].finish();
          await until(
            () => updates.some((u) => u.turnOutcomes?.some((o) => o.turnId === receipt2.turnId)),
            'second completed',
          );
          client = await connect(options, { experimentalApi: true });
          assert.deepEqual(
            (await read()).map((t) => t.id),
            [turn.id, receipt2.turnId],
          );
          assert.equal(calls.length, 2);
          assert.equal(
            (await client.rpc('thread/list', { archived: false, modelProviders: [] })).data.length,
            1,
          );
          console.log(
            'Codex offline history, native IDs, safe resume, stale target and two turns verified',
          );
        } finally {
          await adapter.close();
        }
      },
      undefined,
      journal,
    );
  } finally {
    client?.close();
    service?.kill();
    children.spawn = spawn;
    stop.abort();
    server.closeAllConnections();
    server.close();
    if (resumed && resumed.exitCode === null && resumed.signalCode === null) {
      const closed = once(resumed, 'exit');
      resumed.ref();
      resumed.kill();
      await closed;
    }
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
