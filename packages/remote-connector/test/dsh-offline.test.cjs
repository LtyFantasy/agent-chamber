'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, dirname } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const zlib = require('node:zlib');
const { updateSchema } = require('@agent-chamber/remote-protocol');
const { workspaceGrants } = require('../dist/pairing');
const { DshAdapter } = require('../dist/dsh');
const { prepareDesktop } = require('../dist/dsh-desktop');
const launch = require('../dist/dsh-launch');
const native = { skip: !zlib.zstdCompressSync };
const desktop = process.platform === 'win32';
const createdAt = Date.now();
const sessionId = () => 'session-' + randomUUID();
const frame = (rows) =>
  zlib.zstdCompressSync(Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n'), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'dsh-offline-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const profile = join(home, '.dsh', 'profiles', desktop ? 'desktop' : 'web');
  const storage = join(home, '.dsh', 'storages');
  const cwd = join(home, 'project A一');
  for (const dir of [profile, cwd, storage]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    join(profile, 'package.json'),
    JSON.stringify({
      name: desktop ? 'dsh-profile-desktop' : 'dsh-profile-web',
      dsh: {
        profile: {
          bundles: [desktop ? '@deepseek-ai/dsh-desktop-host' : '@deepseek-ai/dsh-web-app'],
        },
      },
    }),
  );
  const file = prepareDesktop(home);
  const grants = workspaceGrants([cwd], 'deepseek-harness');
  const archive = (ids) =>
    fs.writeFileSync(
      join(storage, 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: { archivedSessionIds: ids },
      }),
      { mode: 0o600 },
    );
  archive([]);
  function record({ id = sessionId(), turns = 1, header = {}, extra = [] } = {}) {
    const h = {
      type: 'session',
      id,
      cwd,
      createdAt,
      version: 4,
      delegationDepth: 0,
      isSeeded: false,
      ...header,
    };
    const key = h.cwd
      .replace(/[\\/:]+/g, '-')
      .replace(/^-+/, '')
      .replace(
        /[^A-Za-z0-9._-]/g,
        (ch) => '~' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'),
      );
    const dir = join(home, '.dsh', 'sessions', '--' + key.slice(0, 251) + '--', id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, 'session.v4.jsonl.zstd');
    const events = [];
    const parts = [frame([h])];
    const add = (type, data) =>
      events.push({ seq: events.length, time: createdAt + events.length, type, data });
    const text = (text) => ({ type: 'text', text });
    for (let turn = 1; turn <= turns; turn++) {
      const start = events.length;
      add('turn/start', { turn });
      add('user/message', { source: { kind: 'runtime-context' }, content: [text('SECRET')] });
      add('user/message', {
        source: { kind: 'user' },
        content: [text('q' + turn), { type: 'image', url: 'SECRET' }],
      });
      add('assistant/message', {
        turn,
        step: 1,
        message: { content: [{ type: 'thinking', text: 'SECRET' }, text('a' + turn)] },
      });
      add('turn/end', { turn, reason: { kind: 'completed' } });
      parts.push(frame(events.slice(start)));
    }
    for (const [type, data] of extra) {
      add(type, data);
      parts.push(frame(events.slice(-1)));
    }
    const bytes = Buffer.concat(parts);
    fs.writeFileSync(path, bytes, { mode: 0o600 });
    fs.writeFileSync(join(dir, 'session.lock'), '', { mode: 0o600 });
    return { path, id, h, dir, bytes, events };
  }
  const frames = [],
    remembered = [],
    lost = [];
  async function start(enabled = true, resolve) {
    const adapter = new DshAdapter(
      grants,
      { remember: (...args) => remembered.push(args), wasOpened: () => false },
      () => lost.push(true),
      resolve,
      undefined,
      home,
      enabled,
    );
    t.after(() => adapter.close());
    await adapter.start(async (u) => frames.push(updateSchema.parse(u)));
    await adapter.discover();
    return adapter;
  }
  const run = (adapter, target, action, control, overrides = {}) =>
    adapter.execute(
      {
        target,
        action,
        commandId: randomUUID(),
        expiresAt: new Date(Date.now() + 10000).toISOString(),
        ...overrides,
      },
      control,
    );
  return {
    file,
    record,
    home,
    cwd,
    storage,
    grants,
    archive,
    frames,
    remembered,
    lost,
    start,
    run,
  };
}

function target(session) {
  const { nativeId, workspaceId, installationId, runtimeId } = session;
  return { nativeId, workspaceId, installationId, runtimeId };
}

function stub(t, start) {
  const old = { ...launch };
  t.after(() => Object.assign(launch, old));
  launch.dshLauncher = async () => ({ bin: 'fixture', identity: 'fixture' });
  launch.launchDsh = start;
}

async function host(t, f, r, options = {}) {
  const plugin = require(join(dirname(f.file), 'host.cjs'));
  let release;
  const agent = { session: { id: r.id, header: r.h }, model: { current: () => undefined } };
  const svc = {
    async list() {
      return { items: options.items ?? [{ sessionId: r.id, cwd: f.cwd, updatedAt: createdAt }] };
    },
    async *follow(request, signal) {
      yield {
        type: 'snapshot',
        header: options.header ?? r.h,
        projections: { values: { workingDirectory: f.cwd } },
        cursor: r.events.length - 1,
        records: r.events.map((event) => ({ event })),
        hasMore: false,
      };
      if (!signal.aborted)
        await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
    },
    async resolveAgent() {
      options.claim?.();
      return options.busy ? { error: 'writer-held' } : { agent };
    },
    async state() {
      return { running: false, pendingInput: [], cursor: r.events.length - 1 };
    },
    async prompt() {
      throw Error('No text allowed during resume');
    },
  };
  plugin.apply({
    sessionController: svc,
    workspaceRegistry: { archivedSessionIds: options.archived ?? [] },
    agents: { get: () => agent },
    sessions: { get: () => undefined },
    on: (name, fn) => {
      if (name === 'dispose') release = fn;
    },
  });
  t.after(() => release?.());
  for (let i = 0; i < 100 && !fs.existsSync(f.file); i++) await delay(10);
  assert.ok(fs.existsSync(f.file));
}

test(
  'RH-21 DSH offline is negotiated, reads only the authoritative generation and paginates visible messages',
  native,
  async (t) => {
    const f = fixture(t),
      r = f.record({ turns: 34 });
    fs.writeFileSync(join(r.dir, 'session.v3.jsonl.zstd'), 'old migration');
    fs.writeFileSync(join(r.dir, 'session.v5.jsonl.zstd.partial'), 'not committed');
    const old = await f.start(false);
    assert.equal(f.frames.length, 0);
    await old.close();
    let starts = 0;
    stub(t, async () => {
      starts++;
      return false;
    });
    const a = await f.start();
    assert.equal(f.frames.length, 1);
    const catalog = f.frames[0].session,
      ref = target(catalog);
    assert.equal(catalog.capabilities.offline, 'catalog');
    assert.deepEqual(catalog.directory, {
      os: process.platform,
      cwd: r.h.cwd,
      createdAt: new Date(r.h.createdAt).toISOString(),
      origin: false,
    });
    assert.deepEqual(f.frames[0].messages, []);
    assert.equal((await f.run(a, ref, { kind: 'open', resume: true })).state, 'rejected');
    assert.equal((await f.run(a, ref, { kind: 'open' })).state, 'applied');
    const page = f.frames.at(-1);
    assert.equal(page.session.capabilities.offline, 'history');
    assert.deepEqual(page.session.directory, catalog.directory);
    assert.equal(page.messages.length, 64);
    assert.equal(page.messages[0].messageId, 'user:12');
    assert.equal(page.messages.at(-1).messageId, 'assistant:34:1');
    assert(!JSON.stringify(page).includes('SECRET'));
    assert.equal(page.session.capabilities.send, false);
    assert.equal(page.session.capabilities.resume, true);
    assert.equal(page.turnOutcomes, undefined);
    assert.deepEqual(a.presence(), []);
    await a.discover();
    assert.equal(f.frames.at(-1), page);
    const history = { kind: 'open', historyPage: page.session.capabilities.historyPage };
    assert.ok(history.historyPage);
    assert.equal((await f.run(a, ref, { ...history, resume: true })).state, 'rejected');
    assert.equal((await f.run(a, ref, history)).state, 'applied');
    assert.deepEqual(
      f.frames.at(-1).messages.map((m) => m.text),
      ['q1\n[图片]', 'a1', 'q2\n[图片]', 'a2'],
    );
    assert(!f.frames.at(-1).session.capabilities.historyPage);
    assert.equal((await f.run(a, ref, history)).state, 'rejected');
    assert.equal(
      (await f.run(a, ref, { kind: 'send', mode: 'auto', text: 'hidden' })).state,
      'rejected',
    );
    assert.equal(starts, 0);
    assert.deepEqual(f.remembered, []);
    assert.deepEqual(fs.readFileSync(r.path), r.bytes);
  },
);

test(
  'DSH excludes archive, subagents, stale formats, links, shadow IDs, and ungranted projects',
  native,
  async (t) => {
    const f = fixture(t);
    const ok = f.record(),
      archived = f.record(),
      future = f.record(),
      duplicate = f.record(),
      linked = f.record();
    f.archive([archived.id]);
    f.record({ header: { parentSession: ok.id, origin: 'subagent' } });
    f.record({ header: { origin: 'side' } });
    f.record({ header: { version: 3 } });
    const foreign = join(f.home, 'other');
    fs.mkdirSync(foreign);
    f.record({ header: { cwd: foreign } });
    f.record({ id: duplicate.id, header: { cwd: foreign } });
    fs.writeFileSync(join(future.dir, 'session.v10.jsonl.zstd'), 'newer');
    fs.linkSync(linked.path, join(linked.dir, 'alias'));
    const a = await f.start();
    assert.deepEqual(
      f.frames.map((u) => u.session.nativeId),
      [ok.id],
    );
    const ref = target(f.frames[0].session);
    f.archive([ok.id, archived.id]);
    assert.equal((await f.run(a, ref, { kind: 'open' })).state, 'rejected');
    await a.discover();
    assert.equal(f.frames.at(-1).session.phase, 'unknown');
  },
);

test(
  'DSH truncation, corrupt checksums and workspace changes never publish partial history',
  native,
  async (t) => {
    const f = fixture(t);
    const short = f.record(),
      bad = f.record();
    f.record({ extra: [['workspace-root/change', { cwd: f.home }]] });
    fs.truncateSync(short.path, short.bytes.length - 1);
    bad.bytes[bad.bytes.length - 1] ^= 1;
    fs.writeFileSync(bad.path, bad.bytes);
    const a = await f.start();
    assert.equal(f.frames.length, 3);
    for (const u of f.frames.slice())
      assert.equal((await f.run(a, target(u.session), { kind: 'open' })).state, 'rejected');
    assert.equal(f.frames.length, 3);
    assert(f.frames.every((u) => !u.messages.length));
  },
);

test(
  'DSH stale descriptor falls back to disk while changed logs, leases and grants cannot launch',
  native,
  async (t) => {
    const f = fixture(t),
      r = f.record();
    fs.writeFileSync(f.file, JSON.stringify({ host: randomUUID(), key: randomUUID(), version: 1 }));
    let starts = 0;
    stub(t, async () => {
      starts++;
      return false;
    });
    const a = await f.start(),
      ref = target(f.frames[0].session);
    const resume = { kind: 'open', resume: true };
    assert.equal((await f.run(a, ref, { kind: 'open' })).state, 'applied');
    assert.equal((await f.run(a, ref, { ...resume, text: 'not a prompt' })).state, 'rejected');
    assert.equal(
      (await f.run(a, ref, resume, undefined, { expiresAt: new Date(1).toISOString() })).state,
      'rejected',
    );
    assert.equal((await f.run(a, ref, resume, () => false)).state, 'rejected');
    assert.equal((await f.run(a, { ...ref, workspaceId: randomUUID() }, resume)).state, 'rejected');
    assert.equal((await f.run(a, ref, resume, undefined, { notification: {} })).state, 'rejected');
    fs.appendFileSync(
      r.path,
      frame([
        { type: 'session/title', seq: r.events.length, time: createdAt, data: { title: 'new' } },
      ]),
    );
    assert.equal((await f.run(a, ref, resume)).state, 'rejected');
    await a.discover();
    assert.notEqual(f.frames.at(-1).session.runtimeId, ref.runtimeId);
    assert.equal((await f.run(a, ref, { kind: 'open' })).state, 'rejected');
    assert.equal(starts, 0);
    assert.deepEqual(f.lost, []);
  },
);

test(
  'DSH does not trust a duplicate created after discovery or an unapproved project',
  native,
  async (t) => {
    const f = fixture(t),
      r = f.record();
    const denied = await f.start(true, () => undefined);
    assert.deepEqual(f.frames, []);
    await denied.close();
    const a = await f.start(),
      ref = target(f.frames[0].session);
    const other = join(f.home, 'duplicate');
    fs.mkdirSync(other);
    f.record({ id: r.id, header: { cwd: other } });
    assert.equal((await f.run(a, ref, { kind: 'open' })).state, 'rejected');
    assert.equal(f.frames.length, 1);
  },
);

test(
  'DSH reads large Zstandard blocks and drops stale files without writing a repaired suffix',
  native,
  async (t) => {
    const f = fixture(t),
      r = f.record({
        extra: [
          [
            'user/message',
            {
              source: { kind: 'user' },
              content: [
                { type: 'file', url: 'SECRET' },
                {
                  type: 'text',
                  text: require('node:crypto').randomBytes(240000).toString('base64'),
                },
              ],
            },
          ],
        ],
      });
    const a = await f.start(),
      ref = target(f.frames[0].session);
    assert.equal((await f.run(a, ref, { kind: 'open' })).state, 'applied');
    const last = f.frames.at(-1).messages.at(-1);
    assert.equal(last.text.length, 32768);
    assert(last.text.startsWith('[文件]\n'));
    assert.equal(last.truncated, true);
    assert.deepEqual(fs.readFileSync(r.path), r.bytes);
    fs.unlinkSync(r.path);
    assert.equal((await f.run(a, ref, { kind: 'open' })).state, 'rejected');
    await a.discover();
    assert.equal(f.frames.at(-1).session.phase, 'unknown');
  },
);

test(
  'DSH reconnect follows an already opened history when the user starts the Host locally',
  native,
  async (t) => {
    const f = fixture(t),
      r = f.record();
    let starts = 0,
      claims = 0;
    stub(t, async () => {
      starts++;
      return false;
    });
    const a = await f.start(),
      ref = target(f.frames[0].session);
    assert.equal((await f.run(a, ref, { kind: 'open' })).state, 'applied');
    await host(t, f, r, { claim: () => claims++ });
    await a.discover();
    for (let i = 0; i < 100 && !f.frames.at(-1).session.capabilities.send; i++) await delay(10);
    const state = f.frames.at(-1).session;
    assert.notEqual(state.runtimeId, ref.runtimeId);
    assert.equal(state.capabilities.send, true);
    assert.equal(starts, 0);
    assert.equal(claims, 0);
    assert.deepEqual(f.remembered, []);
  },
);

test(
  'DSH lease loss during startup never confirms a runtime or repeats an action',
  native,
  async (t) => {
    const f = fixture(t);
    f.record();
    f.record();
    let lease = true,
      starts = 0;
    stub(t, async () => {
      starts++;
      await delay(20);
      lease = false;
      return true;
    });
    const a = await f.start(),
      refs = f.frames.map((u) => target(u.session));
    for (const ref of refs) await f.run(a, ref, { kind: 'open' });
    const resume = { kind: 'open', resume: true };
    const one = f.run(a, refs[0], resume, () => lease);
    const two = await f.run(a, refs[1], resume, () => lease);
    assert.equal(two.reason, 'busy');
    assert.equal((await one).state, 'unknown');
    assert.equal(starts, 1);
    assert.deepEqual(f.remembered, []);
  },
);

test(
  'DSH legacy gateway cannot request native activation on an online catalog',
  native,
  async (t) => {
    const f = fixture(t),
      r = f.record();
    let claims = 0;
    await host(t, f, r, { claim: () => claims++ });
    const a = await f.start(false),
      ref = target(f.frames[0].session);
    assert.equal((await f.run(a, ref, { kind: 'open', resume: true })).state, 'rejected');
    assert.equal(claims, 0);
    assert.equal(f.frames.length, 1);
  },
);

for (const running of [false, true])
  test(
    'DSH resume ' +
      (running ? 'reuses live Host' : 'starts once') +
      ' and verifies the exact session before reporting its runtime',
    native,
    async (t) => {
      const f = fixture(t),
        r = f.record();
      let starts = 0,
        claims = 0;
      const boot = () => host(t, f, r, { claim: () => claims++ });
      stub(t, async (candidate, current) => {
        assert.ok(current());
        starts++;
        await boot();
        return true;
      });
      const a = await f.start();
      const ref = target(f.frames[0].session);
      assert.equal((await f.run(a, ref, { kind: 'open' })).state, 'applied');
      const history = f.frames.at(-1).messages;
      if (running) await boot();
      const resume = { kind: 'open', resume: true };
      const first = f.run(a, ref, resume);
      const second = await f.run(a, ref, resume);
      assert.equal(second.state, 'rejected');
      const result = await first;
      assert.equal(result.state, 'applied');
      assert.notEqual(result.resumedRuntimeId, ref.runtimeId);
      const session = f.frames.at(-1).session;
      assert.equal(session.capabilities.offline, undefined);
      assert.equal(session.capabilities.send, true);
      assert.deepEqual(target(session), { ...ref, runtimeId: result.resumedRuntimeId });
      assert.deepEqual(
        f.frames.filter((u) => !u.session.capabilities.offline).flatMap((u) => u.messages),
        history,
      );
      assert.equal((await f.run(a, ref, resume)).state, 'rejected');
      assert.equal(starts, running ? 0 : 1);
      assert.equal(claims, 1);
      assert.equal(f.remembered.length, 1);
    },
  );

for (const reason of ['changed', 'locked', 'archived', 'absent'])
  test('DSH resume refuses ' + reason + ' native lifecycle', native, async (t) => {
    const f = fixture(t),
      r = f.record();
    let claims = 0,
      starts = 0;
    stub(t, async () => {
      starts++;
      return false;
    });
    const a = await f.start(),
      ref = target(f.frames[0].session);
    await f.run(a, ref, { kind: 'open' });
    await host(t, f, r, {
      header: reason === 'changed' ? { ...r.h, createdAt: createdAt + 1 } : r.h,
      busy: reason === 'locked',
      archived: reason === 'archived' ? [r.id] : [],
      items: reason === 'absent' ? [] : undefined,
      claim: () => claims++,
    });
    const result = await f.run(a, ref, { kind: 'open', resume: true });
    assert.notEqual(result.state, 'applied');
    assert.equal(result.resumedRuntimeId, undefined);
    assert.equal(starts, 0);
    assert.equal(claims, reason === 'locked' ? 1 : 0);
    assert.equal(f.remembered.length, 0);
    assert(!f.frames.some((u) => u.session.capabilities.send));
  });
