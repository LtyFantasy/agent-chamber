/** Native protocol fixture. Real hook subprocess and local pipes, no
 * desktop installation, user profile, network model or account required. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { listenHooks } = require('../dist/claude/wire');
const { post } = require('../dist/claude/native');

const hosts = { skip: !['linux', 'win32', 'darwin'].includes(process.platform), timeout: 15000 };
function inbox(t) {
  if (process.platform === 'win32') return '\\\\.\\pipe\\LOCAL\\cc-msg-' + randomUUID();
  const root = mkdtempSync('/tmp/rh-inbox-');
  const name = process.platform === 'darwin' ? 'CLAUDE_CODE_TMPDIR' : 'XDG_RUNTIME_DIR';
  const old = process.env[name];
  process.env[name] = root;
  require('node:fs').mkdirSync(join(root, 'cc-socks'), { mode: 0o700 });
  t.after(() => {
    if (old) process.env[name] = old;
    else delete process.env[name];
    rmSync(root, { recursive: true, force: true });
  });
  return join(root, 'cc-socks', process.pid + '.sock');
}

test(
  'RH-21 hook subprocess only discloses allowlisted fields and can answer one native prompt',
  hosts,
  async (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'rh14-wire-'));
    const input = {
      session_id: randomUUID(),
      prompt_id: randomUUID(),
      cwd: folder,
      transcript_path: join(folder, 'test.jsonl'),
      tool_name: 'Read',
      tool_input: { file_path: 'example' },
      tool_response: { content: 'unrelated output' },
      system_message: 'unrelated system context',
    };
    const pipe = inbox(t),
      token = randomUUID();
    const pending = new Set(),
      seen = [];
    const server = await listenHooks((event, call) => {
      seen.push(event);
      call.reply('allow');
      call.reply('deny');
    });
    t.after(() => {
      for (const child of pending) child.kill();
      server.close();
      rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    });
    const file = join(folder, 'connection.json');
    writeFileSync(file, JSON.stringify(server.ticket));
    async function launch(hook_event_name, fields = {}) {
      const child = spawn(
        process.execPath,
        [require.resolve('../dist/entry.js'), 'claude-hook', folder],
        {
          windowsHide: true,
          cwd: folder,
          env: {
            SystemRoot: process.env.SystemRoot,
            CLAUDE_CODE_MESSAGING_SOCKET: pipe,
            CLAUDE_CODE_MESSAGING_TOKEN: token,
          },
        },
      );
      pending.add(child);
      const done = once(child, 'close');
      let text = '',
        err = '';
      child.stdout.on('data', (b) => (text += b));
      child.stderr.on('data', (b) => (err += b));
      child.stdin.end(JSON.stringify({ ...input, hook_event_name, ...fields }));
      const [code] = await done;
      pending.delete(child);
      assert.equal(code, 0);
      assert.equal(err, '');
      return text;
    }
    assert.equal(
      await launch('MessageDisplay', { message_id: randomUUID(), index: 0, delta: 'line' }),
      '',
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0].input, undefined);
    assert.equal(seen[0].delta, 'line');
    assert.equal(seen[0].address, pipe);
    assert.equal(seen[0].token, token);
    assert.deepEqual(JSON.parse(await launch('PermissionRequest')), {
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    });
    assert.deepEqual(seen[1].input, input.tool_input);
    assert(!JSON.stringify(seen).includes('unrelated'));
    assert.equal(await launch('PermissionRequest', { agent_id: randomUUID() }), '');
    const id = randomUUID(),
      proof = randomUUID();
    const post = {
      tool_name: 'mcp__chamber__topic_controller_send_message',
      tool_use_id: 'tool1',
      tool_input: { content: 'PRIVATE' },
      tool_response: [
        {
          type: 'text',
          text: JSON.stringify({
            code: 200,
            data: { id, content: 'PRIVATE', notification: { proof } },
          }),
        },
      ],
    };
    assert.equal(await launch('PreToolUse', post), '');
    assert.equal(seen.at(-1).receipt, undefined);
    assert.equal(await launch('PostToolUse', post), '');
    assert.deepEqual(seen.at(-1).receipt, { messageId: id, proof });
    assert.equal(await launch('PostToolUse', { ...post, tool_name: 'Bash' }), '');
    assert.equal(seen.at(-1).receipt, undefined);
    assert.equal(await launch('PostToolUse', { ...post, agent_id: 'side' }), '');
    const child = {
      agent_id: 'a1',
      agent_transcript_path: 'PRIVATE',
      delta: 'PRIVATE',
      last_assistant_message: 'PRIVATE',
    };
    assert.equal(await launch('SubagentStart', child), '');
    assert.equal(seen.at(-1).child, 'a1');
    assert.equal(seen.at(-1).tool, undefined);
    assert.equal(await launch('SubagentStop', child), '');
    assert.equal(await launch('SubagentStart', { ...child, parent_agent_id: 'nested' }), '');
    assert.equal(JSON.stringify(seen).includes('PRIVATE'), false);
    writeFileSync(file, JSON.stringify({ ...server.ticket, secret: randomUUID() }));
    assert.equal(await launch('PermissionRequest'), '');
    assert.equal(seen.length, 7);
  },
);

test(
  'a final validity check precedes writing exactly one authenticated peer input',
  hosts,
  async (t) => {
    const pipe = inbox(t);
    const token = randomUUID(),
      text = '跨行\n保持文字',
      frames = [];
    const server = createServer((socket) => {
      let data = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => (data += chunk));
      socket.on('end', () => {
        frames.push(data);
        socket.end();
      });
    });
    t.after(() => server.close());
    server.listen(pipe);
    await once(server, 'listening');
    if (process.platform !== 'win32') require('node:fs').chmodSync(pipe, 0o600);
    for (const valid of [false, true]) {
      const connected = once(server, 'connection');
      const result = post(pipe, token, text, () => valid);
      const [socket] = await connected;
      const end = once(socket, 'end');
      assert.equal(await result, valid ? 'sent' : 'stale');
      await end;
    }
    assert.equal(frames[0], '');
    assert.deepEqual(
      frames[1]
        .trimEnd()
        .split('\n')
        .map((x) => JSON.parse(x)),
      [
        { type: 'auth', token },
        { type: 'user', message: { role: 'user', content: text } },
      ],
    );
  },
);
