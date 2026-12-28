/**
 * Isolated process fixture and loopback model only. All adapter operations
 * run in Rust. RH_KIMI_MODE=desktop RH_KIMI_BIN=<absolute Kimi Code path>
 * cargo test --test kimi native_loopback -- --ignored --nocapture
 * Web uses RH_KIMI_MODE=web and a verified 2.10.x CLI binary.
 */
const { createInterface } = require('node:readline');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const { createServer } = require('node:http');
const { join, resolve, isAbsolute } = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { once } = require('node:events');

const [home, mode, bin] = process.argv.slice(2);
assert(
  isAbsolute(home) && isAbsolute(bin) && /^rh24-kimi-/.test(require('node:path').basename(home)),
);
assert.deepEqual(fs.readdirSync(home), ['project']);
assert(['desktop', 'web'].includes(mode));
const desktop = mode === 'desktop';
const profile = join(home, '.kimi-code');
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
for (const dir of [profile, env.TEMP, env.APPDATA, env.LOCALAPPDATA])
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
if (desktop)
  for (const name of ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music'])
    fs.mkdirSync(join(home, name));
assert.equal(homedir(), home);
process.chdir(home);
if (!desktop) {
  fs.mkdirSync(join(profile, 'bin'));

  const dest = join(profile, 'bin', process.platform === 'win32' ? 'kimi.exe' : 'kimi');
  fs.copyFileSync(bin, dest, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(dest, 0o700);
}

let child, origin, token;
const calls = [];
let checkingGoal = false;
const childMarker = 'RH22-private-child';
const rootPrompt = 'RH22-START-AGENT';
let requested = false,
  finishChild = false;
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    let raw = '';
    for await (const data of req) raw += data;
    const input = JSON.parse(raw);
    const messages = JSON.stringify(input.messages);
    const markers = messages.match(/(?:OK-)?RH20-[AB]/g) ?? [];
    const child = requested && messages.includes(childMarker) && !messages.includes(rootPrompt);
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
    if (!requested && messages.includes(rootPrompt) && input.tools?.length) {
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

async function api(path, body) {
  const res = await fetch(origin + '/api/v1/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
    body: body ? JSON.stringify(body) : undefined,
  });
  assert(res.ok);
  const json = await res.json();
  assert.equal(json.code, 0);
  return json.data;
}
async function start() {
  assert(!child);
  const args = desktop
    ? [
        '--user-data-dir=' + join(home, 'ui'),
        '--disable-background-networking',
        '--password-store=basic',
        '--use-mock-keychain',
        '--proxy-server=127.0.0.1:1',
      ]
    : ['web', '--no-open', '--host', '127.0.0.1', '--port', String(await freePort())];
  child = cp.spawn(bin, args, { cwd: home, env: process.env, stdio: 'ignore', windowsHide: true });
  await once(child, 'spawn');
  const dir = join(profile, 'server', 'instances');
  return until(async () => {
    assert.equal(child.exitCode, null, 'fixture Kimi exited');
    try {
      const reg = fs
        .readdirSync(dir)
        .filter((s) => s.endsWith('.json'))
        .map((s) => JSON.parse(fs.readFileSync(join(dir, s), 'utf8')))
        .find((s) => s.pid === child.pid);
      if (reg && reg.host === '127.0.0.1' && Number.isInteger(reg.port)) {
        token = fs.readFileSync(join(profile, 'server.token'), 'utf8').trim();
        origin = 'http://127.0.0.1:' + reg.port;
        const m = await api('meta');
        assert.equal(resolve(m.home_dir), profile);
        assert.equal(m.product, desktop ? 'kimi-code-desktop' : 'kimi-code-cli');
        assert.match(m.server_version, desktop ? /^2\.(10\.\d+|11\.[01])$/ : /^2\.10\.\d+$/);
        return { version: m.server_version };
      }
    } catch {
      return;
    }
  }, 'isolated KAP registration');
}
async function freePort() {
  const s = createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const p = s.address().port;
  s.close();
  await once(s, 'close');
  return p;
}
async function perform({ op, id }) {
  if (op === 'start') return start();
  if (op === 'stop') {
    await stop(child);
    child = undefined;
    return {};
  }
  if (op === 'trace') return { calls };
  if (op === 'seed') {
    const native = await api('sessions', {
      workspace_root: join(home, 'project'),
      agent_config: { model: 'flash' },
    });
    const route = 'sessions/' + native.id;
    await api(route + '/prompts', {
      prompt_id: randomUUID(),
      content: [{ type: 'text', text: 'RH20-A' }],
    });
    await until(async () => {
      const page = await api(route + '/agents/main/turns?page_size=1');
      return page.turns.at(-1)?.status === 'ended' && (await api(route)).activity === 'idle';
    }, 'native seed');
    return { id: native.id };
  }
  if (op === 'finish') {
    finishChild = true;
    return {};
  }
  if (op === 'normal' || op === 'slow') {
    checkingGoal = op === 'slow';
    return {};
  }
  assert.match(id, /^session_[0-9a-f-]{36}$/);
  const route = 'sessions/' + id;
  if (op === 'goal') {
    checkingGoal = true;
    await api(route + '/profile', { agent_config: { goal_objective: 'RH24 isolated goal' } });
    return {};
  }
  if (op === 'approve-child') {
    const inbox = await api(route + '/interactions');
    assert.equal(inbox.items.length, 1);
    const item = inbox.items[0];
    assert.equal(item.agent_id, 'main');
    assert.equal(item.session_id, id);
    assert.equal(item.kind, 'approval');
    assert.equal(item.request.tool_name, 'Agent');
    assert.equal(item.tool_call_id, 'call_rh22agent');
    return { request: item.interaction_id };
  }
  if (op === 'media') {
    async function upload(name, mime, body) {
      const form = new FormData();
      form.set('file', new Blob([body], { type: mime }), name);
      const res = await fetch(origin + '/api/v1/files', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token },
        redirect: 'error',
        body: form,
      });
      assert(res.ok);
      const response = await res.json();
      assert.equal(response.code, 0);
      return response.data;
    }
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const note = await upload('native.txt', 'text/plain', Buffer.from('native body'));
    const picture = await upload('native.png', 'image/png', png);
    await api(route + '/prompts', {
      prompt_id: randomUUID(),
      content: [
        { type: 'text', text: 'native test [link](note.txt#L7)' },
        {
          type: 'file',
          file_id: note.id,
          name: note.name,
          media_type: note.media_type,
          size: note.size,
        },
        { type: 'image', name: picture.name, source: { kind: 'file', file_id: picture.id } },
      ],
    });
    return {};
  }
  if (op === 'history') {
    const turn = (await api(route + '/agents/main/turns?page_size=1')).turns.at(-1);
    return {
      title: (await api(route)).title,
      items: turn.items
        .filter((i) => ['user_message', 'assistant_message'].includes(i.type))
        .map((i) => [turn.turn_id + ':' + i.item_id, i.text]),
    };
  }
  throw Error('Unsupported fixture operation');
}
async function smoke() {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  fs.writeFileSync(
    join(profile, 'config.toml'),
    [
      'telemetry = false',
      'default_model = "flash"',
      ...['flash', 'another'].flatMap((alias) => [
        '[models.' + alias + ']',
        'provider = "loop"',
        'protocol = "openai"',
        'model = "deepseek-v4.1-flash"',
        'max_context_size = 131072',
        'max_output_size = 4096',
        'support_efforts = ["off", "high"]',
        'off_effort = "none"',
        'capabilities = ["image_in"]',
      ]),
      '[providers.loop]',
      'type = "openai_legacy"',
      'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
      'api_key = "fixture"',
      '',
    ].join('\n'),
    { flag: 'wx', mode: 0o600 },
  );

  for await (const line of createInterface({ input: process.stdin })) {
    const q = JSON.parse(line);
    if (q.op === 'quit') break;
    const reply = await perform(q);
    process.stdout.write(JSON.stringify(reply) + '\n');
  }
}
smoke()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    finishChild = true;
    await stop(child);
    server.closeAllConnections();
    server.close();
  });
