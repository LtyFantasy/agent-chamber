// Windows 商店真实引擎，临时档案、本地 Responses 与替代窗口。只在测试副本移除工具文件。
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { mkdtemp, mkdir, realpath, copyFile, writeFile, unlink, rm } = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket } = require('ws');
const { startBridge } = require('../dist/desktop/bridge');
const { discoverDesktop } = require('../dist/desktop/windows');
const { nodePeer } = require('./desktop-fixture.cjs');

test(
  'Store removal: busy Desktop survives, the same socket resumes, fresh tools run on the new engine',
  {
    skip: process.platform !== 'win32' || process.env.CHAMBER_TEST_STORE !== '1',
    timeout: 120000,
  },
  async (t) => {
    const { fixtureModel, isolatedEnv, until } =
      await import('../../../scripts/codex-live-probe.mjs');
    const store = await discoverDesktop();
    const root = await realpath(await mkdtemp(join(tmpdir(), 'chamber-rollover-')));
    const home = join(root, 'home'),
      cwd = join(home, 'project'),
      dir = join(root, 'old');
    const old = { ...store, version: 'fixture', codex: join(dir, 'codex.exe') };
    const helper = 'codex-code-mode-host.exe';
    const { server, calls } = fixtureModel();
    const events = [],
      pids = [],
      clients = [];
    let bridge,
      registered = old,
      block = false;
    t.after(async () => {
      for (const socket of clients) socket.terminate();
      await bridge?.close();
      server.closeAllConnections();
      server.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
    });
    await mkdir(join(cwd, '.git'), { recursive: true });
    await mkdir(dir);
    await copyFile(store.codex, old.codex);
    await copyFile(join(dirname(store.codex), helper), join(dir, helper));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await writeFile(
      join(home, 'config.toml'),
      [
        'model = "gpt-5.4"',
        'model_provider = "fixture"',
        'check_for_update_on_startup = false',
        'sandbox_mode = "read-only"',
        'approval_policy = "on-request"',
        '[features]',
        'code_mode = true',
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
    bridge = await startBridge(
      old,
      cwd,
      isolatedEnv(home),
      (e) => events.push(e),
      (image, pid) => {
        pids.push(pid);
        if (block && image === store) return { verify: async () => false, close: async () => {} };
        return nodePeer(image, pid);
      },
      { discover: async () => registered, intervalMs: 300 },
    );
    const { address, codex } = bridge;
    async function refused(token) {
      const socket = new WebSocket(codex.url, { headers: { Authorization: 'Bearer ' + token } });
      socket.on('error', () => {});
      const [, res] = await once(socket, 'unexpected-response');
      assert.equal(res.statusCode, 403);
      res.destroy();
      socket.terminate();
    }
    async function connect(desktop) {
      const socket = desktop
        ? new WebSocket(address)
        : new WebSocket(codex.url, { headers: { Authorization: 'Bearer ' + codex.token } });
      clients.push(socket);
      const data = [];
      socket.on('message', (m) => data.push(JSON.parse(m)));
      socket.on('error', () => {});
      await once(socket, 'open');
      let seq = 0;
      async function rpc(method, params = {}) {
        const id = ++seq;
        socket.send(JSON.stringify({ id, method, params }));
        const result = await until(() => data.find((x) => x.id === id && !x.method), method);
        assert.equal(result.error, undefined);
        return result.result;
      }
      const info = await rpc('initialize', {
        clientInfo: { name: 'chamber_rollover_test', version: '1' },
        capabilities: { experimentalApi: true },
      });
      assert.equal((await realpath(info.codexHome)).toLowerCase(), home.toLowerCase());
      socket.send(JSON.stringify({ method: 'initialized' }));
      return { rpc, socket, data, pid: async () => (await rpc('server/diagnostics')).process.id };
    }

    await refused(codex.token);
    const desktop = await connect(true);
    await refused('incorrect');
    const worker = await connect(false);
    assert.equal(await worker.pid(), pids[0]);
    const begin = async () =>
      (await desktop.rpc('thread/start', { cwd, sandbox: 'read-only', modelProvider: 'fixture' }))
        .thread.id;
    async function turn(threadId, text) {
      const index = calls.length;
      const { turn } = await desktop.rpc('turn/start', {
        threadId,
        input: [{ type: 'text', text }],
      });
      await until(() => calls[index], 'model');
      return {
        index,
        done: () =>
          until(
            () =>
              desktop.data.find(
                (d) => d.method === 'turn/completed' && d.params.turn.id === turn.id,
              ),
            'turn completed',
          ),
      };
    }
    async function calculate(id, success) {
      const { index, done } = await turn(id, 'arithmetic');
      if (!success) await unlink(join(dir, helper));
      calls[index].calculate();
      const { input } = await until(() => calls[index + 1], 'real tool output');
      if (success) assert.match(input, /"text":"342"/);
      else assert.match(input, /codex-code-mode-host.*(not found|os error 2)/i);
      calls[index + 1].finish();
      await done();
    }
    // 先在副本重现原故障。注册仍指向残缺包时，不能把连接成功等同于工具可用。
    const id = await begin();
    await calculate(id, false);
    assert.equal(await desktop.pid(), pids[0]);
    const running = await turn(id, 'hold this turn');
    registered = store;
    await delay(850);
    assert.equal(pids.length, 1);
    assert.equal(await worker.pid(), pids[0]);
    assert.equal(bridge.clients, 1);
    calls[running.index].delta('still on original writer');
    await until(
      () => desktop.data.find((d) => d.params?.delta?.includes?.('still on original writer')),
      'stream',
    );
    const failures = () => events.filter((e) => e === 'desktopServerUnavailable').length;
    const prior = failures();
    block = true;
    calls[running.index].finish();
    await running.done();
    await until(() => pids.length > 1 && failures() > prior, 'failed candidate');
    assert.equal(await desktop.pid(), pids[0]);
    assert.equal(await worker.pid(), pids[0]);
    const count = calls.length;
    block = false;
    await until(
      () => worker.socket.readyState === WebSocket.CLOSED,
      'worker generation closed',
      30000,
    );
    assert.equal(bridge.address, address);
    assert.deepEqual(bridge.codex, codex);
    assert.equal(bridge.clients, 1);
    const current = await desktop.pid();
    assert.equal(current, pids.at(-1));
    assert.notEqual(current, pids[0]);
    const replacement = await connect(false);
    assert.equal(await replacement.pid(), current);
    assert.equal(calls.length, count, 'never replay a model request');
    assert.equal((await replacement.rpc('thread/loaded/list')).data.includes(id), true);
    await calculate(id, true);
    await calculate(await begin(), true);
    assert.equal(calls.length, count + 4);
    assert.equal(desktop.socket.readyState, WebSocket.OPEN);
    // 下一次更新时，另一窗口接入恰逢原生审批，且线程队列已有第二条输入。
    const { index } = await turn(id, 'approval');
    calls[index].ask();
    const approval = await until(
      () =>
        desktop.data.find(
          (e) => e.method === 'item/commandExecution/requestApproval' && e.id != null,
        ),
      'native approval',
    );
    registered = { ...store, version: store.version + '-next' };
    const newcomer = await connect(true);
    assert.equal(await newcomer.pid(), current);
    newcomer.socket.terminate();
    await desktop.rpc('thread/queue/add', {
      threadId: id,
      clientUserMessageId: randomUUID(),
      input: [{ type: 'text', text: 'queued-once' }],
    });
    await delay(700);
    assert.equal(
      (await desktop.rpc('thread/queue/list', { threadId: id, limit: 1 })).data.length,
      1,
    );
    assert.equal(await replacement.pid(), current);
    assert.equal(calls.length, index + 1);
    desktop.socket.send(JSON.stringify({ id: approval.id, result: { decision: 'decline' } }));
    (await until(() => calls[index + 1], 'decline')).finish();
    const queued = await until(() => calls[index + 2], 'queued followup');
    assert.equal(queued.input.split('queued-once').length, 2);
    assert.equal(pids.at(-1), current);
    queued.finish();
    await until(
      () => replacement.socket.readyState === WebSocket.CLOSED,
      'second replacement',
      30000,
    );
    const next = await desktop.pid();
    assert.notEqual(next, current);
    assert.equal(next, pids.at(-1));
    assert.equal(calls.length, index + 3);
    t.diagnostic('Second update waited for native approval and one queued followup.');
    bridge.drain();
    await refused(codex.token);
    assert.equal(await desktop.pid(), next);
    t.diagnostic(
      'Missing helper reproduced. Same desktop socket, worker reconnected. Both old and fresh thread returned 342.',
    );
  },
);
