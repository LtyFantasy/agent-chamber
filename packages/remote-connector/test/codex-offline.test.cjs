const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { WebSocketServer } = require('ws');
const { updateSchema } = require('@agent-chamber/remote-protocol');
const { codexInstallation } = require('../dist/codex-offline');
const { CodexAdapter } = require('../dist/codex');
const { workspaceGrants } = require('../dist/pairing');

const timestamp = '2026-12-23T09:00:00Z';
function rollout(id, cwd, count = 2) {
  const rows = [
    { type: 'session_meta', payload: { id, cwd, source: 'cli', cli_version: '0.179.0' } },
    {
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: 'PRIVATE_ENV' }] },
    },
    {
      type: 'response_item',
      payload: { role: 'assistant', content: [{ type: 'output_text', text: 'PRIVATE_ANALYSIS' }] },
    },
    {
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: id,
        turn_id: id,
        item: { type: 'Reasoning', content: [{ type: 'Text', text: 'PRIVATE_REASONING' }] },
      },
    },
  ];
  for (let i = 0; i < count; i++) {
    const user = i % 2 === 0;
    rows.push({
      timestamp,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: id,
        turn_id: 'turn-' + Math.floor(i / 2),
        item: {
          id: 'item-' + i,
          type: user ? 'UserMessage' : 'AgentMessage',
          content: [{ type: user ? 'text' : 'Text', text: 'visible ' + i }],
        },
      },
    });
  }
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

function fixture(t, { automatic = false, external = false } = {}) {
  const saved = process.env.CODEX_HOME;
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'rh-codex-'));
  const cwd = path.join(home, 'project');
  const dir = path.join(home, 'sessions', '2026', '12', '23');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(cwd);
  process.env.CODEX_HOME = home;
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec(
    'CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, archived INT, cwd TEXT, rollout_path TEXT, title TEXT, first_user_message TEXT, updated_at INT, agent_role TEXT, thread_source TEXT, attached_thread_parent_id TEXT)',
  );
  const grants = workspaceGrants([cwd]);
  const updates = [];
  const stop = new AbortController();
  const f = {
    db,
    cwd,
    dir,
    home,
    grants,
    updates,
    stop,
    wakes: 0,
    disconnects: 0,
    binding: 'unbound',
    journal: {
      codexBinding: () => f.binding,
      bindProfile: (profile) => assert.equal(profile, 'ws:' + home),
      remember: (id, workspace) => {
        f.remembered = [id, workspace];
      },
      wasOpened: () => false,
    },
    add({
      count,
      zstd,
      source = 'cli',
      archived = 0,
      project = cwd,
      role,
      parent,
      threadSource,
      name,
    } = {}) {
      const id = randomUUID();
      const file = path.join(
        dir,
        'rollout-2026-12-23T09-00-00-' + id + '.jsonl' + (zstd ? '.zst' : ''),
      );
      const content = rollout(id, project, count);
      fs.writeFileSync(file, zstd ? zlib.zstdCompressSync(content) : content);
      db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        id,
        source,
        archived,
        project,
        file,
        name ?? null,
        'PRIVATE_PROMPT',
        Date.parse(timestamp) / 1000,
        role ?? null,
        threadSource ?? null,
        parent ?? null,
      );
      return { file, id };
    },
    async start() {
      const source = Object.assign(() => f.peer, {
        external,
        canResume: () => !external,
        resume: async (actual, signal, current) => {
          assert.equal(actual, home);
          assert.ok(current() && !signal.aborted);
          f.wakes++;
          return f.wake?.();
        },
      });
      const slot = codexInstallation(
        source,
        grants,
        f.journal,
        undefined,
        automatic ? (p) => (p === cwd ? grants[0] : undefined) : undefined,
        () => {},
        true,
      );
      f.adapter = slot.create(() => f.disconnects++, assert.fail, stop.signal).adapter;
      await f.adapter.start(async (update) => updates.push(updateSchema.parse(update)));
      await f.adapter.discover();
    },
    target(s = updates.at(-1).session) {
      const { installationId, workspaceId, runtimeId, nativeId } = s;
      return { installationId, workspaceId, runtimeId, nativeId };
    },
    run(action = { kind: 'open' }, target = f.target(), current = () => true) {
      return f.adapter.execute(
        {
          action,
          target,
          commandId: randomUUID(),
          expiresAt: new Date(Date.now() + 20000).toISOString(),
        },
        current,
      );
    },
  };
  t.after(async () => {
    await f.adapter?.close();
    stop.abort();
    if (db.isOpen !== false) db.close();
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  return f;
}

const resume = { kind: 'open', resume: true };

test('RH-21 ten same-directory Codex threads use native dates, no previews or history on discovery', async (t) => {
  const f = fixture(t);
  const ids = Array.from(
    { length: 10 },
    (_, i) => f.add({ name: i ? 'Task ' + i : 'Original prompt' }).id,
  );
  f.db.prepare('UPDATE threads SET first_user_message=title WHERE id=?').run(ids[0]);
  f.add({ project: f.dir, name: 'PRIVATE_OTHER_PROJECT' });
  f.db.exec('ALTER TABLE threads ADD COLUMN created_at_ms INT');
  for (const [i, id] of ids.entries()) {
    f.db
      .prepare('UPDATE threads SET created_at_ms=?,updated_at=? WHERE id=?')
      .run(1699999000000 + i, 1700000000 + i, id);
  }
  await f.start();
  assert.equal(f.updates.length, 10);
  assert.equal(JSON.stringify(f.updates).includes('PRIVATE'), false);
  for (const [i, update] of f.updates.entries()) {
    const { directory, nativeId } = update.session;
    assert.equal(nativeId, ids[9 - i]);
    assert.equal(update.session.title, i === 9 ? 'Original prompt' : 'Task ' + (9 - i));
    assert.deepEqual(update.messages, []);
    assert.deepEqual(directory, {
      os: process.platform,
      cwd: f.cwd,
      origin: false,
      createdAt: new Date(1699999000000 + 9 - i).toISOString(),
      lastActivityAt: new Date((1700000000 + 9 - i) * 1000).toISOString(),
    });
  }
  const original = f.updates.at(-1).session.directory;
  assert.equal((await f.run()).state, 'applied');
  assert.deepEqual(f.updates.at(-1).session.directory, original);
  assert.equal(f.wakes, 0);
});

for (const zstd of [false, true]) {
  test(
    'offline projection and scoped page tokens ' + (zstd ? 'zstd' : 'jsonl'),
    { skip: zstd && !zlib.zstdCompressSync },
    async (t) => {
      const f = fixture(t, { automatic: zstd });
      const { id } = f.add({ count: 55, zstd });
      f.add({ archived: 1 });
      f.add({ source: 'subAgent' });
      f.add({ parent: id });
      f.add({ role: 'worker' });
      f.add({ threadSource: 'subAgent' });
      f.add({ project: f.dir });
      const missing = f.add();
      fs.unlinkSync(missing.file);
      const outside = f.add();
      const unsafe = path.join(f.cwd, path.basename(outside.file));
      fs.renameSync(outside.file, unsafe);
      f.db.prepare('UPDATE threads SET rollout_path=? WHERE id=?').run(unsafe, outside.id);
      await f.start();
      await f.adapter.discover();
      assert.equal(f.updates.length, 1);
      assert.equal(f.updates[0].session.nativeId, id);
      assert.equal(f.updates[0].session.capabilities.offline, 'catalog');
      assert.deepEqual(f.updates[0].messages, []);
      assert.deepEqual(f.adapter.presence(), []);
      assert.equal((await f.run(resume)).state, 'rejected');
      assert.equal((await f.run()).state, 'applied');
      const page = f.updates.at(-1);
      assert.equal(page.session.phase, 'unloaded');
      assert.equal(page.session.capabilities.send, false);
      assert.equal(page.session.capabilities.offline, 'history');
      assert.equal(page.session.capabilities.resume, true);
      assert.equal(page.messages[0].messageId, 'item-7');
      assert.equal(page.messages.at(-1).text, 'visible 54');
      assert.equal(JSON.stringify(f.updates).includes('PRIVATE'), false);
      for (const {
        session: { directory, ...session },
        ...rest
      } of f.updates) {
        assert.equal(directory.cwd, f.cwd);
        assert.equal(JSON.stringify({ session, ...rest }).includes(f.home), false);
      }
      const more = { kind: 'open', historyPage: page.session.capabilities.historyPage };
      assert.equal((await f.run({ ...more, historyPage: randomUUID() })).reason, 'stale_target');
      assert.equal((await f.run(more)).state, 'applied');
      assert.equal(f.updates.at(-1).messages.length, 7);
      assert.equal(f.updates.at(-1).messages[0].role, 'user');
      assert.equal(f.updates.at(-1).session.capabilities.historyPage, undefined);
      assert.equal((await f.run(more)).reason, 'stale_target');
      assert.equal((await f.run({ kind: 'send' })).state, 'rejected');
      assert.equal(f.wakes, 0);
    },
  );
}

test('rejects corrupt, replaced, linked, archived and mismatched local records', async (t) => {
  const f = fixture(t);
  const { file, id } = f.add();
  const linked = f.add();
  fs.unlinkSync(linked.file);
  const other = path.join(f.home, 'private');
  fs.writeFileSync(other, 'private');
  fs.linkSync(other, linked.file);
  fs.writeFileSync(file, '{invalid');
  await f.start();
  assert.equal(f.updates.length, 1);
  assert.equal((await f.run()).reason, 'history_unavailable');
  fs.writeFileSync(file, rollout(randomUUID(), f.cwd));
  assert.equal((await f.run()).reason, 'history_unavailable');
  fs.writeFileSync(file, rollout(id, f.dir));
  assert.equal((await f.run()).reason, 'history_unavailable');
  fs.writeFileSync(file, rollout(id, f.cwd));
  assert.equal((await f.run()).state, 'applied');
  assert.equal(
    (await f.run(resume, { ...f.target(), nativeId: randomUUID() })).reason,
    'stale_target',
  );
  assert.equal((await f.run(resume, f.target(), () => false)).reason, 'expired');
  fs.appendFileSync(file, '\n');
  assert.equal((await f.run(resume)).reason, 'stale_target');
  f.db.prepare('UPDATE threads SET archived=1 WHERE id=?').run(id);
  assert.equal((await f.run()).reason, 'workspace');
  assert.equal(f.wakes, 0);
  await f.adapter.discover();
  assert.equal(f.updates.at(-1).session.phase, 'unknown');
});

test('external profiles require prior binding and cannot start a different local CLI', async (t) => {
  const f = fixture(t, { external: true });
  f.add();
  await f.start();
  assert.equal(f.updates.length, 0);
  f.binding = 'external';
  await f.adapter.discover();
  assert.equal((await f.run()).state, 'applied');
  assert.equal(f.updates.at(-1).session.capabilities.resume, false);
  assert.equal((await f.run(resume)).state, 'rejected');
  assert.equal(f.wakes, 0);
});

test('online adapters cannot swallow an unnegotiated resume command', async () => {
  const a = new CodexAdapter({}, [], {}, assert.fail);
  const receipt = await a.execute({
    commandId: randomUUID(),
    expiresAt: new Date(Date.now() + 20000).toISOString(),
    action: resume,
    target: null,
  });
  assert.equal(receipt.reason, 'stale_target');
});

async function peer(t, f, id, wrong = false) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => server.close());
  const thread = {
    id,
    cwd: f.cwd,
    updatedAt: Date.now() / 1000,
    status: { type: 'notLoaded' },
    turns: [],
  };
  f.calls = [];
  server.on('connection', (client) =>
    client.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.method === 'initialized') return;
      f.calls.push(msg);
      const result = {
        initialize: { codexHome: f.home, userAgent: 'fixture/0.159.0' },
        'thread/loaded/list': { data: [] },
        'thread/list': { data: [thread] },
        'model/list': { data: [] },
        'thread/read': { thread },
        'thread/resume': {
          thread: { ...thread, id: wrong ? 'wrong' : thread.id, status: { type: 'idle' } },
          sandbox: { type: 'readOnly' },
          approvalPolicy: 'on-request',
        },
      }[msg.method];
      assert.ok(result);
      client.send(JSON.stringify({ id: msg.id, result }));
    }),
  );
  return {
    codex: { url: 'ws://127.0.0.1:' + server.address().port, token: 'fake', managed: true },
    signal: f.stop.signal,
  };
}

for (const wrong of [false, true]) {
  test(
    'explicit resume verifies the native result and deduplicates activation, mismatch=' + wrong,
    async (t) => {
      const f = fixture(t);
      const { id } = f.add();
      const online = await peer(t, f, id, wrong);
      await f.start();
      await f.run();
      let allow;
      f.wake = () =>
        new Promise((resolve) => {
          allow = () => resolve(online);
        });
      const old = f.target();
      const pending = f.run(resume);
      assert.equal((await f.run(resume)).reason, 'busy');
      allow();
      const result = await pending;
      assert.equal(f.wakes, 1);
      assert.deepEqual(
        f.calls.filter((c) => c.method === 'thread/resume').map((c) => c.params),
        [{ threadId: id }],
      );
      assert.equal(
        f.calls.some((c) => c.method === 'thread/start' || c.method === 'turn/start'),
        false,
      );
      if (wrong) {
        assert.equal(result.state, 'rejected');
        assert.equal(result.resumedRuntimeId, undefined);
        assert.equal(f.remembered, undefined);
        return;
      }
      assert.equal(result.state, 'applied');
      assert.equal(result.resumedRuntimeId, f.target().runtimeId);
      assert.notEqual(result.resumedRuntimeId, old.runtimeId);
      assert.deepEqual(f.remembered, [id, old.workspaceId]);
      assert.equal(f.updates.at(-1).session.capabilities.access.sandbox, 'readOnly');
      assert.equal((await f.run({ kind: 'open' }, old)).reason, 'stale_target');
      assert.equal((await f.run(resume)).reason, 'stale_target');
    },
  );
}

test('a later native peer supersedes offline targets without waking or creating threads', async (t) => {
  const f = fixture(t);
  const { id } = f.add();
  await f.start();
  const old = f.target();
  f.peer = await peer(t, f, id);
  await f.adapter.discover();
  assert.notEqual(f.target().runtimeId, old.runtimeId);
  assert.equal((await f.run(resume, old)).state, 'rejected');
  assert.equal(f.wakes, 0);
  assert.ok(!f.calls.some((c) => c.method === 'thread/resume'));
});

test('closed WAL databases stay untouched and active WAL changes invalidate the offline catalog', async (t) => {
  const f = fixture(t);
  const db = path.join(f.home, 'state_5.sqlite');
  f.db.exec('PRAGMA journal_mode=WAL');
  const { id } = f.add({});
  f.db.close();
  const before = fs.readdirSync(f.home).sort();
  const { CodexIndex } = require('../dist/codex-index');
  const index = new CodexIndex();
  const [entry] = index.scan();
  assert.equal(entry.id, id);
  assert(index.matches(entry));
  assert.deepEqual(fs.readdirSync(f.home).sort(), before);
  const writer = new DatabaseSync(db);
  try {
    writer.prepare('UPDATE threads SET archived=1 WHERE id=?').run(id);
    assert(fs.statSync(db + '-wal').size > 0);
    assert(!index.matches(entry));
    assert.deepEqual(index.scan(), []);
  } finally {
    writer.close();
  }
  fs.writeFileSync(db + '-wal', 'broken tail');
  assert.throws(() => index.scan(), /Unsettled/);
  assert(!fs.existsSync(db + '-shm'));
});
