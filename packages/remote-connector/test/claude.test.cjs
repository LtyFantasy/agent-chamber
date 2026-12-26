const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { parse } = require('jsonc-parser');
const { updateSchema } = require('@agent-chamber/remote-protocol');
const { Journal } = require('../dist/journal');
const {
  workspaceGrants,
  statePaths,
  dpapi,
  sameScope,
  pairedHarnesses,
  pairedStream,
} = require('../dist/pairing');
const { ClaudeAdapter } = require('../dist/claude/adapter');
const { ClaudeSession } = require('../dist/claude/session');
const {
  Timeline,
  candidates,
  readSlice,
  receiptReader,
  summarize,
  transcriptPath,
} = require('../dist/claude/history');
const { configureHooks, dropTicket, hooksCurrent } = require('../dist/claude/hooks');
const { instance, isPipe, runtimes } = require('../dist/claude/native');
const { readTicket } = require('../dist/claude/wire');

const ticket = () => ({ version: 1, address: randomUUID(), secret: randomUUID() });
const prompt = randomUUID();
const iso = new Date().toISOString();
function processInfo(pid) {
  if (process.platform === 'darwin')
    return { pidDomain: 'darwin', messagingSocketPath: '/tmp/cc-socks/' + pid + '.sock' };
  if (process.platform !== 'linux')
    return {
      procStart: 'nonce',
      messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-' + randomUUID(),
    };
  const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
  return {
    procStart: stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19],
    messagingSocketPath: '/tmp/cc-socks/' + pid + '.sock',
  };
}
const identity = processInfo(process.pid);
const address = identity.messagingSocketPath;
const token = randomUUID();
const active = (sid, cwd, extra = {}) => ({
  pid: process.pid,
  startedAt: Date.now(),
  ...identity,
  sessionId: sid,
  cwd,
  peerProtocol: 1,
  version: '2.1.355',
  entrypoint: 'cli',
  kind: 'interactive',
  status: 'busy',
  messagingSocketPath: address,
  ...extra,
});
function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'rh14-')));
  const cwd = join(home, 'project');
  const dir = join(home, 'projects', 'origin');
  const sid = randomUUID(),
    owner = randomUUID();
  const path = join(dir, sid + '.jsonl');
  for (const d of [cwd, dir, join(home, 'sessions')]) mkdirSync(d, { recursive: true });
  const config = join(home, 'settings.json');
  const folder = join(home, 'chamber-remote');
  const grant = workspaceGrants([cwd], 'claude-code')[0];
  const db = join(home, 'journal.sqlite');
  const key = randomBytes(32).toString('base64');
  let store = new Journal(db, owner, key, true);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  const row = (type, fields = {}) => ({
    uuid: randomUUID(),
    sessionId: sid,
    cwd,
    type,
    timestamp: iso,
    ...fields,
  });
  const append = (...items) =>
    appendFileSync(path, items.map((x) => JSON.stringify(x) + '\n').join(''));
  const user = row('user', { promptId: prompt, message: { role: 'user', content: '请测试' } });
  const request = row('api-request', { id: randomUUID(), querySource: 'repl_main_thread' });
  const updates = [];
  const publish = (u) => {
    updateSchema.parse(u);
    updates.push(u);
  };
  const session = () => {
    const s = new ClaudeSession(sid, grant, undefined, Date.now(), store, publish);
    s.file = path;
    return s;
  };
  const native = instance(active(sid, cwd), process.pid);
  const reconnect = () => {
    store.close();
    store = new Journal(db, owner, key);
  };
  return {
    home,
    cwd,
    dir,
    sid,
    path,
    owner,
    config,
    folder,
    grant,
    store,
    db,
    row,
    append,
    user,
    request,
    updates,
    publish,
    session,
    native,
    reconnect,
  };
}
function call() {
  const controller = new AbortController();
  const replies = [];
  return {
    signal: controller.signal,
    reply(x) {
      replies.push(x);
      controller.abort();
    },
    replies,
    abort: () => controller.abort(),
  };
}
function event(name, fields = {}) {
  return { name, prompt, address, token, mode: 'default', ...fields };
}

test('RH-21 Claude keeps transcript activity separate from process start and proves a live paired post once', (t) => {
  const f = fixture(t),
    origins = [];
  const s = new ClaudeSession(f.sid, f.grant, undefined, Date.now(), f.store, f.publish, (p) =>
    origins.push(p),
  );
  const stamp = '2025-12-01T02:03:04.000Z';
  f.append({ ...f.user, timestamp: stamp });
  s.file = f.path;
  s.catalogue(summarize([...candidates(f.home)][0]));
  s.observe(f.native, true);
  s.hook(event('SessionStart'), call());
  s.refresh(true);
  assert.deepEqual(s.state.directory, {
    cwd: f.grant.cwd,
    os: process.platform,
    lastActivityAt: stamp,
    origin: false,
  });
  s.open();
  assert.equal(s.state.directory.lastActivityAt, stamp);
  assert.equal(s.state.directory.origin, true);
  const receipt = { messageId: randomUUID(), proof: randomUUID() };
  const tool = 'mcp__chamber__topic_controller_send_message';
  const before = (id) => s.hook(event('PreToolUse', { tool, toolId: id }), call());
  const after = (id, extra = {}) =>
    s.hook(event('PostToolUse', { tool, toolId: id, receipt, ...extra }), call());
  after('old');
  before('wrapper');
  after('wrapper', { tool: 'Bash' });
  before('failure');
  s.hook(event('PostToolUseFailure', { tool, toolId: 'failure', receipt }), call());
  after('failure');
  before('wrong');
  after('wrong', { prompt: randomUUID() });
  before('token');
  after('token', { token: randomUUID() });
  assert.deepEqual(origins, []);
  before('live');
  after('live');
  after('live');
  before('late');
  s.hook(event('Stop'), call());
  after('late');
  assert.equal(origins.length, 1);
  assert.equal(origins[0].turnId, prompt);
  assert.equal(origins[0].target.runtimeId, s.runtimeId);
  assert.equal(origins[0].proof, receipt.proof);
  assert(!JSON.stringify(f.updates).includes(receipt.proof));
  s.close();
});
function permission(s, input = { command: 'echo test' }, id = 'test-only') {
  const detail = { tool: 'Bash', input };
  s.hook(event('PreToolUse', { ...detail, toolId: id }), call());
  const response = call();
  return { response, held: s.hook(event('PermissionRequest', detail), response) };
}

test('hooks preserve compact arrays, empty groups, BOM, comments, user permissions and helper', (t) => {
  const f = fixture(t),
    current = ticket();
  const prev = { hooks: [{ type: 'command', command: 'echo original' }] };
  const config = {
    apiKeyHelper: 'original',
    permissions: { defaultMode: 'plan' },
    hooks: { Stop: [prev], UserPromptSubmit: [] },
  };
  writeFileSync(f.config, '\uFEFF// preserved\n' + JSON.stringify(config));
  assert.equal(configureHooks(f.home, current, f.owner), f.folder);
  const after = readFileSync(f.config, 'utf8');
  assert.equal(hooksCurrent(f.home, current, f.owner), true);
  assert.deepEqual(readTicket(f.folder), current);
  assert(!after.includes(current.secret));
  assert.equal(parse(after.slice(1)).hooks.Stop.length, 2);
  const next = ticket();
  configureHooks(f.home, next, f.owner);
  assert.equal(readFileSync(f.config, 'utf8'), after);
  dropTicket(f.home, current);
  assert.equal(hooksCurrent(f.home, next, f.owner), true);
  assert.equal(configureHooks(f.home, ticket(), randomUUID()), undefined);
  configureHooks(f.home, undefined, randomUUID());
  assert.deepEqual(readTicket(f.folder), next);
  configureHooks(f.home, undefined, f.owner);
  const before = readFileSync(f.config, 'utf8');
  assert.ok(before.startsWith('\uFEFF// preserved'));
  assert.deepEqual(parse(before.slice(1)), config);
  assert(!readTicket(f.folder));
  assert(!existsSync(join(f.folder, 'hooks.json')));
});
test('RH-22 migrates owned hooks only once and respects removal of a child hook', (t) => {
  const f = fixture(t);
  const current = ticket();
  configureHooks(f.home, current, f.owner);
  const marker = join(f.folder, 'hooks.json');
  const old = JSON.parse(readFileSync(marker));
  delete old.subagents;
  old.created = old.created.filter((name) => !name.startsWith('Subagent'));
  writeFileSync(marker, JSON.stringify(old));
  const config = JSON.parse(readFileSync(f.config));
  delete config.hooks.SubagentStart;
  delete config.hooks.SubagentStop;
  writeFileSync(f.config, JSON.stringify(config));
  assert.equal(configureHooks(f.home, current, f.owner), f.folder);
  assert.equal(hooksCurrent(f.home, current, f.owner), true);
  const revised = JSON.parse(readFileSync(f.config));
  delete revised.hooks.SubagentStart;
  writeFileSync(f.config, JSON.stringify(revised));
  assert.equal(configureHooks(f.home, current, f.owner), undefined);
});

test('RH-22 Claude hides only verified child results and preserves other tool output', (t) => {
  const f = fixture(t),
    timeline = new Timeline();
  const tool = (name, id) => ({ type: 'tool_use', name, id });
  const result = (id, content) =>
    f.row('user', {
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
    });
  timeline.consume(
    [
      f.row('assistant', {
        message: {
          role: 'assistant',
          content: [tool('Agent', 'a'), tool('Task', 'b'), tool('Read', 'r')],
        },
      }),
    ],
    f.cwd,
  );
  const { messages } = timeline.consume(
    [
      result('a', 'private-a'),
      result('b', 'private-b'),
      result('r', 'visible'),
      result('other', 'unrelated'),
      { ...result('orphan', 'private-c'), toolUseResult: { agentId: 'child' } },
    ],
    f.cwd,
  );
  assert.ok(!JSON.stringify(messages).includes('private-'));
  assert.ok(messages.some((m) => m.text === 'visible'));
  assert.ok(messages.some((m) => m.text === 'unrelated'));
  const notification = (text) =>
    f.row('user', {
      origin: { kind: 'task-notification', producer: 'session-task' },
      message: { role: 'user', content: text },
    });
  const pending = timeline.consume(
    [
      notification('<tool-use-id>a</tool-use-id>private-agent'),
      notification('<subagent_tokens>35</subagent_tokens>private-orphan'),
      notification('ordinary-notification'),
    ],
    f.cwd,
  );
  assert.deepEqual(
    pending.messages.map((m) => m.text),
    ['ordinary-notification'],
  );
});

test('RH-22 child hooks cannot create, restore or replace parent credentials', (t) => {
  const f = fixture(t);
  f.append(f.user);
  const s = f.session();
  s.observe(f.native, true);
  s.open();
  const child = (name, fields = {}) => s.hook(event(name, { child: 'agent', ...fields }), call());
  child('SubagentStart');
  assert.equal(s.token, undefined);
  assert.ok(!f.store.claudeLink(s.binding));
  s.hook(event('UserPromptSubmit'), call());
  const nextToken = randomUUID();
  child('SubagentStart', { token: nextToken });
  assert.equal(s.token, token);
  assert.equal(f.store.claudeLink(s.binding), token);
  assert.equal(s.state.capabilities.native, undefined);
  child('SubagentStop');
  child('SubagentStart');
  assert.deepEqual(s.state.capabilities.native.subagents, { dispatched: 1, running: 0 });
  s.hook(event('PreToolUse', { token: nextToken }), call());
  child('SubagentStart');
  assert.equal(s.state.capabilities.native, undefined);
  assert.equal(f.store.claudeLink(s.binding), nextToken);
  child('SubagentStart', { token: nextToken });
  assert.equal(s.state.capabilities.native.subagents.running, 1);
  s.observe(f.native, false);
  child('SubagentStop', { token: nextToken });
  assert.equal(s.token, undefined);
  assert.ok(!f.store.claudeLink(s.binding));
  s.observe(f.native, true);
  s.hook(event('PreToolUse', { token: nextToken }), call());
  assert.equal(s.state.capabilities.native, undefined);
  s.observe({ ...f.native, identity: 'replacement' }, true);
  child('SubagentStart', { token: nextToken });
  assert.equal(s.token, undefined);
  assert.equal(s.state.capabilities.native, undefined);
});

test('RH-22 Claude child lifecycle is scoped to a live prompt, without agent content', (t) => {
  const f = fixture(t);
  f.append(f.user);
  const s = f.session();
  s.observe(f.native, true);
  s.open();
  s.hook(event('UserPromptSubmit'), call());
  const child = { child: 'private-agent', delta: 'private-body' };
  const publish = (name, fields = {}) => s.hook(event(name, { ...child, ...fields }), call());
  publish('SubagentStart', { prompt: randomUUID() });
  assert.equal(s.state.capabilities.native, undefined);
  publish('SubagentStart');
  publish('SubagentStart');
  assert.deepEqual(s.state.capabilities.native.subagents, { dispatched: 1, running: 1 });
  publish('SubagentStop');
  publish('SubagentStart');
  assert.deepEqual(s.state.capabilities.native.subagents, { dispatched: 1, running: 0 });
  s.hook(event('Stop'), call());
  publish('SubagentStart');
  assert.equal(s.state.capabilities.native, undefined);
  assert.equal(JSON.stringify(f.updates).includes('private-'), false);
});

test('disabled or deleted hooks immediately invalidate the existing listener and stay disabled', (t) => {
  const f = fixture(t),
    current = ticket();
  configureHooks(f.home, current, f.owner);
  const config = JSON.parse(readFileSync(f.config, 'utf8'));
  for (const changed of [
    { ...config, disableAllHooks: true },
    { ...config, hooks: { ...config.hooks, PermissionRequest: [] } },
  ]) {
    writeFileSync(f.config, JSON.stringify(changed));
    assert.equal(hooksCurrent(f.home, current, f.owner), false);
    assert.equal(configureHooks(f.home, ticket(), f.owner), undefined);
    assert.equal(readFileSync(f.config, 'utf8'), JSON.stringify(changed));
  }
  writeFileSync(f.config, '{ "hooks": ');
  assert.throws(() => configureHooks(f.home, ticket(), f.owner));
  assert.equal(readFileSync(f.config, 'utf8'), '{ "hooks": ');
});
test('occupancy checks keep SDK, changed protocols and unsupported builds read-only', (t) => {
  const f = fixture(t);
  assert(isPipe(address));
  assert(!isPipe('tcp://localhost:1234'));
  const row = active(f.sid, f.cwd);
  assert.equal(instance(row, process.pid + 1), undefined);
  for (const extra of [
    { version: '2.1.354' },
    { kind: 'sdk' },
    { entrypoint: 'sdk-cli' },
    { peerProtocol: 2 },
    { messagingSocketPath: 'local' },
  ])
    assert.equal(instance({ ...row, ...extra }, process.pid).supported, false);
  const file = join(f.home, 'sessions', process.pid + '.json');
  writeFileSync(file, JSON.stringify(row));
  assert.equal(runtimes(f.home).get(f.sid).supported, true);
  const other = join(f.home, 'sessions', process.ppid + '.json');
  writeFileSync(
    other,
    JSON.stringify({ ...row, pid: process.ppid, ...processInfo(process.ppid), kind: 'bg' }),
  );
  assert.equal(runtimes(f.home).get(f.sid), null);
});
test('catalog only accepts the top-level session, regular files and a single working directory', (t) => {
  const f = fixture(t);
  f.append(f.user, f.row('custom-title', { customTitle: '本机标题' }), f.request);
  assert.equal(transcriptPath(f.home, f.path, f.sid), f.path);
  assert(!transcriptPath(f.home, join(f.dir, 'subagents', f.sid + '.jsonl'), f.sid));
  const file = [...candidates(f.home)][0];
  assert.equal(summarize(file).title, '本机标题');
  f.append(f.row('user', { cwd: f.home }));
  assert.equal(summarize(file), undefined);
  linkSync(f.path, join(f.home, 'copy'));
  assert.equal([...candidates(f.home)].length, 0);
  assert.throws(() => readSlice(f.path, f.sid));
});
test('replay omits hidden material, deduplicates live lines with final history and preserves file placeholders', (t) => {
  const f = fixture(t),
    ref = f.request.id;
  const assistant = f.row('assistant', {
    requestRef: ref,
    message: {
      role: 'assistant',
      model: 'fixture',
      content: [
        { type: 'thinking', thinking: 'hidden' },
        { type: 'text', text: '完成' },
      ],
      usage: { input_tokens: 9, cache_read_input_tokens: 2, output_tokens: 3 },
    },
  });
  const stream = new Timeline();
  f.append(
    f.row('user', { isMeta: true, message: { role: 'user', content: 'hidden' } }),
    f.user,
    f.request,
    f.row('api-request-blob', { message: 'hidden' }),
    f.row('assistant', { isSidechain: true, message: { role: 'assistant', content: 'hidden' } }),
  );
  const initial = stream.consume(readSlice(f.path, f.sid).rows, f.cwd);
  assert.deepEqual(
    initial.messages.map((m) => m.text),
    ['请测试'],
  );
  const display = { message: randomUUID(), index: 0, delta: '完' };
  const start = stream.display(display, iso);
  assert.equal(start.status, 'streaming');
  assert(!stream.display({ ...display, index: 2, delta: '漏' }, iso));
  assert(stream.incomplete);
  const final = stream.consume([assistant], f.cwd);
  assert.equal(final.messages[0].messageId, start.messageId);
  assert.equal(final.messages[0].text, '完成');
  assert.equal(final.messages[0].status, 'completed');
  assert.equal(stream.incomplete, false);
  assert.equal(stream.controls.usage.used, 14);
  const extra = f.row('user', {
    message: {
      role: 'user',
      content: [
        { type: 'image', data: 'hidden' },
        { type: 'document', source: 'hidden' },
      ],
    },
  });
  const media = stream.consume([extra], f.cwd).messages[0];
  assert.match(media.text, /图片.*电脑/);
  assert.match(media.text, /文件.*电脑/);
  assert(!media.text.includes('hidden'));
});

test('a blank native background session has no project transcript directory until the first input', (t) => {
  const f = fixture(t);
  const folder = join(f.home, 'projects', 'new');
  const path = join(folder, f.sid + '.jsonl');
  const read = receiptReader(path, f.sid, f.cwd);
  assert.equal(read(), undefined);
  assert.equal(existsSync(folder), false);
  mkdirSync(folder);
  const event = f.row('queue-operation', { operation: 'enqueue', content: 'first message' });
  writeFileSync(path, JSON.stringify(event) + '\n');
  assert.deepEqual(read().enqueued, ['first message']);
});

test('receipt boundaries ignore old duplicate inputs, reused tool IDs and never follow a replaced file', (t) => {
  const f = fixture(t);
  const queued = f.row('queue-operation', { operation: 'enqueue', content: 'same' });
  const answer = f.row('user', {
    permissionDecision: { decision: 'accept', source: 'hook' },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'T', content: 'ok' }] },
  });
  f.append(f.row('api-request-blob', { opaque: 'a'.repeat(1100000) }), queued, answer);
  const read = receiptReader(f.path, f.sid, f.cwd);
  assert.deepEqual(read().enqueued, []);
  assert.deepEqual(read().decisions, []);
  f.append({ ...queued, sessionId: randomUUID() }, { ...answer, cwd: f.home });
  assert.deepEqual(read(), { messages: [], enqueued: [], decisions: [] });
  f.append(queued, answer);
  const delta = read();
  assert.deepEqual(delta.enqueued, ['same']);
  assert.deepEqual(delta.decisions, [{ toolId: 'T', choice: 'accept', source: 'hook' }]);
  assert.deepEqual(read().decisions, []);
  renameSync(f.path, f.path + '.old');
  f.append(answer);
  assert.throws(read);
});
test('UTF-8 pages end on complete lines, history can be requested once and never executes', (t) => {
  const f = fixture(t);
  const blob = Buffer.from(JSON.stringify(f.user) + '\n');
  writeFileSync(f.path, blob.subarray(0, blob.indexOf('测') + 1));
  assert.equal(readSlice(f.path, f.sid).next, 0);
  appendFileSync(f.path, blob.subarray(blob.indexOf('测') + 1));
  assert.deepEqual(readSlice(f.path, f.sid).rows, [f.user]);
  for (let i = 0; i < 40; i++) f.append(f.row('api-request-blob', { opaque: 'x'.repeat(30000) }));
  f.append(f.row('user', { message: { role: 'user', content: '最后' } }));
  const s = f.session();
  assert.equal(s.state.capabilities.claude, 'catalog');
  assert(!s.state.capabilities.resume);
  s.open();
  assert.equal(s.state.phase, 'unloaded');
  assert.equal(s.state.capabilities.claude, 'history');
  assert(s.state.capabilities.resume);
  assert.equal(s.state.capabilities.send, false);
  const page = s.state.capabilities.historyPage;
  assert.ok(page);
  assert(!s.open(randomUUID()));
  assert(s.open(page));
  assert(!s.open(page));
  assert.deepEqual(
    f.updates.flatMap((u) => u.messages.map((m) => m.text)),
    ['最后', '请测试'],
  );
});
test('late final display keeps the commit without reviving a settled prompt or swallowing the next one', (t) => {
  const f = fixture(t);
  f.append(f.user, f.request);
  const s = f.session();
  s.observe(f.native, true);
  s.open();
  s.hook(event('UserPromptSubmit'), call());
  const id = randomUUID();
  s.hook(event('MessageDisplay', { message: id, index: 0, delta: 'first' }), call());
  s.hook(event('Stop'), call());
  f.append(
    f.row('assistant', {
      requestRef: f.request.id,
      message: { role: 'assistant', content: 'first done' },
    }),
  );
  s.hook(event('MessageDisplay', { message: id, index: 1, delta: ' done', final: true }), call());
  assert.equal(s.state.phase, 'idle');
  assert.equal(s.state.turnId, null);
  assert.equal(f.updates.at(-1).messages[0].text, 'first done');
  const next = randomUUID();
  s.hook(event('UserPromptSubmit', { prompt: next }), call());
  f.append({ ...f.user, uuid: randomUUID(), promptId: next });
  s.hook(event('Stop'), call());
  s.hook(event('MessageDisplay', { message: id, index: 1, delta: ' done', final: true }), call());
  assert.equal(s.state.turnId, next);
  assert.equal(s.state.phase, 'active');
  s.hook(event('Stop', { prompt: next }), call());
  assert.deepEqual(
    f.updates.flatMap((u) => u.turnOutcomes ?? []).map((x) => x.turnId),
    [prompt, next],
  );
});

test('only current, unique, complete native approvals can be displayed and revoked', (t) => {
  const f = fixture(t);
  f.append(f.user);
  const s = f.session();
  s.observe(f.native, true);
  s.open();
  s.hook(event('UserPromptSubmit'), call());
  const first = permission(s);
  assert(first.held);
  const [item] = s.state.approvals;
  assert.equal(item.turnId, prompt);
  assert.deepEqual(item.decisions, ['accept', 'decline']);
  assert.equal(s.state.capabilities.stop, false);
  assert(!permission(s).held);
  first.response.abort();
  assert.equal(s.state.approvals.length, 0);
  s.hook(event('PostToolUse', { toolId: 'test-only' }), call());
  const old = event('PermissionRequest', { tool: 'Bash', input: { command: 'old' } });
  assert(!s.hook(old, call()));
  s.hook({ ...old, name: 'PreToolUse', toolId: 'prior' }, call());
  s.hook(event('Stop'), call());
  const next = randomUUID();
  s.hook(event('UserPromptSubmit', { prompt: next }), call());
  assert(!s.hook(old, call()));
  const fresh = { ...old, prompt: next };
  for (const toolId of ['a', 'b']) s.hook({ ...fresh, name: 'PreToolUse', toolId }, call());
  assert(!s.hook(fresh, call()));
  s.hook(event('PostToolUse', { prompt: next, toolId: 'b' }), call());
  const ask = call();
  assert(s.hook(fresh, ask));
  s.observe(f.native, false);
  assert.deepEqual(ask.replies, [undefined]);
  assert.equal(s.state.capabilities.claude, 'waiting');
  assert(!s.token);
  assert(!s.approval(item.requestId));
  assert.equal(s.state.approvals.length, 0);
  assert(!JSON.stringify(f.updates).includes(token));
});
test('unverifiable and credential-bearing operations always stay in the native terminal', (t) => {
  const f = fixture(t);
  f.append(f.user);
  const s = f.session();
  s.observe(f.native, true);
  s.open();
  s.hook(event('UserPromptSubmit'), call());
  for (const input of [
    { api_key: 'demo-only' },
    { command: 'cmd --api-key demo-only' },
    { command: 'echo \u202ehello' },
    { command: 'x'.repeat(9000) },
    { content: '{"api_key":"demo-only"}' },
    { command: 'Bearer demo-only' },
  ]) {
    assert.equal(permission(s, input).held, false);
  }
  const extra = { tool: 'plugin:unconfirmed', toolId: 'other', input: { safe: 1 } };
  s.hook(event('PreToolUse', extra), call());
  assert(!s.hook(event('PermissionRequest', extra), call()));
  assert.equal(s.state.capabilities.approve, false);
  assert(!JSON.stringify(f.updates).includes('demo-only'));
});
test('handover restores an encrypted inbox only for the same trusted instance and scope', (t) => {
  const f = fixture(t);
  f.append(f.user);
  const s = f.session();
  s.observe(f.native, true);
  s.open();
  s.hook(event('UserPromptSubmit'), call());
  const binding = s.binding;
  assert(s.state.capabilities.send);
  assert.equal(f.store.claudeLink(binding), token);
  s.close();
  f.reconnect();
  assert(!readFileSync(f.db).includes(token));
  const restored = f.session();
  restored.observe(f.native, true);
  restored.refresh();
  assert.equal(restored.token, token);
  assert.equal(restored.state.capabilities.claude, 'live');
  assert.notEqual(restored.runtimeId, s.runtimeId);
  restored.observe({ ...f.native, identity: 'different' }, true);
  assert(!restored.token);
  assert.equal(restored.state.capabilities.claude, 'waiting');
  restored.observe(null, true);
  assert.equal(restored.state.phase, 'unknown');
  restored.observe(undefined, true);
  assert.equal(restored.state.capabilities.claude, 'history');
});
test('adapter rejects stale, compromised, busy, stopped and unauthorized targets before writing', async (t) => {
  const f = fixture(t);
  f.append(f.user);
  const a = new ClaudeAdapter(
    [f.grant],
    f.store,
    () => assert.fail('unexpected loss'),
    undefined,
    undefined,
    f.home,
  );
  await a.start(async (u) => f.publish(u));
  t.after(() => a.close());
  a.bin = 'not invoked';
  const row = active(f.sid, f.cwd);
  writeFileSync(join(f.home, 'sessions', process.pid + '.json'), JSON.stringify(row));
  a.reconcile();
  const s = a.entries.get(f.sid);
  const cmd = (action, extra = {}) =>
    a.execute({
      action,
      commandId: randomUUID(),
      expiresAt: new Date(Date.now() + 8000).toISOString(),
      target: {
        installationId: f.grant.view.installationId,
        workspaceId: f.grant.view.workspaceId,
        nativeId: f.sid,
        runtimeId: s.runtimeId,
      },
      ...extra,
    });
  assert.equal((await cmd({ kind: 'open' }, { expiresAt: iso })).state, 'rejected');
  assert.equal(
    (await cmd({ kind: 'open' }, { target: { nativeId: f.sid, runtimeId: randomUUID() } })).reason,
    'stale_turn',
  );
  assert.equal((await cmd({ kind: 'open' })).state, 'applied');
  assert.equal(s.state.capabilities.claude, 'waiting');
  for (const kind of ['stop', 'compact', 'settings'])
    assert.equal((await cmd({ kind, expectedTurnId: prompt })).reason, 'unsupported');
  assert.equal(
    (await cmd({ kind: 'send', mode: 'auto', text: 'once', expectedTurnId: prompt })).state,
    'rejected',
  );
  a.busy.add(f.sid);
  assert.equal((await cmd({ kind: 'open' })).reason, 'busy');
  a.busy.clear();
  assert.equal((await cmd({ kind: 'open', resume: true })).state, 'rejected');
  assert.deepEqual(a.presence(), []);
});
test(
  'Windows legacy nonempty discovery keeps the paired subset but broad discovery includes Claude',
  { skip: process.platform !== 'win32' },
  (t) => {
    const f = fixture(t);
    const config = statePaths(f.home).config;
    assert.equal(pairedStream(f.home), undefined);
    const set = (d) =>
      writeFileSync(
        config,
        dpapi(
          'Protect',
          Buffer.from(
            JSON.stringify({
              streamId: f.owner,
              grants: [],
              discovery: { kimiHome: f.home, ...d },
            }),
          ),
        ),
      );
    const narrow = { excludedHarnesses: ['kimi-desktop', 'kimi-web', 'deepseek-harness'] };
    set(narrow);
    assert.equal(pairedStream(f.home), f.owner);
    assert.equal(pairedHarnesses(f.home), 'codex');
    assert(sameScope(f.home, undefined, 'codex'));
    set({ ...narrow, claudeAware: true });
    assert.equal(pairedHarnesses(f.home), 'codex,claude-code');
    set({ excludedHarnesses: [] });
    assert(pairedHarnesses(f.home).includes('claude-code'));
  },
);
