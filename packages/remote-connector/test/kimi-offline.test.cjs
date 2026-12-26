/** AGENT-CODE-HOOK | Remote Harness §12.29 · Kimi 2.10. No installed native client required. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { join, dirname } = require('node:path');
const { tmpdir } = require('node:os');
const fs = require('node:fs');
const { KimiAdapter } = require('../dist/kimi');
const { KimiIndex } = require('../dist/kimi-offline');
const { KapAbsent, KapHost } = require('../dist/kimi-kap');
const startup = require('../dist/kimi-start');
const { directory } = require('../dist/pairing');
const { updateSchema } = require('@agent-chamber/remote-protocol');

const open = { kind: 'open' };
const resume = { kind: 'open', resume: true };
const metadata = { type: 'metadata', protocol_version: '1.5', min_protocol_version: '1.5' };
const lines = (events) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';

function conversation(i) {
  const time = 1700000000000 + i * 100;
  const base = { agentId: 'main', time };
  const id = 'prompt-' + i;
  const stepUuid = 'step-' + i;
  const loop = (event) => ({ ...base, type: 'context.append_loop_event', event });
  return [
    {
      ...base,
      type: 'turn.prompt',
      turnId: i,
      promptId: id,
      trigger: 'normal',
      origin: { kind: 'user' },
    },
    {
      ...base,
      type: 'context.append_message',
      message: {
        id,
        role: 'user',
        origin: { kind: 'user' },
        content: [
          { type: 'text', text: 'User ' + i },
          { type: 'text', text: 'private-hook', meta: { source: 'user prompt submit hook' } },
          { type: 'text', text: 'Attached file "private-path"' },
        ],
      },
    },
    {
      ...base,
      type: 'context.append_message',
      message: {
        role: 'user',
        origin: { kind: 'injection' },
        content: [{ type: 'text', text: 'private-system' }],
      },
    },
    loop({ type: 'step.begin', turnId: String(i), step: 1, uuid: stepUuid }),
    loop({
      type: 'content.part',
      part: { type: 'think', think: 'private-thinking' },
      block: 0,
      stepUuid,
    }),
    loop({
      type: 'content.part',
      part: { type: 'text', text: i === 15 ? 'secret=private-key' : 'Reply ' + i },
      block: 1,
      stepUuid,
      startedAt: time + 10,
    }),
    loop({ type: 'tool.result', result: { output: 'private-output' } }),
    { ...base, type: 'turn.ended', turnId: i, reason: 'completed' },
  ];
}

async function fixture(t, turns = 1) {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'rh-kimi-test-')));
  const cwd = join(home, 'workspace');
  const project = 'wd_example';
  const id = 'session_' + randomUUID();
  const folder = join(home, 'sessions', project, id);
  const main = join(folder, 'agents', 'main');
  const state = join(folder, 'state.json');
  const wire = join(main, 'wire.jsonl');
  const database = join(home, 'database', 'session-index-v5.sqlite');
  for (const d of [main, cwd, dirname(database)]) fs.mkdirSync(d, { recursive: true });
  const manifest = {
    id,
    version: 2,
    cwd,
    archived: false,
    agents: { main: { type: 'main', homedir: main } },
    custom: {},
    clientKind: 'cli/web',
    visibility: ['desktop', 'cli'],
    lastPrompt: 'private-prompt',
  };
  fs.writeFileSync(state, JSON.stringify(manifest));
  fs.writeFileSync(
    wire,
    lines([metadata, ...Array.from({ length: turns }, (_, i) => conversation(i)).flat()]),
  );
  const db = new DatabaseSync(database);
  db.exec(
    'PRAGMA journal_mode=WAL; CREATE TABLE session_summary(id TEXT PRIMARY KEY,project_id TEXT,cwd TEXT,title TEXT,updated_at INTEGER,archived INTEGER,archived_at INTEGER,parent_id TEXT,client_kind TEXT,visibility_mask INTEGER,last_prompt TEXT,extra TEXT)',
  );
  const insert = db.prepare('INSERT INTO session_summary VALUES(?,?,?,?,?,?,NULL,?,?,?, ?,?)');
  const row = (overrides = {}) =>
    insert.run(
      ...Object.values({
        id: 'session_' + randomUUID(),
        project,
        cwd,
        title: 'Kimi',
        time: 1700000000000,
        archived: 0,
        parent: null,
        kind: 'cli/web',
        visibility: 3,
        last: 'private-last',
        extra: 'private-extra',
        ...overrides,
      }),
    );
  row({ id });
  for (const invalid of [
    { archived: 1 },
    { parent: id },
    { kind: 'cli' },
    { kind: '' },
    { visibility: 1 },
    { project: 'wd_../../foo' },
    { id: '../file' },
  ])
    row(invalid);
  db.close();
  const grant = {
    ...directory(cwd),
    kimiHome: home,
    view: {
      installationId: randomUUID(),
      workspaceId: randomUUID(),
      label: 'QA',
      create: true,
      harness: 'kimi-web',
    },
  };
  const updates = [],
    saved = [];
  const options = { owner: undefined };
  const store = {
    remember: (...args) => saved.push(args),
    wasOpened: () => false,
    kimiOwner: () => options.owner,
  };
  const adapters = [];
  const create = async (enabled = true, discovery) => {
    const client = new KimiAdapter([grant], store, undefined, undefined, discovery, enabled);
    adapters.push(client);
    await client.start(async (frame) => updates.push(updateSchema.parse(frame)));
    return client;
  };
  t.after(async () => {
    for (const client of adapters) await client.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const client = await create();
  const last = () => updates.at(-1)?.session;
  const command = (action, fields = {}) => ({
    commandId: randomUUID(),
    target: { ...grant.view, nativeId: id, runtimeId: last()?.runtimeId },
    action,
    expiresAt: new Date(Date.now() + 20000).toISOString(),
    ...fields,
  });
  const execute = (action, fields) => client.execute(command(action, fields));
  const bin = t.mock.method(startup, 'kimiExecutable', async () => 'fixture-api-only');
  const wake = t.mock.method(startup, 'wakeKimi', async () => {
    throw new Error('unexpected launch');
  });
  return {
    home,
    cwd,
    id,
    state,
    wire,
    database,
    manifest,
    project,
    client,
    create,
    grant,
    updates,
    saved,
    options,
    last,
    command,
    execute,
    bin,
    wake,
  };
}

test('RH-21 Kimi scans v5 metadata only, reads one page on demand and keeps native KAP identities', async (t) => {
  const f = await fixture(t, 30);
  const index = new KimiIndex(f.home, 'kimi-web');
  assert.equal(index.list().size, 1);
  assert.equal(index.list(), index.list());
  const before = fs.statSync(f.wire).mtimeMs;
  await f.client.discover();
  await f.client.discover();
  assert.deepEqual(fs.readdirSync(dirname(f.database)), ['session-index-v5.sqlite']);
  assert.equal(f.updates.length, 1);
  assert.equal(f.last().capabilities.offline, 'catalog');
  assert.deepEqual(f.last().directory, {
    os: process.platform,
    cwd: f.cwd,
    origin: false,
    lastActivityAt: '2023-11-14T22:13:20.000Z',
  });
  assert.deepEqual(f.updates[0].messages, []);
  assert.equal(f.bin.mock.callCount(), 0);
  assert.equal((await f.execute(resume)).state, 'rejected');
  assert.equal((await f.execute(open)).state, 'applied');
  const cursor = f.last().capabilities.historyPage;
  assert.ok(cursor);
  assert.equal(f.last().capabilities.offline, 'history');
  assert.deepEqual(f.last().directory, f.updates[0].session.directory);
  assert.equal(f.last().capabilities.send, false);
  assert.equal(f.updates.at(-1).messages.length, 50);
  assert.equal(f.updates.at(-1).messages.at(-1).messageId, 't_2b39f57366e9:step-29:1');
  assert.ok(f.updates.at(-1).messages.some((m) => m.text === '[已隐藏]'));
  await f.client.discover();
  assert.equal(f.last().capabilities.historyPage, cursor);
  assert.equal((await f.execute({ ...open, historyPage: randomUUID() })).state, 'rejected');
  assert.equal((await f.execute({ ...open, historyPage: cursor })).state, 'applied');
  assert.equal(f.updates.at(-1).messages.length, 10);
  assert.equal(f.updates.at(-1).messages[0].messageId, 't_82e32a21237b:prompt-0');
  assert.equal(f.last().capabilities.historyPage, undefined);
  assert.equal((await f.execute({ ...open, historyPage: cursor })).state, 'rejected');
  assert.equal(JSON.stringify(f.updates).includes('private-'), false);
  assert.equal(f.saved.length, 0);
  assert.equal(f.wake.mock.callCount(), 0);
  assert.equal(fs.statSync(f.wire).mtimeMs, before);
});

test('Kimi requires negotiation, installation ownership, visibility and unchanged local files', async (t) => {
  const f = await fixture(t, 26);
  await (await f.create(false)).discover();
  assert.equal(f.updates.length, 0);
  f.options.owner = randomUUID();
  await f.client.discover();
  assert.equal(f.updates.length, 0);
  f.options.owner = undefined;
  await f.client.discover();
  assert.equal((await f.execute(open)).state, 'applied');
  const historyPage = f.last().capabilities.historyPage;
  fs.appendFileSync(f.wire, lines(conversation(26)));
  assert.equal((await f.execute({ ...open, historyPage })).state, 'rejected');
  assert.equal((await f.execute(resume)).state, 'rejected');
  for (const invalid of [
    { id: 'other' },
    { archived: true },
    { visibility: ['desktop'] },
    { custom: { parent_session_id: f.id } },
    { clientKind: 'desktop' },
    { cwd: f.home },
  ]) {
    fs.writeFileSync(f.state, JSON.stringify({ ...f.manifest, ...invalid }));
    assert.equal((await f.execute(open)).state, 'rejected');
  }
  assert.equal(f.wake.mock.callCount(), 0);
  assert.equal(f.updates.length, 2);
});

test('Kimi rejects broken, inherited or linked files without reading a replacement transcript', async (t) => {
  const f = await fixture(t);
  await f.client.discover();
  fs.writeFileSync(
    f.wire,
    lines([metadata, ...conversation(0), { agentId: 'main', type: 'forked' }]),
  );
  assert.equal((await f.execute(open)).state, 'rejected');
  fs.writeFileSync(f.wire, lines([metadata]) + '{invalid');
  assert.equal((await f.execute(open)).state, 'rejected');
  fs.writeFileSync(f.wire, lines([metadata, ...conversation(0)]));
  fs.linkSync(f.wire, join(f.home, 'other'));
  assert.equal((await f.execute(open)).state, 'rejected');
  assert.equal(f.updates.flatMap((u) => u.messages).length, 0);
  assert.equal(f.wake.mock.callCount(), 0);
});

test('Kimi checks lease and refuses concurrent resume, changed workspace and uncertain launch', async (t) => {
  const f = await fixture(t);
  await f.client.discover();
  await f.execute(open);
  assert.equal((await f.execute(resume, { notification: {} })).state, 'rejected');
  assert.equal((await f.client.execute(f.command(resume), () => false)).state, 'rejected');
  assert.equal(
    (await f.execute({ kind: 'send', text: 'not sent', expectedTurnId: null })).state,
    'rejected',
  );
  assert.equal(f.wake.mock.callCount(), 0);
  f.wake.mock.mockImplementation(async () => ({
    verify: async () => {},
    close: () => {},
    api: async (route) => {
      assert.equal(route, 'workspaces');
      return { items: [{ id: f.project, root: f.home }] };
    },
  }));
  const first = f.execute(resume);
  assert.equal((await f.execute(resume)).reason, 'busy');
  assert.equal((await first).reason, 'workspace');
  assert.equal(f.wake.mock.callCount(), 1);
  f.wake.mock.mockImplementation(async (_home, _harness, _live, submitted) => {
    submitted();
    throw new Error('unconfirmed startup');
  });
  assert.equal((await f.execute(resume)).state, 'unknown');
  assert.equal(f.wake.mock.callCount(), 2);
  assert.equal(f.saved.length, 0);
  assert.equal(f.last().capabilities.offline, 'history');
});

test('Kimi long undo never projects retracted messages or changes earlier KAP IDs', async (t) => {
  const f = await fixture(t, 30);
  fs.appendFileSync(f.wire, lines([{ agentId: 'main', type: 'context.undo', count: 29 }]));
  await f.client.discover();
  assert.equal((await f.execute(open)).state, 'applied');
  const messages = f.updates.at(-1).messages;
  assert.deepEqual(
    messages.map((m) => m.text),
    ['User 0', 'Reply 0'],
  );
  assert.equal(messages[1].messageId, 't_82e32a21237b:step-0:1');
  assert.equal(f.last().capabilities.historyPage, undefined);
});

test('Kimi treats conflicting, partial and unsupported registrations as occupied', async (t) => {
  const f = await fixture(t);
  const dir = join(f.home, 'server', 'instances');
  fs.mkdirSync(dir, { recursive: true });
  const connect = () => KapHost.connect(f.home, 'kimi-web');
  await assert.rejects(connect, KapAbsent);
  const path = join(dir, 'fixture.json');
  fs.writeFileSync(path, '{');
  await assert.rejects(connect, (err) => !(err instanceof KapAbsent));
  fs.writeFileSync(
    path,
    JSON.stringify({
      product: 'kimi-code-cli',
      pid: process.pid,
      server_id: 'fixture',
      host: '127.0.0.1',
      port: 1,
      host_version: '2.1.1',
    }),
  );
  await assert.rejects(connect, (err) => !(err instanceof KapAbsent));
});

test('Kimi WAL changes retire an archived record, never carrying offline controls into unknown', async (t) => {
  const f = await fixture(t);
  await f.client.discover();
  const previous = f.last().runtimeId;
  const db = new DatabaseSync(f.database);
  try {
    db.prepare('UPDATE session_summary SET archived=1 WHERE id=?').run(f.id);
    await f.client.discover();
    assert.equal(f.last().phase, 'unknown');
    assert.notEqual(f.last().runtimeId, previous);
    assert.equal(f.last().capabilities.offline, undefined);
    assert.equal((await f.execute(open)).state, 'rejected');
  } finally {
    db.close();
  }
});
