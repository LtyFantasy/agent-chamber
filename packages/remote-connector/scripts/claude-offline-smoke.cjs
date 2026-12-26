/**
 * RH-20. Run after build in a separate process with RH_CLAUDE_BIN pointing
 * to the installed native executable and RH_CLAUDE_SCRATCH to a disposable
 * parent directory. Each run creates its own blank project, HOME, hook
 * registration and synthetic model. No user profile or API key is needed.
 * Keep the scratch directory for inspection until Claude's test daemon exits.
 */
'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { execFile } = require('node:child_process');
const { randomUUID, randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { join } = path;
const win = process.platform === 'win32';
assert(path.isAbsolute(process.env.RH_CLAUDE_SCRATCH));
assert(path.isAbsolute(process.env.RH_CLAUDE_BIN));
const base = fs.realpathSync.native(process.env.RH_CLAUDE_SCRATCH);
const binary = fs.realpathSync.native(process.env.RH_CLAUDE_BIN);
const work = fs.mkdtempSync(join(base, 'rh20-'));
const home = join(work, 'home'),
  config = join(home, '.claude'),
  project = join(work, 'project'),
  temp = join(work, 'tmp');
const bin = join(home, '.local', 'bin', win ? 'claude.exe' : 'claude');
const sid = randomUUID();
// --topic-proof adds a single direct call in the second turn, in this temporary HOME only.
const proof = require('./topic-proof-fixture.cjs').topicProof();
const nativeTools = process.argv.includes('--native-tools');
assert(!(proof && nativeTools));
const marker = 'RH22-private-' + randomUUID();
let childRequested = false;
const childStates = [];
function env() {
  const keep = [
    'PATH',
    'Path',
    'SystemRoot',
    'SYSTEMROOT',
    'USER',
    'USERNAME',
    'SHELL',
    'COMSPEC',
    'ComSpec',
    'WINDIR',
    'PATHEXT',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'TERM',
  ];
  const e = Object.fromEntries(Object.entries(process.env).filter(([k]) => keep.includes(k)));
  return {
    ...e,
    ...((proof || nativeTools) && { ENABLE_TOOL_SEARCH: 'false' }),
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, 'local'),
    APPDATA: join(home, 'roaming'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    TMP: temp,
    TMPDIR: temp,
    TEMP: temp,
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_INSTALLATION_CHECKS: '1',
    DISABLE_BUG_COMMAND: '1',
    DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1',
    ANTHROPIC_AUTH_TOKEN: 'qa-local-only',
    ANTHROPIC_MODEL: 'claude-sonnet-4-6',
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    NO_PROXY: 'localhost,127.0.0.1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    HTTP_PROXY: 'http://127.0.0.1:1',
  };
}
for (const d of [
  config,
  project,
  temp,
  path.dirname(bin),
  join(home, 'local'),
  join(home, 'roaming'),
])
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
fs.copyFileSync(binary, bin, fs.constants.COPYFILE_EXCL);
fs.chmodSync(bin, 0o700);
// Only the fresh, empty project is trusted in this synthetic profile.
const profile = {
  hasCompletedOnboarding: true,
  theme: 'dark',
  numStartups: 1,
  ...(proof && { mcpServers: { chamber: { type: 'stdio', ...proof.config } } }),
  projects: {
    [project.replaceAll('\\', '/')]: {
      hasTrustDialogAccepted: true,
      hasCompletedProjectOnboarding: true,
    },
  },
};
fs.writeFileSync(join(home, '.claude.json'), JSON.stringify(profile), { mode: 0o600 });
fs.writeFileSync(
  join(config, 'settings.json'),
  JSON.stringify({
    alwaysThinkingEnabled: false,
    ...(proof && { permissions: { allow: [proof.tool] } }),
    ...(nativeTools && { permissions: { allow: ['Agent'] } }),
  }),
  {
    mode: 0o600,
  },
);
const safeEnv = env();
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, safeEnv);
process.chdir(project);
assert.equal(os.homedir(), home);
const { ClaudeAdapter } = require('../dist/claude/adapter');
const native = require('../dist/claude/native');
const { workspaceGrants } = require('../dist/pairing');
const { Journal } = require('../dist/journal');
const { updateSchema, needsAccessConfirmation } = require('@agent-chamber/remote-protocol');
const requests = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const data = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  const json = (o) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(o));
  };
  if (req.url.includes('count_tokens')) return json({ input_tokens: 100 });
  if (!req.url.startsWith('/v1/messages')) return json({ data: [] });
  const content = JSON.stringify(data.messages ?? []);
  const live = !!(data.stream && data.tools?.length);
  const second = content.includes('RH20-SECOND');
  if (live)
    requests.push({
      second,
      prior: content.includes('RH20-FIRST') && content.includes('RH20-NATIVE-ONE'),
    });
  const child = nativeTools && !second && content.includes(marker);
  const text = child ? marker + ' result' : second ? 'RH20-NATIVE-TWO' : 'RH20-NATIVE-ONE';
  const msg = {
    id: 'msg_' + randomUUID(),
    model: data.model,
    type: 'message',
    role: 'assistant',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 111, output_tokens: 0 },
  };
  if (!data.stream)
    return json({ ...msg, content: [{ type: 'text', text }], stop_reason: 'end_turn' });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ev = (type, o) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...o }) + '\n\n');
  ev('message_start', { message: msg });
  let call = live && second && proof?.request(data.tools);
  if (nativeTools && live && second && !childRequested) {
    childRequested = true;
    call = {
      name: 'Agent',
      arguments: JSON.stringify({
        description: 'Isolated smoke',
        prompt: marker,
        subagent_type: 'general-purpose',
      }),
    };
  }
  if (call) {
    ev('content_block_start', {
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_rh21fixture', name: call.name, input: {} },
    });
    ev('content_block_delta', {
      index: 0,
      delta: { type: 'input_json_delta', partial_json: call.arguments },
    });
    ev('content_block_stop', { index: 0 });
    ev('message_delta', {
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 20 },
    });
    ev('message_stop', {});
    return res.end();
  }
  // Claude may dispatch the task asynchronously. Keep this parent turn live
  // until the local child's real Stop hook arrives instead of racing the
  // parent's Stop, which intentionally clears this turn's ephemeral counts.
  if (nativeTools && live && second && childRequested)
    for (let i = 0; i < 80 && !childStates.some((s) => s.running === 0); i++) await sleep(80);
  ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
  ev('content_block_stop', { index: 0 });
  ev('message_delta', {
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 12 },
  });
  ev('message_stop', {});
  res.end();
});
function run(args) {
  return new Promise((resolve, reject) => {
    const task = execFile(
      bin,
      args,
      { cwd: project, env: process.env, windowsHide: true, timeout: 36000 },
      (err, out, diag) => {
        if (err) {
          console.log('cli failure', err.code, (diag || out).slice(0, 190));
          reject(Error('native invocation failed'));
        } else resolve(out);
      },
    );
    task.stdin.end();
  });
}
async function main() {
  assert.equal(native.cliPath(), bin);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:' + server.address().port;
  console.log('isolated', path.basename(work), (await run(['--version'])).trim());
  let a,
    j,
    session,
    attempt = false,
    updates = [];
  try {
    const answer = await run([
      '-p',
      'RH20-FIRST',
      '--model',
      'claude-sonnet-4-6',
      '--session-id',
      sid,
    ]);
    assert(answer.includes('RH20-NATIVE-ONE'));
    console.log('initial response', requests.length);
    assert(!(await native.agents(bin, project)).some((i) => i.sessionId === sid));
    j = new Journal(
      join(work, 'journal.sqlite'),
      randomUUID(),
      randomBytes(32).toString('base64'),
      true,
    );
    a = new ClaudeAdapter(
      workspaceGrants([project], 'claude-code'),
      j,
      () => console.log('disconnected'),
      undefined,
      (e) => console.log('event', e),
      undefined,
      proof?.record,
    );
    await a.start(async (u) => {
      if (u.session.nativeId !== sid) throw Error('unexpected session');
      updateSchema.parse(u);
      session = u.session;
      if (session.capabilities.native?.subagents)
        childStates.push(session.capabilities.native.subagents);
      updates.push(...u.messages);
    });
    await a.discover();
    assert(session);
    assert.equal(session.capabilities.claude, 'catalog');
    assert.equal(updates.length, 0);
    const target = () => {
      const { installationId, workspaceId, nativeId, runtimeId } = session;
      return { installationId, workspaceId, nativeId, runtimeId };
    };
    const cmd = (action, t = target()) =>
      a.execute({
        target: t,
        action,
        commandId: randomUUID(),
        expiresAt: new Date(Date.now() + 29000).toISOString(),
      });
    const old = target();
    assert.equal((await cmd({ kind: 'open' })).state, 'applied');
    assert(updates.some((m) => m.text.includes('RH20-NATIVE-ONE')));
    assert.equal(session.capabilities.claude, 'history');
    assert.equal(session.capabilities.resume, true);
    assert(!(await native.agents(bin, project)).some((i) => i.sessionId === sid));
    assert.equal(requests.length, 1);
    console.log('catalog and read-only history passed');
    if (nativeTools) {
      assert.equal(session.capabilities.native?.rename, true);
      const title = 'RH22 合成档案';
      assert.equal(
        (await cmd({ kind: 'rename', expectedTitle: session.title, title })).state,
        'applied',
      );
      assert.equal(session.title, title);
      const info = await require('@anthropic-ai/claude-agent-sdk').getSessionInfo(sid, {
        dir: project,
      });
      assert.equal(info.customTitle, title);
      assert.equal(requests.length, 1);
      console.log('native SDK rename confirmed before resume');
    }
    attempt = true;
    if (nativeTools) {
      // The default --bg auto mode requires a real classifier. Start the local
      // fixture from the CLI in manual mode with Agent explicitly allowed.
      // The production adapter must never override a resume's native settings.
      const { job } = await native.background(bin, project, { resume: sid, mode: 'manual' });
      assert.ok(job);
      for (let i = 0; i < 50 && session.capabilities.claude !== 'live'; i++) {
        await sleep(240);
        await a.discover();
      }
      assert.ok(
        (await native.agents(bin, project)).some(
          (row) => row.id === job && row.sessionId === sid && row.cwd === project,
        ),
      );
      console.log('native manual resume', session.capabilities.claude, session.phase);
    } else {
      const receipt = await cmd({ kind: 'open', resume: true });
      console.log(
        'resume',
        receipt.state,
        receipt.reason,
        session.capabilities.claude,
        session.phase,
      );
      assert.equal(receipt.state, 'applied');
      assert.equal(receipt.resumedRuntimeId, session.runtimeId);
    }
    assert.notEqual(session.runtimeId, old.runtimeId);
    assert.equal(session.capabilities.claude, 'live');
    assert.equal((await cmd({ kind: 'open', resume: true }, old)).state, 'rejected');
    for (let i = 0; i < 40 && session.phase !== 'idle'; i++) {
      await sleep(225);
      await a.discover();
    }
    assert.equal(session.phase, 'idle');
    const second = await cmd({
      kind: 'send',
      mode: 'auto',
      expectedTurnId: null,
      text: 'RH20-SECOND',
      ...(needsAccessConfirmation(session.capabilities.access)
        ? { confirmUnknownAccess: true }
        : {}),
    });
    console.log('send', second.state, second.reason);
    assert.equal(second.state, 'accepted');
    for (let i = 0; i < 55 && !updates.some((m) => m.text.includes('RH20-NATIVE-TWO')); i++) {
      await sleep(210);
      await a.discover();
    }
    assert(updates.some((m) => m.text.includes('RH20-NATIVE-TWO')));
    if (nativeTools) {
      assert.ok(childRequested);
      assert.ok(
        childStates.some((s) => s.dispatched === 1 && s.running === 1),
        'missing child start',
      );
      assert.ok(
        childStates.some((s) => s.dispatched === 1 && s.running === 0),
        'missing child finish',
      );
      await a.discover();
      assert.ok(!JSON.stringify(updates).includes(marker), 'child content escaped');
      // Verify the persisted projection too. A completed Agent may return
      // its final response a second time as a native task notification.
      const { candidates, readSlice, Timeline } = require('../dist/claude/history');
      const source = [...candidates(config)].find((f) => f.sid === sid);
      assert.ok(source);
      const transcript = readSlice(source.path, sid);
      const replay = new Timeline().consume(transcript.rows, project).messages;
      assert.ok(!JSON.stringify(replay).includes(marker), 'child replay escaped');
      console.log('native SubagentStart/Stop and private output isolation passed');
    } else assert.equal(requests.length, proof ? 3 : 2);
    proof?.verify(sid);
    assert(requests[1].second && requests[1].prior);
    console.log('PASS same native session, two turns, stale target refused');
  } finally {
    try {
      if (attempt) {
        const list = await native.agents(bin, project);
        for (const row of list) {
          if (
            row.kind === 'background' &&
            row.sessionId === sid &&
            row.cwd === project &&
            /^[a-f0-9]{8}$/i.test(row.id)
          ) {
            await run(['stop', row.id]);
            console.log('stopped isolated job');
          }
        }
      }
    } finally {
      if (a) await a.close();
      if (j) j.close();
    }
  }
}
main()
  .catch((e) => {
    console.error(e.stack);
    process.exitCode = 1;
  })
  .finally(() => {
    server.closeAllConnections();
    server.close();
  });
