const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join, parse } = require('node:path');
const { WebSocketServer } = require('ws');
const { deviceFrameSchema } = require('@agent-chamber/remote-protocol');
const { registeredAdapter, withTransports } = require('../dist/adapters');
const { CodexAdapter } = require('../dist/codex');
const { Lease } = require('../dist/connector');
const { ProjectCatalog } = require('../dist/discovery');
const { Journal } = require('../dist/journal');
const { KimiAdapter } = require('../dist/kimi');
const { KapHost } = require('../dist/kimi-kap');
const { MediaRelay } = require('../dist/media-relay');
const { automaticSelection, workspaceGrants } = require('../dist/pairing');

const all = { mode: 'all', revision: 1, excludedHarnesses: [], excludedProjects: [] };
const noop = () => {};

function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'rh08b-')));
  const root = join(home, 'one', 'project');
  const other = join(home, 'two', 'project');
  for (const dir of [root, other]) mkdirSync(dir, { recursive: true });
  const file = join(home, 'journal.sqlite');
  const args = [file, randomUUID(), randomBytes(32).toString('base64')];
  let journal = new Journal(...args, true);
  t.after(() => {
    journal.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    home,
    root,
    other,
    file,
    journal,
    reopen() {
      journal.close();
      journal = new Journal(...args);
      return journal;
    },
  };
}

test('automatic scope is opt-in for existing devices and both Kimi clients can be selected', () => {
  assert.deepEqual(automaticSelection(), { excludedHarnesses: [] });
  assert.deepEqual(automaticSelection('kimi-web,kimi-desktop'), {
    excludedHarnesses: ['codex', 'deepseek-harness', 'claude-code'],
  });
  assert.deepEqual(automaticSelection('codex'), {
    excludedHarnesses: ['kimi-desktop', 'kimi-web', 'deepseek-harness', 'claude-code'],
  });
  for (const bad of ['', 'codex,codex', 'kimi', 'codex,'])
    assert.throws(() => automaticSelection(bad));
  assert.throws(() => new ProjectCatalog([], {}, undefined, noop));
  assert.throws(() => new ProjectCatalog([], {}, { ...all, mode: 'selected' }, noop));
});

test('fixed grants expand only on all, preserve IDs and create=false, protect identities on disk and replay', (t) => {
  const f = fixture(t);
  const initial = workspaceGrants([f.root]);
  initial[0].view.create = false;
  const snapshot = structuredClone(initial);
  const old = new ProjectCatalog(initial, f.journal, undefined, noop);
  assert.deepEqual(old.current(), [initial[0].view]);
  assert.equal(old.resolve('codex', f.other), undefined);
  const enabled = new ProjectCatalog(initial, f.journal, all, noop);
  const a = enabled.resolve('codex', f.root);
  const b = enabled.resolve('codex', f.other);
  const c = enabled.resolve('kimi-desktop', f.root);
  assert.deepEqual(initial, snapshot);
  assert.deepEqual(a.view, { ...snapshot[0].view, projectId: c.view.projectId });
  assert.notEqual(a.view.workspaceId, c.view.workspaceId);
  assert.notEqual(a.view.installationId, c.view.installationId);
  assert.equal(a.view.installationId, b.view.installationId);
  assert.notEqual(a.view.projectId, b.view.projectId);
  assert.equal(a.view.label, b.view.label);
  assert.deepEqual(Object.keys(c.view).sort(), [
    'create',
    'harness',
    'installationId',
    'label',
    'projectId',
    'workspaceId',
  ]);
  assert.equal(readFileSync(f.file).includes(f.home), false);
  const journal = f.reopen();
  const restricted = new ProjectCatalog(
    initial,
    journal,
    {
      ...all,
      revision: 2,
      excludedProjects: [a.view.projectId],
      excludedHarnesses: ['kimi-web'],
    },
    assert.fail,
  );
  assert.deepEqual(restricted.current(), [b.view]);
  assert.equal(restricted.resolve('codex', f.root), undefined);
  assert.equal(restricted.resolve('kimi-desktop', f.root), undefined);
  assert.equal(restricted.resolve('kimi-web', f.other), undefined);
  assert.deepEqual(restricted.resolve('codex', f.other).view, b.view);
  const restored = new ProjectCatalog(initial, journal, all, assert.fail);
  assert.deepEqual(restored.resolve('codex', f.root).view, a.view);
  for (const bad of [
    'relative',
    '\\\\network\\share\\a',
    '//network/share/a',
    parse(f.home).root,
    f.file,
  ]) {
    assert.equal(restored.resolve('codex', bad), undefined);
  }
  const moved = join(f.home, 'original');
  renameSync(f.root, moved);
  mkdirSync(f.root);
  assert.equal(restored.resolve('codex', f.root), undefined);
  assert.equal(restored.resolve('kimi-web', moved), undefined);
  assert.equal(restored.permitted(a.view), false);
  assert.equal(restored.permitted(b.view), true);
});

test('a returning volume is announced once after a handshake without the project', (t) => {
  const f = fixture(t);
  const view = new ProjectCatalog([], f.journal, all, noop).resolve('codex', f.root).view;
  const moved = join(f.home, 'temporarily-offline');
  renameSync(f.root, moved);
  const updates = [];
  const catalog = new ProjectCatalog([], f.journal, all, (w) => updates.push(w));
  assert.deepEqual(catalog.current(), []);
  renameSync(moved, f.root);
  for (let i = 0; i < 2; i++)
    assert.equal(catalog.resolve('codex', f.root).view.workspaceId, view.workspaceId);
  assert.deepEqual(updates, [view]);
});

test('automatic desktop can join after the device is connected and stays on one bridge', async () => {
  const controller = new AbortController();
  let begin,
    starts = 0;
  await withTransports(
    [],
    { signal: controller.signal, codex: 'desktop' },
    async (_, source) => {
      assert.equal(starts, 0);
      source.enable();
      assert.equal(source(), undefined);
      const peer = { signal: controller.signal, codex: { url: 'local', token: 'fixture' } };
      const active = begin(peer);
      source.enable();
      assert.equal(source(), peer);
      assert.equal(starts, 1);
      controller.abort();
      await active;
      assert.equal(source(), undefined);
    },
    async (_, run) => {
      starts++;
      const waiting = Promise.withResolvers();
      begin = async (peer) => {
        await run(peer);
        waiting.resolve();
      };
      await waiting.promise;
    },
  );
});

test('Codex pages without a cwd, adds late projects, excludes archives and subagents without reading bodies', async (t) => {
  const f = fixture(t);
  const discovered = [];
  const catalog = new ProjectCatalog([], f.journal, all, (view) => discovered.push(view));
  const grants = new Map(catalog.slots()).get('codex');
  const adapter = new CodexAdapter(
    {},
    grants,
    f.journal,
    assert.fail,
    undefined,
    undefined,
    (path) => catalog.resolve('codex', path),
  );
  const seen = [];
  const thread = {
    id: 'one',
    cwd: f.root,
    status: { type: 'notLoaded' },
    turns: [],
    updatedAt: 1700000000,
  };
  const second = [];
  const cursors = [];
  adapter.publish = async (update) => seen.push(update.session.nativeId);
  adapter.rpc = {
    close: noop,
    async call(method, params) {
      if (method === 'thread/loaded/list') return { data: ['private'] };
      assert.equal(method, 'thread/list');
      assert.equal('cwd' in params, false);
      assert.equal(params.archived, false);
      cursors.push(params.cursor);
      if (params.cursor) return { data: second };
      return {
        data: [
          thread,
          { ...thread, id: 'archived', archived: true, cwd: f.other },
          { ...thread, id: 'private', ephemeral: true, cwd: f.other },
          { ...thread, id: 'child', parentThreadId: 'one', cwd: f.other },
          { ...thread, id: 'sub', source: { subAgent: {} }, cwd: f.other },
        ],
        nextCursor: 'next',
      };
    },
  };
  t.after(() => adapter.close());
  await adapter.discover();
  assert.deepEqual(seen, ['one']);
  assert.equal(discovered.length, 1);
  second.push({ ...thread, id: 'two', cwd: f.other });
  await adapter.discover();
  assert.deepEqual(seen, ['one', 'two']);
  assert.deepEqual(cursors, [null, 'next', null, 'next']);
  assert.equal(discovered.length, 2);
});

test('shared Kimi profile routes client_kind once, independent of response order and reconnects', async (t) => {
  const f = fixture(t);
  const catalog = new ProjectCatalog([], f.journal, all, noop);
  const groups = new Map(catalog.slots());
  const desktop = 'session_' + randomUUID();
  const web = 'session_' + randomUUID();
  const legacy = 'session_' + randomUUID();
  const webOnly = 'session_' + randomUUID();
  const base = {
    cwd: f.root,
    workspace_root: f.root,
    workspace_id: 'wd_test',
    archived: false,
    updated_at: new Date().toISOString(),
  };
  const clients = new Map();
  const seen = [];
  t.mock.method(KapHost, 'connect', async (home, harness) => {
    assert.ok(['kimi-web', 'kimi-desktop'].includes(harness));
    assert.equal(home, f.home);
    return {
      close: noop,
      verify: async () => {},
      async api(route) {
        if (route === 'workspaces') return { items: [{ id: 'wd_test', root: f.root }] };
        assert.match(route, /^sessions\?view=flat&archived=false/);
        return {
          items: [
            { ...base, id: desktop, client_kind: 'desktop' },
            { ...base, id: web, client_kind: 'cli/web' },
            { ...base, id: legacy },
            ...(harness === 'kimi-web' ? [{ ...base, id: webOnly }] : []),
            { ...base, id: 'session_' + randomUUID(), client_kind: null },
          ],
        };
      },
    };
  });
  for (const harness of ['kimi-web', 'kimi-desktop']) {
    const client = new KimiAdapter(
      groups.get(harness),
      f.journal,
      undefined,
      undefined,
      catalog.kimi(harness, f.home),
    );
    clients.set(harness, client);
    t.after(() => client.close());
    await client.start(async (u) => seen.push([harness, u.session.nativeId]));
    await client.discover();
  }
  await clients.get('kimi-web').discover();
  await clients.get('kimi-desktop').discover();
  await clients.get('kimi-web').discover();
  assert.deepEqual(seen, [
    ['kimi-web', web],
    ['kimi-desktop', desktop],
    ['kimi-desktop', legacy],
    ['kimi-web', webOnly],
  ]);
  const restricted = new ProjectCatalog(
    [],
    f.journal,
    { ...all, excludedHarnesses: ['kimi-web'] },
    noop,
  );
  const only = restricted.kimi('kimi-desktop', f.home);
  assert.equal(only.owns(only.resolve(f.root), web, 'cli/web'), false);
  assert.equal(only.owns(only.resolve(f.root), desktop, 'desktop'), true);
  assert.equal(only.owns(only.resolve(f.root), legacy, undefined), true);
  assert.equal(only.owns(only.resolve(f.root), webOnly, undefined), false);
});

test('unlabelled Kimi sessions bind once across host availability, exclusions and restarts', (t) => {
  const f = fixture(t);
  const id = () => 'session_' + randomUUID();
  const pending = id(),
    offline = id(),
    created = id();
  const catalog = new ProjectCatalog([], f.journal, all, noop);
  const web = catalog.kimi('kimi-web', f.home);
  const desktop = catalog.kimi('kimi-desktop', f.home);
  const w = web.resolve(f.root);
  const d = desktop.resolve(f.root);
  web.connected(true);
  assert.equal(web.owns(w, pending, undefined), false);
  desktop.connected(true);
  assert.equal(desktop.owns(d, pending, undefined), true);
  assert.equal(web.owns(w, created, undefined, true), true);
  assert.equal(desktop.owns(d, created, undefined), false);
  desktop.connected(false);
  assert.equal(web.owns(w, pending, undefined), false);
  assert.equal(web.owns(w, offline, undefined), true);
  const journal = f.reopen();
  const next = new ProjectCatalog([], journal, all, noop);
  const again = next.kimi('kimi-desktop', f.home);
  const grant = again.resolve(f.root);
  again.connected(true);
  assert.equal(again.owns(grant, pending, undefined), true);
  assert.equal(again.owns(grant, offline, undefined), false);
  assert.equal(again.owns(grant, created, undefined), false);
  assert.equal(again.owns(grant, pending, 'invalid'), false);
  const restricted = new ProjectCatalog(
    [],
    journal,
    {
      ...all,
      excludedHarnesses: ['kimi-desktop'],
    },
    noop,
  );
  const standalone = restricted.kimi('kimi-web', f.home);
  const only = standalone.resolve(f.root);
  standalone.connected(true);
  assert.equal(standalone.owns(only, id(), undefined), true);
  assert.equal(standalone.owns(only, id(), 'desktop'), false);
  assert.equal(standalone.owns(only, pending, undefined), false);
  assert.equal(standalone.owns(only, offline, undefined), true);
});

test('a fixed non-Kimi client in the same directory cannot claim Kimi sessions', (t) => {
  for (const client of ['deepseek-harness', 'claude-code']) {
    const f = fixture(t);
    const initial = workspaceGrants([f.root], client);
    const catalog = new ProjectCatalog(initial, f.journal, all, noop, true, true);
    const kimi = catalog.kimi('kimi-desktop', f.home);
    const grant = kimi.resolve(f.root);
    assert.equal(kimi.owns(grant, randomUUID(), 'desktop'), true);
    assert.equal(kimi.owns(grant, randomUUID(), undefined), true);
    const other = catalog.resolve(client, f.root);
    assert.equal(grant.view.projectId, other.view.projectId);
    assert.notEqual(grant.view.workspaceId, other.view.workspaceId);
  }
});

test('a fixed Kimi installation retains its unlabelled sessions when discovery expands', (t) => {
  const f = fixture(t);
  const initial = workspaceGrants([f.root], 'kimi-web');
  const catalog = new ProjectCatalog(initial, f.journal, all, noop);
  const desktop = catalog.kimi('kimi-desktop', f.home);
  const web = catalog.kimi('kimi-web', f.home);
  const id = 'session_' + randomUUID();
  desktop.connected(true);
  web.connected(true);
  assert.equal(desktop.owns(desktop.resolve(f.root), id, undefined), false);
  assert.equal(web.owns(web.resolve(f.root), id, undefined), true);
  assert.equal(f.journal.kimiOwner(id), initial[0].view.installationId);
});
test(
  'new scope precedes replay, skips denied seqs and suppresses old receipts and media',
  { timeout: 8000 },
  async (t) => {
    const f = fixture(t);
    const journal = f.journal;
    const catalog = new ProjectCatalog([], journal, all, noop);
    const hidden = catalog.resolve('codex', f.root).view;
    const visible = catalog.resolve('codex', f.other).view;
    const restricted = { ...all, revision: 2, excludedProjects: [hidden.projectId] };
    const endpoint = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(endpoint, 'listening');
    const config = { server: 'http://127.0.0.1:' + endpoint.address().port, token: randomUUID() };
    const media = new MediaRelay(config, journal);
    const controller = new AbortController();
    const adapter = registeredAdapter(
      [],
      () => undefined,
      journal,
      media,
      assert.fail,
      assert.fail,
      noop,
      f.home,
    );
    t.after(async () => {
      controller.abort();
      for (const client of endpoint.clients) client.terminate();
      endpoint.close();
      await adapter.close();
    });
    await adapter.start(assert.fail);
    adapter.configure(all, noop);
    const lease = new Lease(
      adapter,
      journal,
      controller.signal,
      noop,
      assert.fail,
      new Map(),
      media,
    );
    const uploads = [];
    const queued = (view, title) => {
      const { workspaceId, installationId } = view;
      const id = randomUUID();
      const session = {
        workspaceId,
        installationId,
        nativeId: title,
        runtimeId: 'runtime',
        title,
        updatedAt: new Date().toISOString(),
        phase: 'idle',
        turnId: null,
        approvals: [],
        capabilities: { send: false, busySend: 'none', stop: false, approve: false, resume: true },
      };
      journal.enqueue({ session, messages: [] });
      media.schedule(id, {
        bytes: 1,
        upload: async () => {
          uploads.push(title);
        },
        failed: assert.fail,
      });
      media.committed({ session, messages: [{ attachments: [{ id }] }] }, journal.highWater);
      const commandId = randomUUID();
      journal.claim(commandId, session);
      journal.finish({ commandId, state: 'applied' });
      return commandId;
    };
    const blocked = queued(hidden, 'classified');
    const permitted = queued(visible, 'allowed');
    const old = randomUUID();
    journal.claim(old);
    journal.finish({ commandId: old, state: 'applied' });
    const frames = [];
    endpoint.on('connection', (socket, request) => {
      assert.equal(request.headers['x-chamber-discovery'], '1');
      socket.on('message', (raw) => {
        const frame = deviceFrameSchema.parse(JSON.parse(raw.toString()));
        frames.push(frame);
        const send = (data) => socket.send(JSON.stringify(data));
        if (frame.type === 'hello') {
          assert.deepEqual(frame.workspaces, []);
          send({ type: 'ready', version: 1, discovery: restricted });
        }
        if (frame.type === 'skip' || frame.type === 'update')
          send({ type: 'ack', streamId: frame.streamId, seq: frame.seq });
        if (frame.type === 'ping') send({ type: 'pong' });
        if (frame.type === 'receipt') {
          assert.equal(frame.receipt.commandId, permitted);
          controller.abort();
        }
      });
    });
    assert.equal(await lease.connect(config, noop, assert.fail), 'closed');
    assert.deepEqual(
      frames.map((frame) => frame.type),
      ['hello', 'catalog', 'skip', 'update', 'receipt'],
    );
    assert.deepEqual(frames[1].workspaces, [visible]);
    assert.deepEqual(frames[2], { type: 'skip', streamId: journal.streamId, seq: 1 });
    assert.equal(frames[3].seq, 2);
    assert.equal(journal.next(0), undefined);
    for (const value of ['classified', hidden.workspaceId, hidden.projectId, blocked, old, f.home])
      assert.equal(JSON.stringify(frames).includes(value), false);
    assert.deepEqual(uploads, ['allowed']);
  },
);

for (const enabled of [false, true]) {
  test(
    'replays local history only with explicit negotiation: ' + enabled,
    { timeout: 8000 },
    async (t) => {
      const f = fixture(t);
      const { journal } = f;
      const view = new ProjectCatalog([], journal, all, noop).resolve('codex', f.root).view;
      const endpoint = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await once(endpoint, 'listening');
      const config = { server: 'http://127.0.0.1:' + endpoint.address().port, token: randomUUID() };
      const controller = new AbortController();
      t.after(() => {
        controller.abort();
        for (const client of endpoint.clients) client.terminate();
        endpoint.close();
      });
      let negotiated;
      const adapter = {
        workspaces: [],
        canShare: (s) =>
          s.workspaceId === view.workspaceId && s.installationId === view.installationId,
        configure: (_policy, _announce, _dsh, _claude, offline) => {
          negotiated = offline;
        },
        announce: noop,
        presence: () => [],
      };
      const lease = new Lease(
        adapter,
        journal,
        controller.signal,
        noop,
        assert.fail,
        new Map(),
        new MediaRelay(config, journal),
      );
      const session = {
        installationId: view.installationId,
        workspaceId: view.workspaceId,
        nativeId: 'native',
        runtimeId: 'old',
        updatedAt: new Date().toISOString(),
        title: 'private',
        phase: 'unloaded',
        turnId: null,
        approvals: [],
        capabilities: {
          offline: 'history',
          send: false,
          approve: false,
          busySend: 'none',
          stop: false,
          resume: true,
        },
      };
      const claude = {
        session: {
          ...session,
          capabilities: { ...session.capabilities, offline: undefined, claude: 'history' },
        },
        messages: [],
      };
      journal.enqueue({ session, messages: [] });
      const commandId = randomUUID();
      journal.claim(commandId, session);
      journal.finish({ commandId, state: 'applied', resumedRuntimeId: 'live' });
      const frames = [];
      endpoint.on('connection', (socket, request) => {
        assert.equal(request.headers['x-chamber-offline'], '1');
        socket.on('message', (raw) => {
          const frame = deviceFrameSchema.parse(JSON.parse(raw.toString()));
          frames.push(frame);
          if (frame.type === 'hello')
            socket.send(
              JSON.stringify({
                type: 'ready',
                version: 1,
                discovery: all,
                ...(enabled && { offline: true }),
              }),
            );
          if (frame.type === 'skip' || frame.type === 'update')
            socket.send(JSON.stringify({ type: 'ack', streamId: frame.streamId, seq: frame.seq }));
          if (frame.type === 'receipt') controller.abort();
        });
      });
      assert.equal(await lease.connect(config, noop, assert.fail), 'closed');
      assert.equal(negotiated === true, enabled);
      assert.equal(
        lease.projection(claude).session.capabilities.offline,
        enabled ? 'history' : undefined,
      );
      assert.deepEqual(
        frames.map((f) => f.type),
        ['hello', enabled ? 'update' : 'skip', 'receipt'],
      );
      assert.equal(frames[2].receipt.resumedRuntimeId, enabled ? 'live' : undefined);
      assert.equal(JSON.stringify(frames).includes('private'), enabled);
      assert.equal(journal.next(0), undefined);
    },
  );
}
