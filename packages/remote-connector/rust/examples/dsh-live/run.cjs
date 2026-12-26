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
// RH-24 isolated smoke, run only after building the Connector. On Unix supply
// RH_DSH_SCRATCH with a fresh HOME (Linux npm-global dsh + optional nvm Node).
// The standard user profile is never touched. Windows and macOS use the installed
// Desktop's real Host process and an ephemeral IPC handshake, without the UI.
const os = require('node:os');
const windows = process.platform === 'win32';
const desktop = windows || process.platform === 'darwin';
const mixed = process.platform === 'darwin' && process.argv.includes('--mixed');
const duplex = desktop && (mixed || process.argv.includes('--duplex'));
const root = windows
  ? fs.mkdtempSync(join(fs.realpathSync.native(os.tmpdir()), 'rh24-dsh-'))
  : fs.realpathSync.native(process.env.RH_DSH_SCRATCH);
const home = windows ? join(root, 'home') : root;
assert(path.isAbsolute(home) && home !== os.userInfo().homedir && home !== path.parse(home).root);
const cwd = join(root, 'project'),
  tmp = join(root, 'tmp'),
  dsh = join(home, '.dsh'),
  profile = join(dsh, 'profiles', desktop ? 'desktop' : 'web');
for (const dir of [dsh, cwd, tmp])
  assert(!fs.lstatSync(dir, { throwIfNoEntry: false }), 'Expected a fresh temporary profile');
process.umask(0o077);
for (const dir of [home, cwd, tmp, profile]) fs.mkdirSync(dir, { recursive: true });
// cargo build --offline --example dsh-live
// node examples/dsh-live/run.cjs <absolute Rust example> <absolute Desktop executable on Windows/Mac or Linux dsh CLI> [--duplex | --mixed (Mac only) | --topic-proof]
// Linux: run with the selected Node and RH_DSH_SCRATCH containing the isolated installation.
// This harness never launches a desktop UI. Both boots run a real private Host.
const runner = fs.realpathSync.native(process.argv[2]);
const exe = fs.realpathSync.native(process.argv[3]);
const proof = require('../../../scripts/topic-proof-fixture.cjs').topicProof();
const { createInterface } = require('node:readline');
const fixture = join(profile, 'native-fixture.cjs');
let checkingGoal = false,
  childRequest = false;
let lib, rust;
const verified = { node: process.platform === 'linux' ? process.execPath : undefined };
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
    const found = JSON.stringify(body.messages).match(/RH24-QA-[A-E]/g) || [];
    if (JSON.stringify(body.messages).includes('RH24-private-child')) childRequest = true;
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
      if (found.includes('RH24-QA-C')) {
        // Publish several distinct chunks. DSH may combine adjacent writes.
        for (let i = 0; i < 20 && !res.destroyed; i++) {
          frame({ content: 'RH24-streaming ' });
          await delay(225);
        }
        if (res.destroyed) return;
      } else if (checkingGoal) await delay(3500);
      const call = found.at(-1) === 'RH24-QA-B' && proof?.request(body.tools);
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
  RH24_QA_MODEL: 'loopback',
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
const observed = [];
let child, web;
const webDir = join(dsh, 'profiles', 'web');
async function stopWeb() {
  if (web && web.exitCode === null && web.signalCode === null) {
    const exited = once(web, 'exit');
    web.kill('SIGTERM');
    await exited;
  }
  web = undefined;
}
async function bootWeb() {
  const descriptor = join(webDir, 'chamber-remote', 'connection.json');
  assert(fs.existsSync(join(webDir, 'chamber-remote', 'host.cjs')));
  web = spawn(
    join(lib, 'runtime', 'cli', 'bin', 'dsh'),
    ['web', '--no-open', '--host', '127.0.0.1', '--port', '0'],
    {
      env,
      cwd: webDir,
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  web.stderr.on('data', (b) => fs.appendFileSync(join(root, 'web-diagnostic.log'), b));
  await until(() => fs.existsSync(descriptor));
}
const file = join(profile, 'chamber-remote', 'connection.json');
async function until(f) {
  for (let i = 0; i < 150; i++) {
    if (f()) return;
    if (child && child.exitCode !== null) throw Error('native exit ' + child.exitCode);
    await delay(100);
  }
  throw Error('timeout');
}
function boot() {
  if (!desktop) {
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
    if (msg.type === 'native-observed') observed.push([msg.sid, msg.tag]);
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
    if (desktop && child.connected) child.send({ type: 'shutdown' });
    else child.kill('SIGTERM');
    await exited;
  }
  child = undefined;
}
async function main() {
  console.log('isolated DSH', process.platform, process.arch, process.version);
  if (desktop) {
    lib = windows
      ? join(path.dirname(exe), 'resources')
      : join(path.dirname(exe), '..', 'Resources');
    env.ELECTRON_RUN_AS_NODE = '1';
    env.DSH_PRIMARY_RUNTIME = join(lib, 'runtime', 'primary-runtime');
  } else if (verified.node) {
    process.env.PATH = env.PATH = path.dirname(verified.node) + ':' + env.PATH;
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  fs.writeFileSync(
    join(profile, 'package.json'),
    JSON.stringify({
      name: desktop ? 'dsh-profile-desktop' : 'dsh-profile-web',
      private: true,
      dsh: {
        profile: {
          bundles: [
            '@deepseek-ai/dsh-base',
            '@deepseek-ai/dsh-web-app',
            ...(desktop ? ['@deepseek-ai/dsh-desktop-host'] : []),
          ],
        },
      },
    }),
  );
  fs.writeFileSync(
    join(profile, 'cordis.patch.yml'),
    [
      ...[
        '- insert:',
        '    - id: native-goal-fixture',
        '      name: ' + JSON.stringify(fixture.replaceAll('\\', '/')),
      ],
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
      '        apiKeyEnv: RH24_QA_MODEL',
      '        api: openai-completions',
      '        baseURL: http://127.0.0.1:' + server.address().port + '/v1',
      '        models:',
      '          - id: "' + model + '"',
      '            name: LocalFlash',
      '            contextWindow: 131072',
      '            maxTokens: 4096',
      '            input: [text]',
      '            reasoningEfforts: false',
      '          - id: "qa-reasoning"',
      '            name: LocalReasoning',
      '            contextWindow: 131072',
      '            maxTokens: 4096',
      '            input: [text]',
      '            reasoningEfforts: {low: low, high: high}',
      '- id: agent-default-model',
      '  config:',
      '    provider: loop',
      '    model: "' + model + '"',
      '- id: session-title-llm',
      '  disabled: true',
      ...(desktop ? ['- id: remote-config', '  disabled: true'] : []),
      '',
    ].join('\n'),
  );
  {
    // Only the isolated test Host has this plugin. Create a paused goal on
    // a fresh session through DSH itself, without injecting chat commands.
    fs.writeFileSync(
      fixture,
      [
        "exports.name = 'native-goal-fixture';",
        "exports.inject = ['goals', 'subagents', 'sessionController', 'agents'];",
        'exports.apply = ctx => {',
        ...(duplex
          ? [
              // Test-only Desktop client. IPC is restricted to this isolated Host;
              // no test endpoints or content are added to the shipped plugin.
              "ctx.on('session/event', (session, event) => {",
              "  if (event.type !== 'user/message' || session.header.cwd !== " +
                JSON.stringify(cwd) +
                ') return;',
              '  const tag = event.data.content[0]?.text;',
              "  if (/^RH24-QA-[ABDE]$/.test(tag)) process.send({ type:'native-observed', sid:session.id, tag });",
              '});',
              "process.on('message', async msg => {",
              "  if (msg.type !== 'rh31-test-prompt') return;",
              '  const agent = ctx.agents.get(msg.sid);',
              '  if (!agent || agent.session.header.cwd !== ' +
                JSON.stringify(cwd) +
                ") throw Error('wrong test session');",
              "  const result = await ctx.sessionController.prompt({sessionId:msg.sid, requestId:require('node:crypto').randomUUID(), mode:'queue', content:[{type:'text',text:'RH24-QA-D'}]},new AbortController().signal);",
              "  if (!result.accepted) throw Error('native admission failed');",
              '});',
            ]
          : []),
        "ctx.on('agent/created', ({agent}) => {",
        '  if (agent.session.header.cwd !== ' +
          JSON.stringify(cwd) +
          ' || agent.session.header.parentSession || ctx.goals.get(agent)) return;',
        "  const goal = ctx.goals.create(agent, { objective: 'RH24 isolated goal', maxGoalRounds: 4 });",
        '  ctx.goals.pause(agent, { id: goal.id, revision: goal.revision });',
        '});',
        ...[
          "ctx.on('goal/changed', ({agent, change}) => {",
          "  if (change.operation !== 'clear' || agent.session.header.parentSession) return;",
          '  setImmediate(async () => {',
          '    try {',
          '      const run = await ctx.subagents.startActivation({',
          "        provider: 'spawn', label: 'RH24-private-child-label', delivery: 'caller',",
          "        prompt: [{ type: 'text', text: 'RH24-private-child' }],",
          '        parent: agent, signal: AbortSignal.timeout(12000),',
          '      });',
          '      try { await run.result; } finally { await run.dispose(); }',
          '    } catch (error) { console.error(error); }',
          '  });',
          '});',
        ],
        '};',
      ].join('\n'),
      { flag: 'wx' },
    );
  }
  const original = fs.readFileSync(join(profile, 'cordis.patch.yml'), 'utf8');
  if (mixed) {
    fs.mkdirSync(webDir);
    fs.writeFileSync(
      join(webDir, 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-web',
        private: true,
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
      }),
    );
    // Same disposable provider, no Desktop fixture in the Web process.
    fs.writeFileSync(
      join(webDir, 'cordis.patch.yml'),
      original.slice(original.indexOf('- id: llm-pi-ai')),
    );
  }
  rust = spawn(runner, [cwd, profile, ...(mixed ? ['--mixed'] : duplex ? ['--duplex'] : [])], {
    env,
    cwd,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exit = once(rust, 'exit');
  let boots = 0,
    sid;
  for await (const line of createInterface({ input: rust.stdout })) {
    if (line.startsWith('ORIGIN ')) {
      assert(proof);
      proof.record(JSON.parse(line.slice(7)));
    } else if (line === 'BOOT') {
      assert(!child && boots++ < 2);
      assert(fs.existsSync(join(profile, 'chamber-remote', 'host.cjs')));
      const old = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).host;
      if (mixed && !web) await bootWeb();
      boot();
      await until(
        () => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).host !== old,
      );
      rust.stdin.write('ok\n');
    } else if (line === 'WEB STOP') {
      await stopWeb();
      rust.stdin.write('ok\n');
    } else if (line === 'STOP') {
      await stop();
      rust.stdin.write('ok\n');
    } else if (line.startsWith('NATIVE ')) {
      assert(duplex && child.connected);
      child.send({ type: 'rh31-test-prompt', sid: line.slice(7) });
      rust.stdin.write('ok\n');
    } else if (line.startsWith('GOAL ')) {
      sid = line.slice(5);
      checkingGoal = true;
      if (duplex) {
        assert.deepEqual(
          observed,
          ['A', 'B', 'D', 'E'].map((tag) => [sid, 'RH24-QA-' + tag]),
        );
        assert(markers.at(-1).includes('RH24-QA-D'));
        console.log(
          'PASS Desktop observed four native user events on the same session, no duplicates',
        );
      }
      assert.deepEqual(
        markers.map((m) => m.at(-1)),
        [
          'RH24-QA-A',
          'RH24-QA-B',
          ...(proof ? ['RH24-QA-B'] : []),
          ...(duplex ? ['RH24-QA-D', 'RH24-QA-E'] : []),
        ],
      );
      assert(markers.at(-1).includes('RH24-QA-A'));
      proof?.verify(sid);
      rust.stdin.write('ok\n');
    } else console.log(line);
  }
  const [code] = await exit;
  assert.equal(code, 0);
  assert(boots === 2 && !child);
  if (mixed) {
    const id = observed[0][0];
    assert.deepEqual(observed, [
      [id, 'RH24-QA-A'],
      [id, 'RH24-QA-E'],
    ]);
    assert.deepEqual(
      markers.map((m) => m.at(-1)),
      ['A', 'B', 'D', 'E'].map((v) => 'RH24-QA-' + v),
    );
    assert(!fs.existsSync(join(webDir, 'chamber-remote', 'host.cjs')));
  } else assert(sid && childRequest);
  assert.equal(fs.readFileSync(join(profile, 'cordis.patch.yml'), 'utf8'), original);
  assert(!fs.existsSync(join(profile, 'chamber-remote', 'host.cjs')));
  console.log('PASS DSH retained context and private profile uninstall');
}
main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (rust && rust.exitCode === null) rust.kill();
    await stop();
    await stopWeb();
    server.close();
  });
