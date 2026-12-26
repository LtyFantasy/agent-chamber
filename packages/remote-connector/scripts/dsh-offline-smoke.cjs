'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  http = require('node:http'),
  assert = require('node:assert/strict');
const { join } = path,
  { spawn } = require('node:child_process'),
  { randomUUID, randomBytes } = require('node:crypto');
const { once } = require('node:events'),
  { setTimeout: delay } = require('node:timers/promises');
// RH-20 isolated smoke, run only after building the Connector. On Unix supply
// RH_DSH_SCRATCH with a fresh HOME (Linux npm-global dsh + optional nvm Node).
// The standard user profile is never touched. Windows uses the installed
// Desktop's real Host process and an ephemeral IPC handshake, without the UI.
const os = require('node:os');
const windows = process.platform === 'win32';
const root = windows
  ? fs.mkdtempSync(join(fs.realpathSync.native(os.tmpdir()), 'rh20-dsh-'))
  : fs.realpathSync.native(process.env.RH_DSH_SCRATCH);
const home = windows ? join(root, 'home') : root;
assert(path.isAbsolute(home) && home !== os.userInfo().homedir && home !== path.parse(home).root);
const cwd = join(root, 'project'),
  tmp = join(root, 'tmp'),
  dsh = join(home, '.dsh'),
  profile = join(dsh, 'profiles', windows ? 'desktop' : 'web');
for (const dir of [dsh, cwd, tmp])
  assert(!fs.lstatSync(dir, { throwIfNoEntry: false }), 'Expected a fresh temporary profile');
process.umask(0o077);
for (const dir of [home, cwd, tmp, profile]) fs.mkdirSync(dir, { recursive: true });
const { prepareDesktop } = require('../dist/dsh-desktop');
const launch = require('../dist/dsh-launch');
const { DshAdapter } = require('../dist/dsh');
const { workspaceGrants } = require('../dist/pairing');
const { updateSchema } = require('@agent-chamber/remote-protocol');
// --topic-proof registers one synthetic stdio tool only in the disposable DSH profile.
const proof = require('./topic-proof-fixture.cjs').topicProof();
// --native-child additionally verifies a real, local child of the resumed agent.
const nativeChild = process.argv.includes('--native-child');
const nativeTools = nativeChild || process.argv.includes('--native-tools');
const fixture = join(profile, 'native-fixture.cjs');
let checkingGoal = false;
let childRequest = false;
let exe, lib, verified;
const grants = workspaceGrants([cwd], 'deepseek-harness');
const model = 'deepseek-v4.1-flash:1214',
  markers = [];
const server = http.createServer(async (req, res) => {
  try {
    if (req.method !== 'POST' || !req.url.endsWith('chat/completions')) {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = '';
    for await (const b of req) raw += b;
    const body = JSON.parse(raw);
    assert.equal(body.model, model);
    const found = JSON.stringify(body.messages).match(/RH20-QA-[A-D]/g) || [];
    if (JSON.stringify(body.messages).includes('RH22-private-child')) childRequest = true;
    markers.push(found);
    const answer = 'OK-' + found.at(-1);
    const base = { id: 'chatcmpl-' + randomUUID(), created: Math.floor(Date.now() / 1000), model };
    const usage = { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103 };
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ...base,
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' },
          ],
          usage,
        }),
      );
    } else {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const frame = (delta, finish_reason = null) =>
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
      frame({ role: 'assistant', content: '' });
      if (checkingGoal) await delay(3500);
      const call = found.at(-1) === 'RH20-QA-B' && proof?.request(body.tools);
      if (call) {
        frame({
          tool_calls: [{ index: 0, id: 'call_rh21proof', type: 'function', function: call }],
        });
        frame({}, 'tool_calls');
      } else {
        frame({ content: answer });
        frame({}, 'stop');
      }
      res.end('data: [DONE]\n\n');
    }
  } catch (err) {
    console.error('unexpected loopback request');
    res.destroy();
  }
});
const env = {
  HOME: home,
  TMPDIR: tmp,
  TEMP: tmp,
  TMP: tmp,
  DSH_HOME: dsh,
  LANG: 'en_US.UTF-8',
  OTEL_SDK_DISABLED: 'true',
  DSH_TELEMETRY_OTLP_URL: 'http://127.0.0.1:1',
  HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1',
  ALL_PROXY: 'http://127.0.0.1:1',
  NO_PROXY: '127.0.0.1,localhost',
  RH20_QA_MODEL: 'loopback',
};
if (windows) {
  Object.assign(env, {
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
    Path: join(process.env.SystemRoot, 'System32') + ';' + process.env.SystemRoot,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    ELECTRON_RUN_AS_NODE: '1',
  });
  for (const key of ['APPDATA', 'LOCALAPPDATA']) fs.mkdirSync(env[key], { recursive: true });
} else {
  Object.assign(env, {
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_STATE_HOME: join(home, '.local/state'),
    XDG_CACHE_HOME: join(home, '.cache'),
  });
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  assert.equal(os.homedir(), home);
}
let child,
  file,
  adapter,
  launches = 0;
async function until(f) {
  for (let i = 0; i < 150; i++) {
    if (f()) return;
    if (child && child.exitCode !== null) throw Error('native exit ' + child.exitCode);
    await delay(100);
  }
  throw Error('timeout');
}
function boot() {
  if (!windows) {
    child = spawn(
      verified.node ?? exe,
      [...(verified.node ? [exe] : []), 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'],
      { env, cwd: profile, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    child.stderr.on('data', (b) => fs.appendFileSync(join(root, 'diagnostic.log'), b));
    return;
  }
  const dir = join(lib, 'app.asar', 'dsh');
  child = spawn(
    exe,
    [
      '--expose-internals',
      join(dir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js'),
      dir,
      profile,
      env.DSH_PRIMARY_RUNTIME,
    ],
    { env, cwd: profile, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  child.on('message', (msg) => {
    console.log('native', msg.type);
    if (msg.type === 'starting')
      child.send({ type: 'desktop-auth', secret: randomBytes(32).toString('base64url') });
    if (msg.type === 'fatal') console.error('DSH Host initialization failed');
  });
  child.stderr.on('data', (b) => fs.appendFileSync(join(root, 'diagnostic.log'), b));
}
async function stop() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    if (windows && child.connected) child.send({ type: 'shutdown' });
    else child.kill('SIGTERM');
    await exited;
  }
  child = undefined;
}
let frames = [],
  sessions,
  journal = {
    remember() {},
    wasOpened() {
      return false;
    },
  };
function make(offline = false) {
  adapter = new DshAdapter(
    grants,
    journal,
    () => console.log('lost'),
    undefined,
    (m) => console.log('status', m),
    home,
    offline,
    proof?.record,
  );
  return adapter.start(async (u) => {
    frames.push(updateSchema.parse(u));
    sessions = u.session;
    console.log(
      u.session.phase,
      u.session.capabilities.offline,
      u.messages.map((m) => m.messageId),
    );
  });
}
function request(action, target) {
  return adapter.execute({
    action,
    commandId: randomUUID(),
    target,
    expiresAt: new Date(Date.now() + 30000).toISOString(),
  });
}
const send = (text, target) =>
  request(
    { kind: 'send', text, mode: 'auto', expectedTurnId: null, confirmUnknownAccess: true },
    target,
  );
async function main() {
  console.log('isolated DSH', process.platform, process.arch, process.version);
  verified = await launch.dshLauncher();
  assert(verified, 'Expected a standard DSH installation');
  exe = verified.bin;
  if (windows) {
    lib = join(path.dirname(exe), 'resources');
    env.DSH_PRIMARY_RUNTIME = join(lib, 'runtime', 'primary-runtime');
  } else if (verified.node) {
    process.env.PATH = env.PATH = path.dirname(verified.node) + ':' + env.PATH;
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  fs.writeFileSync(
    join(profile, 'package.json'),
    JSON.stringify({
      name: windows ? 'dsh-profile-desktop' : 'dsh-profile-web',
      private: true,
      dsh: {
        profile: {
          bundles: [
            '@deepseek-ai/dsh-base',
            '@deepseek-ai/dsh-web-app',
            ...(windows ? ['@deepseek-ai/dsh-desktop-host'] : []),
          ],
        },
      },
    }),
  );
  fs.writeFileSync(
    join(profile, 'cordis.patch.yml'),
    [
      ...(nativeTools
        ? [
            '- insert:',
            '    - id: native-goal-fixture',
            '      name: ' + JSON.stringify(fixture.replaceAll('\\', '/')),
          ]
        : []),
      ...(proof
        ? [
            '- insert:',
            '    - id: mcp-chamber',
            '      name: "@deepseek-ai/dsh-mcp-client"',
            '      config:',
            '        serverName: chamber',
            '        transport: stdio',
            '        command: ' + JSON.stringify(proof.config.command),
            '        args: ' + JSON.stringify(proof.config.args),
          ]
        : []),
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      loop:',
      '        displayName: LocalQA',
      '        apiKeyEnv: RH20_QA_MODEL',
      '        api: openai-completions',
      '        baseURL: http://127.0.0.1:' + server.address().port + '/v1',
      '        models:',
      '          - id: "' + model + '"',
      '            name: LocalFlash',
      '            contextWindow: 131072',
      '            maxTokens: 4096',
      '            input: [text]',
      '            reasoningEfforts: false',
      '- id: agent-default-model',
      '  config:',
      '    provider: loop',
      '    model: "' + model + '"',
      '- id: session-title-llm',
      '  disabled: true',
      ...(windows ? ['- id: remote-config', '  disabled: true'] : []),
      '',
    ].join('\n'),
  );
  if (nativeTools) {
    // Only the isolated test Host has this plugin. Create a paused goal on
    // a fresh session through DSH itself, without injecting chat commands.
    fs.writeFileSync(
      fixture,
      [
        "exports.name = 'native-goal-fixture';",
        nativeChild ? "exports.inject = ['goals', 'subagents'];" : "exports.inject = ['goals'];",
        'exports.apply = ctx => {',
        "ctx.on('agent/created', ({agent}) => {",
        '  if (agent.session.header.cwd !== ' +
          JSON.stringify(cwd) +
          ' || agent.session.header.parentSession || ctx.goals.get(agent)) return;',
        "  const goal = ctx.goals.create(agent, { objective: 'RH22 isolated goal', maxGoalRounds: 4 });",
        '  ctx.goals.pause(agent, { id: goal.id, revision: goal.revision });',
        '});',
        ...(nativeChild
          ? [
              "ctx.on('goal/changed', ({agent, change}) => {",
              "  if (change.operation !== 'clear' || agent.session.header.parentSession) return;",
              '  setImmediate(async () => {',
              '    try {',
              '      const run = await ctx.subagents.startActivation({',
              "        provider: 'spawn', label: 'RH22-private-child-label', delivery: 'caller',",
              "        prompt: [{ type: 'text', text: 'RH22-private-child' }],",
              '        parent: agent, signal: AbortSignal.timeout(12000),',
              '      });',
              '      try { await run.result; } finally { await run.dispose(); }',
              '    } catch (error) { console.error(error); }',
              '  });',
              '});',
            ]
          : []),
        '};',
      ].join('\n'),
      { flag: 'wx' },
    );
  }
  file = prepareDesktop(home);
  assert.ok(file);
  boot();
  await until(() => fs.existsSync(file));
  await make();
  await adapter.discover();
  const { installationId, workspaceId } = grants[0].view;
  const created = await request({ kind: 'create', installationId, workspaceId }, null);
  assert(!created.reason);
  assert.equal(created.state, 'applied');
  assert.equal((await send('RH20-QA-A', created.created)).state, 'accepted');
  await until(
    () =>
      sessions.phase === 'idle' &&
      frames.flatMap((u) => u.messages).some((m) => m.text === 'OK-RH20-QA-A'),
  );
  const initial = frames.flatMap((u) => u.messages).map((m) => [m.messageId, m.text]);
  await adapter.close();
  await stop();
  if (windows) {
    launch.dshLauncher = async () => verified;
    launch.launchDsh = async (bin, active) => {
      assert.equal(bin, verified);
      assert(active());
      launches++;
      boot();
      return true;
    };
  } else {
    // Track only the detached child that this test created. Keep the production
    // install/occupancy checks, argv, environment, and readiness path intact.
    require('node:child_process').spawn = (bin, args, opts) => {
      assert.equal(bin, verified.node ?? exe);
      assert.equal(opts.env.DSH_HOME, dsh);
      assert.equal(opts.cwd, profile);
      assert(args.includes('--no-open'));
      launches++;
      child = spawn(bin, args, opts);
      return child;
    };
  }
  frames = [];
  await make(true);
  await adapter.discover();
  assert.equal(frames.length, 1);
  assert.equal(sessions.capabilities.offline, 'catalog');
  const target = { ...created.created, runtimeId: sessions.runtimeId };
  assert.equal((await request({ kind: 'open' }, target)).state, 'applied');
  assert.equal(sessions.capabilities.offline, 'history');
  assert.equal(launches, 0);
  assert.deepEqual(
    frames.flatMap((u) => u.messages).map((m) => [m.messageId, m.text]),
    initial,
  );
  frames = [];
  const result = await request({ kind: 'open', resume: true }, target);
  console.log('resume', result.state, result.reason);
  assert.equal(result.state, 'applied');
  assert.equal(launches, 1);
  assert.equal(sessions.runtimeId, result.resumedRuntimeId);
  assert.equal(sessions.capabilities.send, true);
  assert.deepEqual(
    frames.flatMap((u) => u.messages).map((m) => [m.messageId, m.text]),
    initial,
  );
  assert.equal((await send('RH20-QA-X', target)).state, 'rejected');
  const onlineTarget = { ...target, runtimeId: result.resumedRuntimeId };
  assert.equal((await send('RH20-QA-B', onlineTarget)).state, 'accepted');
  await until(
    () =>
      sessions.phase === 'idle' &&
      frames.flatMap((u) => u.messages).some((m) => m.text === 'OK-RH20-QA-B'),
  );
  await adapter.discover();
  assert.equal(launches, 1);
  if (nativeTools) {
    const native = () => sessions.capabilities.native;
    const rename = { kind: 'rename', expectedTitle: sessions.title, title: 'RH22 · 临时会话' };
    assert.equal(native()?.rename, true);
    const renamed = await request(rename, onlineTarget);
    assert.equal(renamed.state, 'applied', renamed.reason);
    assert.equal(sessions.title, rename.title);
    assert.equal(native()?.goal?.objective, 'RH22 isolated goal');
    assert.equal(native().goal.status, 'paused');
    assert.deepEqual(
      markers.map((a) => a.at(-1)),
      ['RH20-QA-A', 'RH20-QA-B', ...(proof ? ['RH20-QA-B'] : [])],
    );
    checkingGoal = true;
    for (const [operation, status] of [
      ['resume', 'active'],
      ['pause', 'paused'],
      ['cancel', undefined],
    ]) {
      await until(() => native()?.goal?.operations.includes(operation));
      const changed = await request(
        { kind: 'goal', operation, expectedRevision: native().goal.revision },
        onlineTarget,
      );
      console.log(operation, changed.state, changed.reason, native()?.goal?.status);
      assert.equal(changed.state, 'applied', operation);
      assert.equal(native()?.goal?.status, status);
      if (operation === 'resume') await until(() => sessions.phase === 'active');
      if (operation === 'pause') await until(() => sessions.phase === 'idle');
    }
    console.log('PASS RH-22 DSH rename, resume, pause, clear');
    if (nativeChild) {
      await until(() => childRequest);
      await adapter.discover();
      await until(() => native()?.subagents?.running === 1);
      assert.equal(native().subagents.dispatched, 1);
      await until(() => native()?.subagents?.running === 0);
      assert.equal(native().subagents.dispatched, 1);
      assert(!JSON.stringify(frames).includes('RH22-private-child'));
      console.log('PASS RH-22 DSH direct child 1 running, 1 finished, private content absent');
    }
  }
  await adapter.close();
  await stop();
  assert.deepEqual(
    markers.slice(0, nativeTools ? (proof ? 3 : 2) : markers.length).map((a) => a.at(-1)),
    ['RH20-QA-A', 'RH20-QA-B', ...(proof ? ['RH20-QA-B'] : [])],
  );
  assert(markers[proof ? 2 : 1].includes('RH20-QA-A'));
  proof?.verify(created.created.nativeId);
  console.log('verified', {
    launches,
    rounds: markers.length,
    history: initial.length,
    retainedContext: true,
  });
}
main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await adapter?.close();
    await stop();
    server.close();
  });
