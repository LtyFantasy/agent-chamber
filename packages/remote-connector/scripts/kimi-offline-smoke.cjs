/**
 * RH-20 §12.29. After build: node scripts/kimi-offline-smoke.cjs web <verified-kimi-bin>
 * or "desktop" on Windows or macOS. RH_KIMI_SCRATCH must be an existing disposable directory.
 * Fresh account profile; real KAP/adapter including launch, loopback model only.
 * Append --native-tools to verify RH-22 on the same isolated session.
 * --native-child additionally requests one foreground Agent on the local model.
 */
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const { createServer } = require('node:http');
const { join, resolve, isAbsolute } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { once } = require('node:events');

const [mode, source] = process.argv.slice(2);
const desktop = mode === 'desktop';
assert(
  desktop ? ['win32', 'darwin'].includes(process.platform) : mode === 'web' && isAbsolute(source),
);
const root = process.env.RH_KIMI_SCRATCH;
assert(root && isAbsolute(root));
const home = fs.mkdtempSync(join(fs.realpathSync.native(root), 'rh20-'));
const profile = join(home, '.kimi-code');
const project = join(home, 'project');
const harness = desktop ? 'kimi-desktop' : 'kimi-web';
const env = {
  HOME: home,
  ...(process.platform === 'darwin' && { CFFIXED_USER_HOME: home }),
  USERPROFILE: home,
  KIMI_CODE_HOME: profile,
  KIMI_CODE_SHARE_DIR: profile,
  KIMI_SHARE_DIR: profile,
  TMPDIR: join(home, 'temp'),
  TEMP: join(home, 'temp'),
  TMP: join(home, 'temp'),
  APPDATA: join(home, 'AppData', 'Roaming'),
  LOCALAPPDATA: join(home, 'AppData', 'Local'),
  OTEL_SDK_DISABLED: 'true',
  NO_PROXY: 'localhost,127.0.0.1',
  HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1',
};
for (const key of Object.keys(process.env)) {
  if (
    !/^(SystemRoot|windir|ComSpec|ProgramFiles(?:\(x86\))?|ProgramData|PATH|PATHEXT|LANG|LC_ALL|USER|USERNAME|SHELL)$/i.test(
      key,
    )
  )
    delete process.env[key];
}
Object.assign(process.env, env);
for (const dir of [profile, project, env.TEMP, env.APPDATA, env.LOCALAPPDATA])
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
if (desktop)
  for (const name of ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music'])
    fs.mkdirSync(join(home, name));
assert.equal(homedir(), home);
process.chdir(home);
if (!desktop) {
  fs.mkdirSync(join(profile, 'bin'));
  const dest = join(profile, 'bin', process.platform === 'win32' ? 'kimi.exe' : 'kimi');
  fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(dest, 0o700);
}

// Add only the isolated Electron data directory and network restrictions to Desktop startup.
const spawn = cp.spawn;
const children = [];
cp.spawn = (file, args, opts) => {
  assert.equal(opts.cwd, home);
  assert.equal(opts.env.KIMI_CODE_HOME, profile);
  if (desktop)
    args = [
      ...args,
      '--user-data-dir=' + join(home, 'ui'),
      '--disable-background-networking',
      '--password-store=basic',
      '--use-mock-keychain',
      '--proxy-server=127.0.0.1:1',
    ];
  const child = spawn(file, args, opts);
  children.push(child);
  return child;
};

const { wakeKimi } = require('../dist/kimi-start');
const { KapHost } = require('../dist/kimi-kap');
const { KimiChannel } = require('../dist/kimi-channel');
const { KimiAdapter } = require('../dist/kimi');
const { allows, workspaceGrants } = require('../dist/pairing');
const { updateSchema } = require('@agent-chamber/remote-protocol');
const calls = [];
let checkingGoal = false;
const nativeChild = process.argv.includes('--native-child');
const childMarker = 'RH22-private-child';
const rootPrompt = 'RH22-START-AGENT';
let requested = false,
  childStarted = false,
  finishChild = false;
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    let raw = '';
    for await (const data of req) raw += data;
    const input = JSON.parse(raw);
    const messages = JSON.stringify(input.messages);
    const markers = messages.match(/(?:OK-)?RH20-[AB]/g) ?? [];
    const child =
      nativeChild && requested && messages.includes(childMarker) && !messages.includes(rootPrompt);
    const answer = child
      ? childMarker + '-result'
      : 'OK-' + (markers.findLast((m) => m.startsWith('RH20-')) ?? 'title');
    if (input.tools?.length) calls.push(markers);
    const base = {
      id: 'chatcmpl-' + randomUUID(),
      model: input.model,
      created: Math.floor(Date.now() / 1000),
    };
    const usage = { prompt_tokens: 64, completion_tokens: 5, total_tokens: 69 };
    if (child) {
      childStarted = true;
      await until(() => finishChild, 'child observation');
    }
    if (!input.stream) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' },
          ],
          usage,
        }),
      );
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason = null) =>
      res.write(
        'data: ' +
          JSON.stringify({
            ...base,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta, finish_reason }],
            ...(finish_reason ? { usage } : {}),
          }) +
          '\n\n',
      );
    if (nativeChild && !requested && messages.includes(rootPrompt) && input.tools?.length) {
      assert(
        input.tools.some((t) => t.function?.name === 'Agent'),
        'Kimi Agent tool unavailable',
      );
      requested = true;
      send({ role: 'assistant', content: '' });
      send({
        tool_calls: [
          {
            index: 0,
            id: 'call_rh22agent',
            type: 'function',
            function: {
              name: 'Agent',
              arguments: JSON.stringify({
                description: childMarker + '-label',
                prompt: childMarker + '-prompt',
                run_in_background: false,
              }),
            },
          },
        ],
      });
      send({}, 'tool_calls');
      return res.end('data: [DONE]\n\n');
    }
    send({ role: 'assistant', content: answer });
    await delay(checkingGoal ? 3500 : 120);
    send({}, 'stop');
    res.end('data: [DONE]\n\n');
  } catch {
    res.destroy();
  }
});

async function until(fn, stage) {
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    const ok = await fn();
    if (ok) return ok;
    await delay(100);
  }
  throw Error('Timeout at ' + stage);
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  // Only our own child handle from the temporary profile. Never kill by name or by registry PID.
  child.kill('SIGTERM');
  await until(() => child.exitCode !== null || child.signalCode !== null, 'fixture stop');
}

let adapter, host;
async function smoke() {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  fs.writeFileSync(
    join(profile, 'config.toml'),
    [
      'telemetry = false',
      'default_model = "flash"',
      '[models.flash]',
      'provider = "loop"',
      'protocol = "openai"',
      'model = "deepseek-v4.1-flash"',
      'max_context_size = 131072',
      '[providers.loop]',
      'type = "openai_legacy"',
      'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
      'api_key = "fixture"',
      '',
    ].join('\n'),
    { flag: 'wx', mode: 0o600 },
  );
  host = await wakeKimi(
    profile,
    harness,
    () => true,
    () => {},
    async () => true,
  );
  const meta = await host.api('meta');
  assert.equal(resolve(meta.home_dir), profile);
  assert.equal(children.length, 1);
  const verifyProcess = () => {
    const dir = join(profile, 'server', 'instances');
    const record = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(join(dir, f), 'utf8')))
      .find((r) => r.pid === children.at(-1).pid);
    assert.ok(record && record.host === '127.0.0.1');
  };
  verifyProcess();
  console.log('Native', meta.product, meta.server_version);
  const { id } = await host.api('sessions', {
    workspace_root: project,
    agent_config: { model: 'flash' },
  });
  const route = 'sessions/' + id;
  const ack = await host.api(route + '/prompts', {
    prompt_id: randomUUID(),
    content: [{ type: 'text', text: 'RH20-A' }],
  });
  assert.ok(['running', 'queued'].includes(ack.status));
  const turn = await until(async () => {
    const last = (await host.api(route + '/agents/main/turns?page_size=1')).turns.at(-1);
    return last?.status === 'ended' && last;
  }, 'native response');
  assert.equal(turn.items.at(-1).text, 'OK-RH20-A');
  const expected = turn.items
    .filter((item) => ['user_message', 'assistant_message'].includes(item.type))
    .map((item) => [turn.turn_id + ':' + item.item_id, item.text]);
  await delay(1000);
  host.close();
  await stop(children[0]);
  const updates = [],
    saved = [];
  const grants = workspaceGrants([project], harness);
  adapter = new KimiAdapter(
    grants,
    {
      remember: (...args) => saved.push(args),
      wasOpened: () => false,
      kimiOwner: () => undefined,
    },
    undefined,
    undefined,
    undefined,
    true,
  );
  await adapter.start(async (update) => updates.push(updateSchema.parse(update)));
  await adapter.discover();
  const state = () => updates.filter((u) => u.session.nativeId === id).at(-1)?.session;
  assert.equal(state()?.capabilities.offline, 'catalog');
  assert.equal(updates.flatMap((u) => u.messages).length, 0);
  const command = (action) => {
    const { installationId, workspaceId, nativeId, runtimeId } = state();
    return {
      commandId: randomUUID(),
      expiresAt: new Date(Date.now() + 30000).toISOString(),
      target: { installationId, workspaceId, nativeId, runtimeId },
      action,
    };
  };
  const open = await adapter.execute(command({ kind: 'open' }));
  assert.equal(open.state, 'applied', open.reason);
  assert.equal(state().capabilities.offline, 'history');
  assert.equal(saved.length, 0);
  assert.equal(children.length, 1);
  assert.deepEqual(
    updates.flatMap((u) => u.messages.map((m) => [m.messageId, m.text])),
    expected,
  );
  console.log('PASS read-only metadata, history, native message identities');
  const old = state().runtimeId;
  const resume = command({ kind: 'open', resume: true });
  const result = await adapter.execute(resume);
  assert.equal(result.state, 'applied', result.reason);
  assert.equal(result.resumedRuntimeId, state().runtimeId);
  assert.notEqual(old, state().runtimeId);
  assert.equal(state().capabilities.send, true);
  assert.equal(children.length, 2);
  verifyProcess();
  assert.equal((await adapter.execute({ ...resume, commandId: randomUUID() })).state, 'rejected');
  await adapter.discover();
  assert.equal(children.length, 2);
  assert.deepEqual(
    [...new Set(updates.flatMap((u) => u.messages.map((m) => m.messageId)))],
    expected.map((e) => e[0]),
  );
  const receipt = await adapter.execute(
    command({ kind: 'send', expectedTurnId: null, mode: 'auto', text: 'RH20-B' }),
  );
  assert.ok(['applied', 'accepted', 'queued'].includes(receipt.state), receipt.reason);
  await until(
    () =>
      updates.some(
        (u) =>
          u.session.nativeId === id &&
          u.messages.some((m) => m.text === 'OK-RH20-B' && m.status === 'completed'),
      ),
    'resumed response',
  );
  assert.deepEqual(calls, [['RH20-A'], ['RH20-A', 'OK-RH20-A', 'RH20-B']]);
  if (nativeChild || process.argv.includes('--native-tools')) {
    await until(
      () => state().phase === 'idle' && state().capabilities.native?.rename,
      'ready to rename',
    );
    host = await KapHost.connect(profile, harness);
    const rename = command({
      kind: 'rename',
      expectedTitle: state().title,
      title: 'RH22 · 临时会话',
    });
    const renamed = await adapter.execute(rename);
    assert.equal(renamed.state, 'applied', renamed.reason);
    assert.equal((await host.api(route)).title, rename.action.title);
    assert.equal(state().title, rename.action.title);
    const goal = () => state().capabilities.native?.goal;
    const objective = 'RH22 isolated goal';
    checkingGoal = true;
    await host.api(route + '/profile', { agent_config: { goal_objective: objective } });
    await until(() => goal()?.objective === objective && goal().status === 'active', 'native goal');
    for (const [operation, status] of [
      ['pause', 'paused'],
      ['resume', 'active'],
      ['cancel', undefined],
    ]) {
      await until(() => goal()?.operations.includes(operation), 'available ' + operation);
      const result = await adapter.execute(
        command({ kind: 'goal', operation, expectedRevision: goal().revision }),
      );
      console.log(operation, result.state, result.reason, goal()?.status);
      assert.equal(result.state, 'applied', operation);
      assert.equal(goal()?.status, status);
      if (operation === 'resume') await until(() => state().phase === 'active', 'continuation');
    }
    console.log('PASS RH-22 KAP rename, pause, resume, native goal cancellation');
    if (nativeChild) {
      checkingGoal = false;
      const stats = () => state().capabilities.native?.subagents;
      await until(() => state().phase === 'idle', 'ready to start child');
      const sent = await adapter.execute(
        command({
          kind: 'send',
          expectedTurnId: null,
          mode: 'auto',
          text: rootPrompt,
        }),
      );
      assert.ok(['accepted', 'applied', 'queued'].includes(sent.state), sent.reason);
      try {
        await until(() => requested, 'loopback Agent tool');
        await until(() => state().phase === 'approval' || childStarted, 'Agent tool launch');
        if (state().phase === 'approval') {
          // Only this synthetic call in the verified temporary profile can be approved.
          const { items } = await host.api(route + '/interactions');
          assert.equal(items.length, 1);
          const [item] = items;
          assert.equal(item.agent_id, 'main');
          assert.equal(item.session_id, id);
          assert.equal(item.kind, 'approval');
          assert.equal(item.request.tool_name, 'Agent');
          assert.equal(item.tool_call_id, 'call_rh22agent');
          await host.api(route + '/interactions/' + encodeURIComponent(item.interaction_id), {
            kind: 'approval',
            decision: 'approved',
          });
        }
        await until(() => childStarted && stats()?.running === 1, 'running task frame');
        assert.equal(stats().dispatched, 1);
        const observed = [];
        const mirror = new KimiChannel(
          host,
          state(),
          async (u) => observed.push(updateSchema.parse(u)),
          (detail) =>
            !detail ||
            (detail.id === id && allows(grants[0], detail.cwd) && detail.archived === false),
          () => {},
        );
        try {
          // An independent late join must receive the running task via task.list.
          await mirror.waitForSnapshot();
          assert(!JSON.stringify(observed).includes(childMarker));
          assert.deepEqual(mirror.state.capabilities.native.subagents, {
            dispatched: 1,
            running: 1,
          });
        } finally {
          mirror.close();
        }
      } finally {
        finishChild = true;
      }
      await until(() => stats()?.running === 0 && state().phase === 'idle', 'completed child');
      assert.equal(stats().dispatched, 1);
      assert(!JSON.stringify(updates).includes(childMarker));
      console.log(
        'PASS RH-22 KAP main task + late task.list 1 running, 1 finished, private content absent',
      );
    }
  }
  console.log(
    'PASS confirmed native resume, stale target rejected, no duplicate startup, one continuation with prior context',
  );
}
smoke()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    finishChild = true;
    await adapter?.close();
    host?.close();
    for (const child of children) await stop(child);
    server.closeAllConnections();
    server.close();
  });
