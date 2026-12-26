/**
 * RH-01 独立验证。内层工作区执行 node scripts/codex-live-probe.mjs。
 * 默认只查本机共享服务是否可达及加载数量，不读正文、不恢复或控制任何会话。
 * --self-test 在临时 CODEX_HOME 启动独立服务和两个协议客户端，无需登录。
 * --tui 在交互终端用真实 CLI 代替第一端。该模式显式指定共享服务，不代表 Desktop。
 * 可通过 RH_CODEX_BIN 选择 CLI。只借用已安装的 ws，不加载任何圆桌业务代码。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const WebSocket = createRequire(new URL('../packages/roundtable-runner/package.json', import.meta.url))('ws');
const bin = process.env.RH_CODEX_BIN || 'codex';
const input = (text) => [{ type: 'text', text }];

async function until(check, label, ms = 12000) {
  const limit = Date.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await delay(40);
  } while (Date.now() < limit);
  throw new Error('Timed out waiting for ' + label);
}

// proxy 转发原始字节，必须先走 WebSocket Upgrade。连接失败时禁止回退到新服务。
async function connect(options, capabilities = {}) {
  const proxy = spawn(bin, ['app-server', 'proxy'], { ...options, stdio: ['pipe', 'pipe', 'ignore'] });
  const pipe = Duplex.from({ readable: proxy.stdout, writable: proxy.stdin });
  const socket = new WebSocket('ws://localhost/', {
    createConnection: () => pipe, handshakeTimeout: 5000, maxPayload: 16 << 20,
  });
  const events = [];
  let seq = 0;
  let failure;
  function fail(error) { failure ??= error; }
  const close = () => {
    socket.terminate();
    pipe.destroy();
    if (proxy.exitCode === null) proxy.kill();
  };
  proxy.on('error', fail);
  pipe.on('error', fail);
  socket.on('error', fail);
  socket.on('close', () => fail(new Error('App Server proxy disconnected')));
  socket.on('message', (data) => {
    try { events.push(JSON.parse(data.toString())); } catch (error) { fail(error); }
  });
  const send = (body) => socket.send(JSON.stringify(body));
  const find = (predicate) => {
    if (failure) throw failure;
    return events.find(predicate);
  };
  async function request(method, params) {
    const id = ++seq;
    send({ id, method, params });
    // 服务端审批也携带 id，不能当作普通 RPC 的响应。
    return until(() => find((e) => !e.method && e.id === id), method);
  }
  async function rpc(method, params) {
    const reply = await request(method, params);
    if (reply.error) throw new Error(method + ' failed (' + reply.error.code + ')');
    return reply.result;
  }
  try {
    await once(socket, 'open');
    await rpc('initialize', { clientInfo: { name: 'chamber_rh_probe', version: '1' }, capabilities });
    send({ method: 'initialized' });
    return { rpc, request, close, find, events };
  } catch (error) {
    close();
    throw failure ?? error;
  }
}

// 只模拟 Responses 流。按测试节奏放行后续增量，用第二次请求的真实输入判断插话是否生效。
function fixtureModel({ inputTokens = 10 } = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const title = Boolean(body.text?.format?.schema?.properties?.title);
    const id = randomUUID();
    const item = { id, type: 'message', role: 'assistant', content: [], phase: 'final_answer' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    emit('response.created', { response: { id, status: 'in_progress', object: 'response' } });
    emit('response.output_item.added', { item, output_index: 0 });
    emit('response.content_part.added', { item_id: id, output_index: 0, content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] } });
    let text = '';
    function delta(value) {
      text += value;
      emit('response.output_text.delta', { item_id: id, output_index: 0, content_index: 0, delta: value });
    }
    function finish() {
      emit('response.output_item.done', { output_index: 0,
        item: { ...item, content: [{ type: 'output_text', text, annotations: [] }] } });
      emit('response.completed', { response: { id, status: 'completed', object: 'response', output: [],
        usage: { input_tokens: inputTokens, output_tokens: 5, total_tokens: inputTokens + 5 } } });
      res.end();
    }
    // CLI 可能另外生成临时标题，不能当作第二个执行者。
    if (title) {
      delta('{"title":"RH isolated test"}');
      finish();
    } else {
      // 仅供隔离审批用例。模拟请求一条需审批的无副作用命令，测试端只能拒绝。
      const ask = () => {
        const exec = body.tools?.some(t=>t.name==='exec_command');
        const fn = { type: 'function_call', name: exec?'exec_command':'shell_command', call_id: randomUUID(),
          arguments: JSON.stringify({ [exec?'cmd':'command']: 'echo chamber_test', sandbox_permissions: 'require_escalated',
            justification: 'Chamber isolated approval test' }) };
        emit('response.output_item.added', { item: fn, output_index: 1 });
        emit('response.output_item.done', { item: fn, output_index: 1 });
        finish();
      };
      // RH-22 tests use the same real App Server with only this loopback Responses fixture.
      const tool = (name, args, namespace) => {
        const fn = { type: 'function_call', name, namespace, call_id: randomUUID(), arguments: JSON.stringify(args) };
        emit('response.output_item.added', { item: fn, output_index: 1 });
        emit('response.output_item.done', { item: fn, output_index: 1 });
        finish();
      };
      // Only the disposable RH collaboration harness registers this local MCP server.
      const postTopic = (args) => {
        const grouped=body.tools.find(t=>t.name==='mcp__chamber'&&t.type==='namespace');
        tool(grouped ? 'topic_controller_send_message' : 'mcp__chamber__topic_controller_send_message', args, grouped?.name);
      };
      // 仅在隔离商店换代回归中发固定的无副作用算式，必须由真实 code-mode-host 执行。
      const calculate = () => {
        assert.ok(body.tools.some(t => t.type === 'custom' && t.name === 'exec'));
        const fn = { type: 'custom_tool_call', name: 'exec', input: 'text(319+23)',
          call_id: randomUUID(), id: randomUUID() };
        emit('response.output_item.added', { item: fn, output_index: 1 });
        emit('response.output_item.done', { item: fn, output_index: 1 });
        finish();
      };
      calls.push({ delta, finish, ask, postTopic, calculate, tool, tools: body.tools, input: JSON.stringify(body.input) });
      delta('stream ' + calls.length + '\n\n');
    }
  });
  return { calls, server };
}

function isolatedEnv(home) {
  const keep = /^(path|systemroot|windir|pathext|systemdrive|comspec|programfiles(\(x86\))?|username|os|term|lang|processor_architecture)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.test(key)));
  for (const name of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME', 'TEMP', 'TMP', 'TMPDIR']) env[name] = home;
  return { ...env, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' };
}

async function selfTest(useTerminal) {
  if (useTerminal && !process.stdin.isTTY) throw new Error('--tui requires an interactive terminal');
  const baseDir = await realpath(tmpdir());
  const home = await mkdtemp(join(baseDir, 'rh-'));
  const cwd = join(home, 'project');
  const opts = { env: isolatedEnv(home), cwd, windowsHide: true };
  const { calls, server } = fixtureModel();
  const children = [];
  const clients = [];
  const receipts = [];
  const start = (args, stdio) => {
    const child = spawn(bin, args, { ...opts, stdio });
    children.push(child);
    return child;
  };
  async function attach() {
    const client = await connect(opts);
    clients.push(client);
    return client;
  }
  try {
    await mkdir(cwd);
    await mkdir(join(cwd, '.git'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/v1';
    await writeFile(join(home, 'config.toml'), [
      'model = "gpt-5.4"', 'model_provider = "fixture"', 'check_for_update_on_startup = false',
      'sandbox_mode = "read-only"', 'approval_policy = "on-request"', '[analytics]', 'enabled = false',
      '[model_providers.fixture]', 'name = "fixture"', 'wire_api = "responses"', 'base_url = "' + base + '"',
      'request_max_retries = 0', 'stream_max_retries = 0', '[projects.' + JSON.stringify(cwd) + ']', 'trust_level = "trusted"',
    ].join('\n'));
    // 不安装或替换系统后台服务。只监听隔离目录中的默认本地套接字。
    const service = start(['app-server', '--listen', 'unix://'], 'ignore');
    const controlDir = join(home, 'app-server-control');
    let error;
    service.on('error', (e) => { error = e; });
    await until(() => {
      if (error) throw error;
      if (service.exitCode !== null) throw new Error('Local app-server exited before listening');
      // Windows 不能对正在使用的 AF_UNIX 套接字做 lstat。列目录后由代理握手确认。
      return readdir(controlDir).then((files) => files.includes('app-server-control.sock')).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
    }, 'local app-server');
    let first;
    const nonce = randomUUID();
    if (useTerminal) {
      const ui = start(['--remote', 'unix://', 'RH start ' + nonce], 'inherit');
      ui.on('error', (e) => { error = e; });
    } else {
      first = await attach();
      const { thread } = await first.rpc('thread/start', { cwd, sandbox: 'read-only', modelProvider: 'fixture' });
      await first.rpc('turn/start', { threadId: thread.id, input: input('RH start ' + nonce) });
    }
    await until(() => { if (error) throw error; return calls.length; }, 'first client', 20000);
    assert.ok(calls[0].input.includes(nonce));
    const second = await attach();
    const list = await second.rpc('thread/loaded/list', {});
    let threadId;
    for (const id of list.data) {
      const reply = await second.request('thread/read', { threadId: id, includeTurns: true });
      if (JSON.stringify(reply.result?.thread?.turns ?? []).includes(nonce)) {
        assert.equal(threadId, undefined, 'duplicate original thread');
        threadId = id;
      }
    }
    assert.ok(threadId, 'active test thread not found');
    const resume = async (client) => (await client.rpc('thread/resume', { threadId })).thread;
    const current = await resume(second);
    assert.equal(current.status.type, 'active');
    const turnId = current.turns.at(-1).id;
    const saw = (client, method, match) => until(() => client.find((event) =>
      event.method === method && event.params?.threadId === threadId && match(event.params)), method);
    calls[0].delta('joined live\n\n');
    for (const client of [first, second].filter(Boolean)) {
      await saw(client, 'item/agentMessage/delta', (p) => p.delta.includes('joined live'));
    }
    receipts.push('late join and live stream');
    const steer = await second.rpc('turn/steer', { threadId, expectedTurnId: turnId, input: input('RH-STEER') });
    assert.equal(steer.turnId, turnId);
    calls[0].finish();
    await until(() => calls[1], 'steered input');
    assert.ok(calls[1].input.includes('RH-STEER'));
    calls[1].finish();
    for (const client of [first, second].filter(Boolean)) {
      await saw(client, 'turn/completed', (p) => p.turn.id === turnId && p.turn.status === 'completed');
    }
    receipts.push('steer reached original turn');
    const { turn } = await second.rpc('turn/start', { threadId, input: input('RH-NEXT') });
    await until(() => calls[2], 'next turn');
    const stale = await second.request('turn/steer', { threadId, expectedTurnId: turnId, input: input('RH-STALE') });
    assert.ok(stale.error, 'stale steering was accepted');
    receipts.push('stale turn rejected');
    second.close();
    const third = await attach();
    const after = await resume(third);
    assert.equal(after.turns.at(-1).id, turn.id);
    assert.equal(calls.length, 3);
    await third.rpc('turn/interrupt', { threadId, turnId: turn.id });
    for (const client of [first, third].filter(Boolean)) {
      await saw(client, 'turn/completed', (p) => p.turn.id === turn.id && p.turn.status === 'interrupted');
    }
    receipts.push('rejoin and interrupt');
    if (useTerminal) await delay(700);
    return { firstClient: useTerminal ? 'TUI (check visible output separately)' : 'RPC', receipts };
  } finally {
    for (const client of clients) client.close();
    server.closeAllConnections();
    server.close();
    for (const child of children.reverse()) {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    }
    assert.equal(dirname(home), baseDir);
    assert.equal(await realpath(home), home);
    await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--self-test', '--tui'].includes(args[0])) {
    console.log(JSON.stringify(await selfTest(args[0] === '--tui')));
    return;
  }
  if (args.length) throw new Error('usage: codex-live-probe.mjs [--self-test | --tui]');
  const client = await connect({ windowsHide: true }).catch((error) => {
    if (error.code === 'ENOENT') throw new Error('Codex CLI not found. Check PATH or RH_CODEX_BIN.');
    throw new Error('Cannot reach a shared Codex server. Check codex app-server daemon version. ' + error.message);
  });
  try {
    const page = await client.rpc('thread/loaded/list', { limit: 100 });
    console.log(JSON.stringify({ sharedServer: true, loadedOnPage: page.data.length, hasMore: !!page.nextCursor }));
  } finally {
    client.close();
  }
}

// 共用临时模型与隔离环境时，导入模块不能触碰本机默认服务。
export { connect, fixtureModel, isolatedEnv, until };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((error) => {
  console.error('Codex probe:', error.message);
  process.exitCode = 1;
});
