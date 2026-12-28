const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join, dirname } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { updateSchema, topicReminder } = require('@agent-chamber/remote-protocol');
const { ProjectCatalog } = require('../dist/discovery');
const { DshProjection } = require('../dist/dsh-projection');
const { prepareDesktop, descriptor } = require('../dist/dsh-desktop');
const { workspaceGrants, grantedHarnesses } = require('../dist/pairing');
const { DshAdapter } = require('../dist/dsh');
const { DshPipe } = require('../dist/dsh-pipe');
const hostOS = { skip: !['win32', 'linux', 'darwin'].includes(process.platform) };
const desktop = process.platform === 'win32';
const now = Date.now();
const catalog = {
  installationId: randomUUID(),
  workspaceId: randomUUID(),
  runtimeId: randomUUID(),
  nativeId: 'session-' + randomUUID(),
  title: 'trial',
  phase: 'unloaded',
  turnId: null,
  approvals: [],
  updatedAt: new Date(now).toISOString(),
};
const event = (type, seq, data) => ({ type, time: now + seq, seq, data });
const row = (type, seq, body) => ({ event: event(type, seq, body) });
const projection = (type, seq, body) => ({ type, time: now + seq, seq, ...body });

test('DSH has an independent grant and requires both a negotiated lease and allowed project', () => {
  const grants = workspaceGrants([__dirname], 'deepseek-harness');
  assert.equal(grantedHarnesses(grants), 'deepseek-harness');
  assert(!grants[0].kimiHome);
  const journal = { discovered: () => [], rememberGrant() {} };
  const policy = { mode: 'all', excludedHarnesses: [], excludedProjects: [], revision: 1 };
  const build = (dsh, p = policy) => new ProjectCatalog([], journal, p, () => {}, dsh);
  assert.equal(build(false).resolve('deepseek-harness', __dirname), undefined);
  assert.equal(
    build(true, { ...policy, excludedHarnesses: ['deepseek-harness'] }).resolve(
      'deepseek-harness',
      __dirname,
    ),
    undefined,
  );
  const all = build(true);
  const other = all.resolve('codex', __dirname),
    dsh = all.resolve('deepseek-harness', __dirname);
  assert.equal(dsh.view.projectId, other.view.projectId);
  assert.notEqual(dsh.view.installationId, other.view.installationId);
  journal.discovered = () => [other, dsh];
  assert.equal(
    build(true, { ...policy, excludedProjects: [other.view.projectId] }).resolve(
      'deepseek-harness',
      __dirname,
    ),
    undefined,
  );
  assert.equal(build(false).permitted(dsh.view), false);
});

test('DSH live stream, paging, interrupt and snapshot cannot duplicate a turn outcome', async () => {
  const frames = [];
  const v = new DshProjection(catalog, (u) => frames.push(updateSchema.parse(u)));
  v.apply({
    kind: 'snapshot',
    events: [
      projection('turn/end', 1, { turn: 1, reason: 'completed' }),
      projection('turn/start', 2, { turn: 2 }),
    ],
    turn: 2,
    more: true,
    info: {
      sandbox: 'workspace-write',
      approval: 'ask',
      model: 'flash',
      effort: 'high',
      limit: 1048576,
      used: 15928,
    },
    partial: { turn: 2, step: 1, id: 'a', text: 'late' },
  });
  const first = frames[0].messages[0];
  assert.equal(v.state.phase, 'active');
  assert.equal(v.state.capabilities.controls.usage.used, 15928);
  assert.equal(first.text, 'late');
  assert.ok(v.state.capabilities.historyPage);
  v.history(
    [
      projection('turn/start', 0, { turn: 1 }),
      projection('sandbox/mode', 1, { sandbox: 'danger-full-access' }),
      projection('turn/end', 2, { turn: 1, reason: 'completed' }),
    ],
    false,
  );
  assert.equal(v.state.capabilities.historyPage, undefined);
  assert.equal(v.state.capabilities.access.sandbox, 'workspaceWrite');
  assert.equal(v.state.turnId, '2');
  v.apply({ kind: 'text', id: 'wrong', text: 'ignore' });
  v.apply({ kind: 'text', id: 'a', text: ' join' });
  await delay(155);
  assert.equal(frames.at(-1).messages[0].text, 'late join');
  v.apply({
    kind: 'event',
    event: projection('assistant/message', 3, { turn: 2, step: 1, text: 'late join' }),
  });
  assert.equal(frames.at(-1).messages[0].messageId, first.messageId);
  v.apply({ kind: 'event', event: projection('approval/asked', 4, { turn: 2 }) });
  assert.equal(v.state.phase, 'approval');
  assert.equal(v.state.capabilities.approve, false);
  assert.equal(v.state.capabilities.send, false);
  v.apply({ kind: 'event', event: projection('turn/end', 5, { turn: 2, reason: 'aborted' }) });
  assert.equal(v.state.phase, 'idle');
  assert.deepEqual(
    frames.flatMap((f) => f.turnOutcomes ?? []),
    [{ turnId: '2', status: 'interrupted' }],
  );
});

function fixture(t) {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), 'dsh-test-')),
    folder = join(home, '.dsh', 'profiles', desktop ? 'desktop' : 'web');
  t.after(() => rmSync(home, { force: true, recursive: true, maxRetries: 3 }));
  mkdirSync(folder, { recursive: true });
  const patch = join(folder, 'cordis.patch.yml');
  writeFileSync(
    join(folder, 'package.json'),
    JSON.stringify({
      name: desktop ? 'dsh-profile-desktop' : 'dsh-profile-web',
      dsh: {
        profile: {
          bundles: [desktop ? '@deepseek-ai/dsh-desktop-host' : '@deepseek-ai/dsh-web-app'],
        },
      },
    }),
  );
  const user = '# keep all bytes\r\n- modify: settings\r\n  config:\r\n    feature: off\r\n';
  writeFileSync(patch, user);
  return { home, patch, user };
}

test(
  'Desktop installation is idempotent, respects manual removal and never rewrites other settings',
  hostOS,
  (t) => {
    const { home, patch, user } = fixture(t);
    const file = prepareDesktop(home);
    const installed = readFileSync(patch, 'utf8');
    assert.ok(installed.startsWith(user));
    assert.equal(file, prepareDesktop(home));
    assert.equal(readFileSync(patch, 'utf8'), installed);
    const windowsText = installed.replace(/\r?\n/g, '\r\n');
    writeFileSync(patch, windowsText);
    assert.equal(prepareDesktop(home), file);
    assert.equal(readFileSync(patch, 'utf8'), windowsText);
    prepareDesktop(home, true);
    assert.equal(readFileSync(patch, 'utf8'), user);
    assert.equal(prepareDesktop(home), file);
    writeFileSync(patch, user);
    assert.equal(prepareDesktop(home), undefined);
    assert.equal(readFileSync(patch, 'utf8'), user);
    writeFileSync(patch, installed);
    prepareDesktop(home, true);
    assert.equal(readFileSync(patch, 'utf8'), user);
    assert.equal(existsSync(join(dirname(file), 'host.cjs')), false);
    writeFileSync(patch, '- insert:\n    - id: chamber-remote\n      name: custom\n');
    assert.equal(prepareDesktop(home), undefined);
    writeFileSync(patch, '[]\n');
    assert.ok(prepareDesktop(home));
    writeFileSync(file, JSON.stringify({ host: 'bad/path', key: randomUUID(), version: 1 }));
    assert.equal(descriptor(file), undefined);
  },
);

test(
  'uninstall retires only the managed Host descriptor, including legacy plugins',
  hostOS,
  (t) => {
    const { home } = fixture(t);
    const file = prepareDesktop(home);
    writeFileSync(file, JSON.stringify({ version: 1, host: randomUUID(), key: randomUUID() }));
    prepareDesktop(home, true);
    assert(!existsSync(file));
    prepareDesktop(home);
    writeFileSync(file, 'not a Chamber descriptor');
    prepareDesktop(home, true);
    assert.equal(readFileSync(file, 'utf8'), 'not a Chamber descriptor');
  },
);

test(
  'Cordis unload closes live pipes, keeps a replacement, and fences a late connection',
  { ...hostOS, timeout: 10000 },
  async (t) => {
    const { home } = fixture(t);
    const file = prepareDesktop(home);
    const plugin = require(join(dirname(file), 'host.cjs'));
    const { ipcAddress } = require('../dist/platform/ipc');
    const { createConnection } = require('node:net');
    const { once } = require('node:events');
    async function load() {
      let active = true,
        dispose;
      plugin.apply({
        get sessionController() {
          if (!active) throw Error('inactive context');
          return {};
        },
        effect(start) {
          dispose = start();
        },
      });
      assert.equal(typeof dispose, 'function');
      t.after(() => dispose());
      for (let i = 0; i < 100 && !existsSync(file); i++) await delay(15);
      const { host } = descriptor(file);
      return {
        address: ipcAddress('dsh', host),
        dispose,
        deactivate() {
          active = false;
        },
      };
    }
    const first = await load();
    const socket = createConnection(first.address);
    t.after(() => socket.destroy());
    await once(socket, 'connect');
    const closed = once(socket, 'close');
    const next = JSON.stringify({ version: 1, host: randomUUID(), key: randomUUID() });
    writeFileSync(file, next);
    first.dispose();
    await closed;
    assert.equal(readFileSync(file, 'utf8'), next);
    rmSync(file);
    const second = await load();
    second.deactivate();
    const late = createConnection(second.address);
    t.after(() => late.destroy());
    await once(late, 'close');
    assert(!existsSync(file));
    second.dispose();
  },
);

test(
  'Cordis may wrap long paths when saving a UI preference without changing ownership',
  hostOS,
  (t) => {
    const { home, patch, user } = fixture(t);
    const file = prepareDesktop(home);
    const mine = readFileSync(patch, 'utf8').slice(user.length);
    const tail = '- id: ui-settings-general\n  config:\n    locale: zh\n';
    for (const newline of ['\n', '\r\n']) {
      const wrapped = mine
        .replace('/chamber-remote/host.cjs', '\\\n        /chamber-remote/host.cjs')
        .replaceAll('\n', newline);
      assert.notEqual(wrapped, mine);
      const raw = user + wrapped + tail;
      writeFileSync(patch, raw);
      assert.equal(prepareDesktop(home), file);
      assert.equal(readFileSync(patch, 'utf8'), raw);
      for (const changed of [
        wrapped.replace('host.cjs', 'custom.cjs'),
        wrapped + '      disabled: true\n',
        wrapped + mine,
        wrapped.replace('# Agent Chamber', '# external'),
      ]) {
        const custom = user + changed + tail;
        writeFileSync(patch, custom);
        assert.equal(prepareDesktop(home), undefined);
        prepareDesktop(home, true);
        assert.equal(readFileSync(patch, 'utf8'), custom);
        assert(existsSync(join(dirname(file), 'host.cjs')));
      }
      writeFileSync(patch, raw);
      prepareDesktop(home, true);
      assert.equal(readFileSync(patch, 'utf8'), user + tail);
      assert(!existsSync(join(dirname(file), 'host.cjs')));
      writeFileSync(patch, user);
      assert.equal(prepareDesktop(home), file);
    }
  },
);

test(
  'RH-33 Host negotiates visible reasoning for compact snapshots, deltas, durable rows and history',
  hostOS,
  async (t) => {
    const { home } = fixture(t);
    const file = prepareDesktop(home);
    const plugin = require(join(dirname(file), 'host.cjs'));
    const [{ cwd }] = workspaceGrants([home], 'deepseek-harness');
    const id = catalog.nativeId;
    const assistant = {
      turn: 2,
      step: 3,
      message: {
        content: [
          { type: 'reasoning', text: '看🌍', signature: 'PRIVATE' },
          { type: 'reasoning', hidden: true, text: 'PRIVATE' },
          { type: 'thinking', text: 'PRIVATE' },
          { type: 'text', text: '答' },
        ],
      },
    };
    let dispose;
    plugin.apply({
      sessions: { get: () => undefined },
      sessionController: {
        async list() {
          return { items: [{ sessionId: id, cwd, updatedAt: now }] };
        },
        async *follow(_, signal) {
          yield {
            type: 'snapshot',
            header: { id, cwd, version: 4 },
            projections: { values: {} },
            cursor: 5,
            hasMore: true,
            records: [
              row('turn/start', 4, { turn: 2 }),
              row('assistant/attempt', 5, { ...assistant, step: 2 }),
            ],
            assistantStream: {
              activeAttempt: {
                turn: 2,
                step: 3,
                attemptId: 'try',
                stream: [
                  {
                    type: 'chunk',
                    chunk: { type: 'block-start', index: 7, blockType: 'reasoning' },
                  },
                  { type: 'reasoning-chunks', index: 7, texts: ['看', '看'] },
                  { type: 'text-chunks', index: 8, texts: ['答'] },
                  { type: 'reasoning-chunks', hidden: true, index: 9, texts: ['PRIVATE'] },
                ],
              },
            },
          };
          for (const chunk of [
            { type: 'reasoning-delta', index: 7, text: '🌍' },
            { type: 'reasoning-delta', index: 7, hidden: true, text: 'PRIVATE' },
            { type: 'block-end', index: 7, block: assistant.message.content[0] },
            { type: 'tool-call-delta', index: 9, argumentsDelta: 'PRIVATE' },
          ]) {
            yield {
              type: 'assistant-stream',
              frame: { type: 'chunk', attemptId: 'try', index: 88, chunk },
            };
          }
          yield { type: 'event', event: event('assistant/message', 6, assistant) };
          if (!signal.aborted)
            await new Promise((done) => signal.addEventListener('abort', done, { once: true }));
        },
        async events() {
          return { cursor: 5, hasMore: false, records: [row('assistant/message', 1, assistant)] };
        },
      },
      on(name, cb) {
        if (name === 'dispose') dispose = cb;
      },
    });
    t.after(() => dispose());
    for (let i = 0; i < 80 && !existsSync(file); i++) await delay(25);
    const { host, key } = descriptor(file);
    for (const reasoningRanges of [false, true]) {
      const frames = [];
      const pipe = new DshPipe(
        host,
        key,
        (_id, _stream, data) => frames.push(data),
        () => {},
      );
      try {
        const target = { sessionId: id, cwd, stream: randomUUID() };
        await pipe.call('follow', { ...target, reasoningRanges });
        for (let i = 0; i < 100 && frames.at(-1)?.event?.seq !== 6; i++) await delay(20);
        const { events } = await pipe.call('history', target);
        const snapshot = frames.find((f) => f.kind === 'snapshot');
        assert(!JSON.stringify([frames, events]).includes('PRIVATE'));
        for (const item of [snapshot.events[1], frames.at(-1).event, events[0]]) {
          if (reasoningRanges) {
            assert.deepEqual(item.blocks, [
              { type: 'reasoning', text: '看🌍' },
              { type: 'text', text: '答' },
            ]);
          } else {
            assert.equal(item.text, '答');
            assert.equal(item.blocks, undefined);
          }
        }
        const chunks = frames.filter((f) => f.kind === 'text').map((f) => f.chunk);
        if (reasoningRanges) {
          assert.deepEqual(snapshot.partial.chunks, [
            { type: 'reasoning', index: 7, text: '' },
            { type: 'reasoning', index: 7, text: '看看' },
            { type: 'text', index: 8, text: '答' },
          ]);
          assert.deepEqual(chunks, [
            { type: 'reasoning', index: 7, text: '🌍' },
            { type: 'reasoning', index: 7, text: '看🌍', closed: true },
          ]);
        } else {
          assert.equal(snapshot.partial.chunks, undefined);
          assert.deepEqual(chunks, []);
          assert(!JSON.stringify(frames).includes('看'));
        }
      } finally {
        pipe.close();
      }
    }
  },
);

test(
  'RH-21 DSH v4 Host proves the matching live direct MCP append and never replays the tail',
  hostOS,
  async (t) => {
    const { home } = fixture(t);
    const file = prepareDesktop(home);
    const plugin = require(join(dirname(file), 'host.cjs'));
    const [grant] = workspaceGrants([home], 'deepseek-harness');
    const id = 'session-' + randomUUID(),
      cwd = grant.cwd;
    const header = {
      id,
      cwd,
      version: 4,
      isSeeded: false,
      delegationDepth: 0,
      createdAt: now - 1000,
    };
    const tool = 'mcp__chamber__topic_controller_send_message';
    const messageId = randomUUID(),
      proof = randomUUID();
    const block = {
      type: 'text',
      text: JSON.stringify({
        code: 200,
        data: { id: messageId, notification: { proof }, content: 'PRIVATE' },
      }),
    };
    const call = (seq, callId, name = tool) =>
      event('tool/call', seq, { turn: 7, step: 1, callId, name, arguments: 'PRIVATE' });
    const result = (seq, callId, extra = {}, surfaceOp = 'append') => ({
      ...event('tool/result', seq, {
        turn: 7,
        step: 1,
        message: {
          role: 'tool',
          source: { kind: 'tool', callId },
          toolCallId: callId,
          content: [block],
        },
        ...extra,
      }),
      surfaceOp,
    });
    let dispose;
    plugin.apply({
      sessions: { get: () => undefined },
      sessionController: {
        async list() {
          return {
            items: [
              {
                sessionId: id,
                cwd,
                updatedAt: now,
                projections: {
                  values: { title: 'fallback', sessionListMetadata: { lastPromptAt: now } },
                },
              },
            ],
          };
        },
        async *follow(_, signal) {
          yield {
            type: 'snapshot',
            header,
            cursor: 3,
            hasMore: true,
            projections: { values: {} },
            records: [
              row('turn/start', 1, { turn: 7 }),
              { event: call(2, 'old') },
              { event: result(3, 'old') },
            ],
          };
          for (const e of [
            result(4, 'old'),
            call(5, 'a', 'execute'),
            result(6, 'a'),
            call(7, 'b'),
            result(8, 'b', { step: 2 }),
            call(9, 'c'),
            result(10, 'c', {}, 'replace'),
            call(11, 'd'),
            result(12, 'd', { error: {} }),
            call(13, 'e'),
            result(14, 'e', { turn: 6 }),
            call(15, 'f'),
            result(16, 'f'),
            result(17, 'f'),
            event('session/title', 18, { title: 'Verified', source: { kind: 'user' } }),
          ])
            yield { type: 'event', event: e };
          if (!signal.aborted)
            await new Promise((done) => signal.addEventListener('abort', done, { once: true }));
        },
        async events() {
          return { cursor: 3, records: [{ event: call(0, 'paged') }], hasMore: false };
        },
        async state() {
          return { running: true, pendingInput: [], cursor: 18 };
        },
      },
      on(name, cb) {
        if (name === 'dispose') dispose = cb;
      },
    });
    const frames = [],
      origins = [];
    const adapter = new DshAdapter(
      [grant],
      { wasOpened: () => true },
      () => {},
      undefined,
      undefined,
      home,
      false,
      (frame) => origins.push(frame),
    );
    t.after(async () => {
      await adapter.close();
      dispose();
    });
    for (let i = 0; i < 80 && !existsSync(file); i++) await delay(25);
    // A previous connector may still be installed when the Host is updated.
    const { host, key } = descriptor(file);
    const legacy = [];
    const old = new DshPipe(
      host,
      key,
      (_id, _stream, data) => legacy.push(data),
      () => {},
    );
    try {
      await old.call('follow', { sessionId: id, cwd, stream: randomUUID() });
      for (let i = 0; i < 100 && legacy.at(-1)?.event?.title !== 'Verified'; i++) await delay(20);
      assert.equal(legacy.at(-1)?.event?.title, 'Verified');
      assert(!legacy.some((data) => data.kind === 'origin'));
      assert(!JSON.stringify(legacy).includes('PRIVATE'));
    } finally {
      old.close();
    }
    // The negotiated view carries the native fields on all three paths.
    // Only an actual live append can raise an origin event.
    const detailed = [];
    const pipe = new DshPipe(
      host,
      key,
      (_id, _stream, data) => detailed.push(data),
      () => {},
    );
    try {
      const target = { sessionId: id, cwd, stream: randomUUID() };
      await pipe.call('follow', { ...target, origin: true, toolDetails: true });
      for (let i = 0; i < 100 && detailed.at(-1)?.event?.title !== 'Verified'; i++) await delay(20);
      const snapshot = detailed.find((f) => f.kind === 'snapshot');
      assert.equal(snapshot.events[1].input, 'PRIVATE');
      assert.equal(snapshot.events[1].name, tool);
      assert.equal(snapshot.events[2].callId, 'old');
      assert.deepEqual(snapshot.events[2].output, [block]);
      assert.deepEqual(detailed.find((f) => f.event?.seq === 12).event.error, {});
      const page = await pipe.call('history', target);
      assert.equal(page.events[0].callId, 'paged');
      assert.equal(page.events[0].input, 'PRIVATE');
      assert.equal(detailed.filter((f) => f.kind === 'origin').length, 1);
    } finally {
      pipe.close();
    }
    await adapter.start(async (u) => frames.push(updateSchema.parse(u)));
    await adapter.discover();
    for (let i = 0; i < 100 && frames.at(-1)?.session.title !== 'Verified'; i++) await delay(20);
    assert.deepEqual(frames[0].session.directory, {
      os: process.platform,
      cwd,
      origin: false,
      lastActivityAt: new Date(now).toISOString(),
    });
    const { directory, installationId, workspaceId, runtimeId } = frames.at(-1).session;
    assert.equal(directory.origin, true);
    assert.equal(directory.createdAt, new Date(now - 1000).toISOString());
    assert.equal(directory.lastActivityAt, new Date(now + 17).toISOString());
    assert.equal(frames.at(-1).session.title, 'Verified');
    assert.deepEqual(origins, [
      {
        type: 'origin',
        target: { installationId, workspaceId, runtimeId, nativeId: id },
        turnId: '7',
        messageId,
        proof,
      },
    ]);
    for (const secret of [proof, messageId, 'PRIVATE'])
      assert(!JSON.stringify(frames).includes(secret));
  },
);

test(
  'RH-22 Host negotiates native session tools and guards exact GoalService revisions',
  hostOS,
  async (t) => {
    const { home } = fixture(t);
    const file = prepareDesktop(home);
    const plugin = require(join(dirname(file), 'host.cjs'));
    const [grant] = workspaceGrants([home], 'deepseek-harness');
    const id = catalog.nativeId,
      cwd = grant.cwd;
    const header = { id, cwd, version: 4, createdAt: now, delegationDepth: 0, isSeeded: false };
    const session = { id, header, seq: 4 };
    const agent = { session, status: 'running', model: { current: () => undefined } };
    const child = {
      session: { id: 'PRIVATE-child', header: { origin: 'subagent', parentSession: id } },
      status: 'running',
    };
    const agents = new Map([
      [id, agent],
      [child.session.id, child],
    ]);
    const catalogRows = [{ id: child.session.id, mode: 'continuable', label: 'PRIVATE-label' }];
    let goal = {
      id: 'PRIVATE-goal-id',
      revision: 1,
      objective: '写完文档',
      phase: 'active',
      activation: 'armed',
      maxGoalRounds: 4,
      roundsStarted: 1,
    };
    const calls = [];
    let dispose,
      notify,
      title = { title: 'Original' },
      pendingInput = [],
      beforeWrite;
    const emit = (type, data) => notify(event(type, session.seq++, data));
    function mutate(action, target, ref) {
      assert.equal(target, agent);
      assert.deepEqual(ref, { id: goal.id, revision: goal.revision });
      calls.push(action);
      const ack = {
        ...goal,
        revision: ref.revision + 1,
        phase: action === 'pause' ? 'paused' : 'active',
        activation: action === 'resume' ? 'armed' : 'disarmed',
      };
      goal = action === 'clear' ? undefined : ack;
      emit('goal/change', { operation: action, text: 'PRIVATE-event' });
      return ack;
    }
    const services = {
      sessionTitle: {
        config: { maxTitleBytes: 80 },
        get: () => title,
        rename: (target, value) => {
          assert.equal(target, session);
          calls.push('rename');
          title = { title: value, eventSeq: session.seq };
          emit('session/title', title);
          return title;
        },
      },
      goals: {
        get: () => goal,
        pause: (...a) => mutate('pause', ...a),
        resume: (...a) => mutate('resume', ...a),
        clear: (...a) => mutate('clear', ...a),
      },
    };
    const values = () => ({
      title: title.title,
      subagentCatalog: catalogRows,
      goal: goal ? { goal, roundsStarted: goal.roundsStarted } : null,
    });
    plugin.apply({
      get: (key) => services[key],
      agents,
      sessions: { get: () => session },
      approval: { overrideOf: () => 'ask' },
      workspaceRegistry: { archivedSessionIds: [] },
      sessionController: {
        list: async () => ({
          items: [{ sessionId: id, updatedAt: now, cwd, projections: { values: values() } }],
        }),
        state: async () => ({ running: true, active: true, cursor: session.seq - 1, pendingInput }),
        resolveAgent: async () => {
          beforeWrite?.();
          return { agent };
        },
        projections: async () => ({
          kind: 'sequenced',
          asOfSeq: session.seq - 1,
          values: values(),
        }),
        async *follow(_, signal) {
          const queue = [];
          let wake;
          notify = (e) => {
            queue.push(e);
            wake?.();
          };
          signal.addEventListener('abort', () => wake?.(), { once: true });
          yield {
            type: 'snapshot',
            header,
            projections: { values: values() },
            cursor: 3,
            hasMore: false,
            records: [row('turn/start', 3, { turn: 1 })],
          };
          while (!signal.aborted) {
            if (!queue.length)
              await new Promise((resolve) => {
                wake = resolve;
              });
            if (queue.length) yield { type: 'event', event: queue.shift() };
          }
        },
      },
      on: (name, callback) => {
        if (name === 'dispose') dispose = callback;
      },
    });
    const adapter = new DshAdapter(
      [grant],
      { wasOpened: () => false, remember() {} },
      () => {},
      undefined,
      undefined,
      home,
    );
    t.after(async () => {
      await adapter.close();
      dispose();
    });
    for (let n = 0; n < 80 && !existsSync(file); n++) await delay(25);
    const { host, key } = descriptor(file);
    const previous = [];
    const legacy = new DshPipe(
      host,
      key,
      (_id, _s, frame) => previous.push(frame),
      () => {},
    );
    try {
      await legacy.call('follow', { sessionId: id, cwd, stream: randomUUID() });
      for (let n = 0; n < 80 && !previous.length; n++) await delay(15);
      assert.equal(previous[0].info.native, undefined);
    } finally {
      legacy.close();
    }
    const frames = [];
    await adapter.start(async (u) => frames.push(updateSchema.parse(u)));
    await adapter.discover();
    const state = () => frames.at(-1).session;
    const { installationId, workspaceId, runtimeId, nativeId } = state();
    const run = (action) =>
      adapter.execute({
        commandId: randomUUID(),
        target: { installationId, workspaceId, runtimeId, nativeId },
        action,
        expiresAt: new Date(Date.now() + 30000).toISOString(),
      });
    const native = () => state().capabilities.native;
    const operation = (op) => ({
      kind: 'goal',
      operation: op,
      expectedRevision: native().goal.revision,
    });
    assert.equal(native(), undefined);
    assert.equal((await run({ kind: 'open' })).state, 'applied');
    assert.deepEqual(native().subagents, { dispatched: 1, running: 1 });
    assert.deepEqual(native().goal.operations, ['pause', 'cancel']);
    assert.equal(native().goal.turnsUsed, 1);
    assert.equal(native().titleMaxBytes, 80);
    for (const title of ['界'.repeat(27), 'a  b', 'a\u202eb'])
      assert.equal(
        (await run({ kind: 'rename', title, expectedTitle: 'Original' })).state,
        'rejected',
      );
    assert.deepEqual(calls, []);
    assert.equal(
      (await run({ kind: 'rename', title: '新标题', expectedTitle: 'Original' })).state,
      'applied',
    );
    assert.equal(state().title, '新标题');
    assert.equal(
      (await run({ kind: 'rename', title: '旧请求', expectedTitle: 'Original' })).state,
      'rejected',
    );
    child.status = 'idle';
    const stale = operation('pause');
    beforeWrite = () => {
      goal.revision++;
    };
    assert.equal((await run(stale)).state, 'rejected');
    beforeWrite = undefined;
    assert.equal((await run(stale)).state, 'rejected');
    assert.deepEqual(native().subagents, { dispatched: 1, running: 0 });
    assert.deepEqual(calls, ['rename']);
    const pause = operation('pause');
    pendingInput = ['approval'];
    assert.equal((await run(pause)).state, 'rejected');
    assert.deepEqual(native().goal.operations, []);
    pendingInput = [];
    assert.equal((await run(pause)).state, 'applied');
    assert.equal(native().goal.status, 'paused');
    assert.equal((await run(operation('resume'))).state, 'applied');
    assert.equal(native().goal.status, 'active');
    goal.activation = 'disarmed';
    assert.equal((await run(operation('pause'))).state, 'rejected');
    assert.equal(native().goal.status, 'paused');
    assert.deepEqual(native().goal.operations, ['resume', 'cancel']);
    goal.roundsStarted = goal.maxGoalRounds;
    assert.equal((await run(operation('resume'))).state, 'rejected');
    assert.deepEqual(native().goal.operations, ['cancel']);
    assert.equal((await run(operation('cancel'))).state, 'applied');
    assert.equal(native().goal, undefined);
    assert.deepEqual(calls, ['rename', 'pause', 'resume', 'clear']);
    assert(!JSON.stringify([previous, frames]).includes('PRIVATE'));
  },
);

test(
  'real Host pipe excludes private context, routes to one thread and refuses stale or pending input',
  hostOS,
  async (t) => {
    const { home } = fixture(t),
      file = prepareDesktop(home);
    const plugin = require(join(dirname(file), 'host.cjs'));
    const [grant] = workspaceGrants([home], 'deepseek-harness');
    const id = catalog.nativeId,
      cwd = grant.cwd;
    const items = [
      { sessionId: id, cwd, updatedAt: now },
      { sessionId: 'session-' + randomUUID(), cwd: __dirname, updatedAt: now },
      { sessionId: 'session-' + randomUUID(), cwd, parentSessionId: id, updatedAt: now },
    ];
    let pendingInput = [],
      dispose,
      mode = 'queue',
      calls = [],
      cursor = 15;
    const svc = {
      async list() {
        return { items };
      },
      async *follow({ address }, signal) {
        assert.equal(address.sessionId, id);
        yield {
          type: 'snapshot',
          header: { id, cwd },
          projections: { values: { workingDirectory: cwd } },
          cursor: 15,
          hasMore: true,
          records: [
            row('turn/start', 9, { turn: 7 }),
            row('approval/policy', 10, { policy: 'ask' }),
            row('sandbox/mode', 11, { mode: 'workspace-write' }),
            ...['user', 'runtime-context', 'skill-catalog'].map((kind, n) =>
              row('user/message', 12 + n, {
                source: { kind },
                content: [{ type: 'text', text: kind }],
              }),
            ),
            row('assistant/message', 15, {
              turn: 7,
              step: 1,
              message: {
                content: [
                  { type: 'thinking', text: 'hidden' },
                  { type: 'text', text: 'only visible' },
                ],
              },
            }),
          ],
        };
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      },
      async events(req) {
        assert.equal(req.beforeSeq, 9);
        assert.equal(req.throughSeq, 15);
        return {
          cursor: 15,
          records: [
            row('user/message', 2, {
              source: { kind: 'user' },
              content: [{ type: 'text', text: 'older' }],
            }),
          ],
          hasMore: false,
        };
      },
      async state() {
        return { running: true, pendingInput, cursor };
      },
      async prompt(req) {
        calls.push(req);
        return { accepted: true };
      },
    };
    plugin.apply({
      sessionController: svc,
      settingsController: {
        describe: () => ({ namespaces: [{ ns: 'ui-conversation', value: { busyEnter: mode } }] }),
      },
      sessions: { get: () => undefined },
      on: (name, fn) => {
        if (name === 'dispose') dispose = fn;
      },
    });
    const frames = [];
    const opened = new Map();
    const journal = {
      wasOpened: (key, project) => opened.get(key) === project,
      remember: (key, project) => opened.set(key, project),
    };
    const adapter = new DshAdapter([grant], journal, () => {}, undefined, undefined, home);
    t.after(async () => {
      await adapter.close();
      dispose();
    });
    for (let n = 0; n < 80 && !existsSync(file); n++) await delay(25);
    assert.ok(descriptor(file));
    await adapter.start(async (u) => frames.push(updateSchema.parse(u)));
    await adapter.discover();
    assert.equal(frames.length, 1);
    const { workspaceId, installationId, nativeId, runtimeId } = frames[0].session;
    const target = { workspaceId, installationId, nativeId, runtimeId };
    const run = (action, override = {}) =>
      adapter.execute({
        commandId: randomUUID(),
        target,
        action,
        expiresAt: new Date(Date.now() + 30000).toISOString(),
        ...override,
      });
    assert.equal((await run({ kind: 'open' })).state, 'applied');
    assert.deepEqual(
      frames.at(-1).messages.map((m) => m.text),
      ['user', 'only visible'],
    );
    const history = { kind: 'open', historyPage: frames.at(-1).session.capabilities.historyPage };
    assert.equal((await run(history)).state, 'applied');
    assert.equal(frames.at(-1).messages[0].text, 'older');
    assert.equal((await run(history)).state, 'rejected');
    const send = { kind: 'send', text: 'test', mode: 'auto', expectedTurnId: '7' };
    assert.equal((await run({ ...send, mode: 'steer' })).reason, 'unsupported');
    assert.equal(
      (await run(send, { target: { ...target, runtimeId: randomUUID() } })).reason,
      'stale_target',
    );
    assert.equal((await run({ ...send, expectedTurnId: '6' })).reason, 'stale_turn');
    cursor++;
    assert.equal((await run(send)).reason, 'stale_turn');
    cursor--;
    pendingInput = ['approval'];
    assert.equal((await run(send)).state, 'rejected');
    assert.equal((await run({ kind: 'approve', expectedTurnId: '7' })).state, 'rejected');
    pendingInput = [];
    assert.equal((await run(send)).delivery, 'native');
    mode = 'steer';
    const notification = { topicId: randomUUID(), messageId: randomUUID() };
    assert.equal((await run(send, { notification })).state, 'rejected');
    assert.equal(
      (await run({ ...send, text: topicReminder(notification) }, { notification })).state,
      'accepted',
    );
    assert.deepEqual(
      calls.map((c) => [c.sessionId, c.mode]),
      [
        [id, 'queue'],
        [id, 'steer'],
      ],
    );
    assert.equal(calls[1].content[0].text, topicReminder(notification));
    items[0].cwd = __dirname;
    assert.equal((await run(send)).reason, 'workspace');
    assert.equal(calls.length, 2);
    items[0].cwd = cwd;
    // Worker teardown releases follow only. The original Host continues turn 7.
    await adapter.close();
    const restored = new DshAdapter([grant], journal, () => {}, undefined, undefined, home);
    const received = [];
    try {
      await restored.start(async (u) => received.push(updateSchema.parse(u)));
      await restored.discover();
      for (let i = 0; i < 80 && received.at(-1)?.session.turnId !== '7'; i++) await delay(25);
      const active = received.at(-1).session;
      assert.equal(active.nativeId, nativeId);
      assert.equal(active.turnId, '7');
      assert.notEqual(active.runtimeId, runtimeId);
      assert.equal(calls.length, 2);
    } finally {
      await restored.close();
    }
  },
);

test('DSH selection resets the previous effort and usage, history cannot restore either', () => {
  const view = new DshProjection(catalog, (u) => updateSchema.parse(u));
  const models = [
    { id: 'a/flash', efforts: ['high'] },
    { id: 'b/plain', efforts: [] },
  ];
  const info = { revision: 7, model: 'a/flash', effort: 'high', used: 200, limit: 500, models };
  view.apply({ kind: 'snapshot', turn: null, more: true, events: [], info });
  assert.equal(view.state.capabilities.controls.usage.used, 200);
  view.apply({ kind: 'info', info: { revision: 8, model: 'a/flash' } });
  assert.equal(view.state.capabilities.controls.effort, undefined);
  assert.equal(view.state.capabilities.controls.usage.used, 200);
  view.apply({
    kind: 'event',
    event: projection('model/selection', 9, { revision: 9, model: 'b/plain' }),
  });
  view.history([projection('model/selection', 6, info)], false);
  view.apply({ kind: 'info', info });
  assert.deepEqual(view.state.capabilities.controls, {
    model: 'b/plain',
    effort: undefined,
    usage: undefined,
    source: 'current',
    models,
  });
});

test('DSH wake verifies the same idle writer and cursor before prompt', hostOS, async (t) => {
  const { home } = fixture(t);
  const file = prepareDesktop(home);
  const plugin = require(join(dirname(file), 'host.cjs'));
  const [{ cwd }] = workspaceGrants([home], 'deepseek-harness');
  const id = catalog.nativeId;
  const header = { id, cwd, createdAt: now, version: 4 };
  const session = { id, header, seq: 6 };
  const agent = {
    session,
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    model: { current: () => undefined },
  };
  const agents = new Map([[id, agent]]);
  let dispose,
    active = true;
  const calls = [],
    frames = [];
  plugin.apply({
    agents,
    sessions: new Map([[id, session]]),
    approval: { overrideOf: () => 'ask' },
    sessionController: {
      list: async () => ({ items: [{ sessionId: id, cwd, updatedAt: now, running: false }] }),
      async *follow(_, signal) {
        yield {
          type: 'snapshot',
          header,
          projections: { values: {} },
          cursor: 5,
          records: [],
          hasMore: false,
        };
        if (!signal.aborted)
          await new Promise((done) => signal.addEventListener('abort', done, { once: true }));
      },
      state: async () => ({ active, running: false, pendingInput: [], cursor: 5 }),
      prompt: async (data) => {
        calls.push(data);
        return { accepted: true };
      },
    },
    on(name, fn) {
      if (name === 'dispose') dispose = fn;
    },
  });
  t.after(() => dispose());
  for (let i = 0; i < 80 && !existsSync(file); i++) await delay(25);
  const { host, key } = descriptor(file);
  const pipe = new DshPipe(
    host,
    key,
    (_id, _s, frame) => frames.push(frame),
    () => {},
  );
  t.after(() => pipe.close());
  const target = { sessionId: id, cwd, stream: randomUUID(), createdAt: header.createdAt };
  const [item] = await pipe.call('list', {});
  assert.equal(item.wakeCursor, 5);
  await pipe.call('follow', target);
  for (let i = 0; i < 100 && !frames.length; i++) await delay(20);
  assert.equal(frames[0]?.kind, 'snapshot');
  const msg = {
    ...target,
    wakeCursor: item.wakeCursor,
    commandId: randomUUID(),
    text: 'wake',
    deadline: Date.now() + 8000,
    turn: null,
    approval: 'ask',
    sandbox: null,
  };
  agent.inbox.nextTurn.push({});
  assert.equal((await pipe.call('list', {}))[0].wakeCursor, undefined);
  await assert.rejects(pipe.call('wake', msg), /busy/);
  agent.inbox.nextTurn.length = 0;
  active = false;
  await assert.rejects(pipe.call('wake', msg), /busy/);
  active = true;
  agents.set(id, { ...agent, session: { ...session } });
  assert.equal((await pipe.call('list', {}))[0].owned, undefined);
  await assert.rejects(pipe.call('wake', msg), /stale_target/);
  agents.set(id, agent);
  await assert.rejects(pipe.call('wake', { ...msg, wakeCursor: 4 }), /stale_target/);
  assert.equal(calls.length, 0);
  assert.equal((await pipe.call('wake', msg)).accepted, true);
  assert.deepEqual(
    calls.map((c) => [c.sessionId, c.requestId]),
    [[id, msg.commandId]],
  );
});

test(
  'DSH Host scopes model and effort to a single idle agent and validates again before append',
  hostOS,
  async (t) => {
    const { home } = fixture(t),
      file = prepareDesktop(home);
    const plugin = require(join(dirname(file), 'host.cjs'));
    const [grant] = workspaceGrants([home], 'deepseek-harness');
    const cwd = grant.cwd,
      ids = [catalog.nativeId, 'session-' + randomUUID()];
    const initial = { provider: 'a', model: 'flash', reasoningEffort: 'high' };
    const agents = new Map(),
      calls = [],
      listeners = new Map(),
      states = new Map();
    let dispose,
      pendingInput = [],
      active = true,
      available = true,
      beforeWrite,
      hideWrite = false,
      failCatalog = false;
    const reasoning = {
      efforts: ['off', 'high', 'max', 'off', 'sk-forbidden'].map((id) => ({ id })),
      defaultEffort: 'high',
    };
    for (const id of ids) {
      const session = { id, header: { cwd }, seq: 5 };
      let current = initial;
      agents.set(id, {
        session,
        status: 'idle',
        inbox: { nextTurn: [], nextStep: [] },
        model: {
          current: () => current,
          select(value) {
            calls.push([id, value]);
            if (hideWrite) return;
            current = value;
            listeners.get(id)(event('model/selection', session.seq++, value));
          },
        },
      });
    }
    plugin.apply({
      agents,
      sessions: { get: () => undefined },
      modelController: {
        catalog: async () => ({
          default: initial,
          failures: [{ message: 'private' }],
          groups: [
            { id: 'a', models: [{ id: 'flash', reasoning }] },
            {
              id: 'b',
              models: [
                { id: 'flash', reasoning },
                { id: 'other/plain' },
                { id: 'https://private' },
                { id: 'sk-forbidden' },
              ],
            },
            { id: 'a/b', models: [{ id: 'flash' }] },
          ],
        }),
      },
      llm: {
        isModelInCatalog: async () => available,
        resolveCallConfig: async (value) => {
          beforeWrite?.();
          if (failCatalog) throw Error('secret');
          return value.model === 'flash' ? { reasoningEffort: 'high', ...value } : value;
        },
      },
      sessionController: {
        list: async () => ({ items: ids.map((sessionId) => ({ sessionId, cwd, updatedAt: now })) }),
        async *follow({ address: { sessionId: id } }, signal) {
          const { session, model } = agents.get(id);
          const queue = [];
          let wake;
          listeners.set(id, (e) => {
            queue.push(e);
            wake?.();
          });
          signal.addEventListener('abort', () => wake?.(), { once: true });
          yield {
            type: 'snapshot',
            header: { id, cwd },
            projections: { values: { modelSelection: { next: model.current() } } },
            cursor: session.seq - 1,
            hasMore: false,
            records: [],
          };
          while (!signal.aborted) {
            if (!queue.length)
              await new Promise((resolve) => {
                wake = resolve;
              });
            if (queue.length) yield { type: 'event', event: queue.shift() };
          }
        },
        state: async ({ sessionId }) => ({
          active,
          pendingInput,
          running: false,
          cursor: agents.get(sessionId).session.seq - 1,
        }),
        resolveAgent: async (id) => ({ agent: agents.get(id) }),
      },
      on: (name, fn) => {
        if (name === 'dispose') dispose = fn;
      },
    });
    const a = new DshAdapter(
      [grant],
      { wasOpened: () => false, remember() {} },
      () => {},
      undefined,
      undefined,
      home,
    );
    t.after(async () => {
      await a.close();
      dispose();
    });
    for (let n = 0; n < 80 && !existsSync(file); n++) await delay(25);
    await a.start(async (u) => {
      const { session } = updateSchema.parse(u);
      states.set(session.nativeId, session);
    });
    await a.discover();
    const [id, other] = ids,
      agent = agents.get(id);
    const run = (nativeId, action) => {
      const { workspaceId, installationId, runtimeId } = states.get(nativeId);
      return a.execute({
        target: { workspaceId, installationId, runtimeId, nativeId },
        action,
        commandId: randomUUID(),
        expiresAt: new Date(Date.now() + 20000).toISOString(),
      });
    };
    const change = (type, value, effort) =>
      run(id, { kind: 'settings', change: { type, value, ...(effort && { effort }) } });
    const controls = () => states.get(id).capabilities.controls;
    for (const i of ids) assert.equal((await run(i, { kind: 'open' })).state, 'applied');
    for (let k = 0; k < 50 && !controls()?.models; k++) await delay(10);
    assert.deepEqual(controls().models, [
      { id: 'a/flash', efforts: ['off', 'high', 'max'] },
      { id: 'b/flash', efforts: ['off', 'high', 'max'] },
      { id: 'b/other/plain', efforts: [] },
    ]);
    assert.equal((await change('model', 'b/flash', 'max')).state, 'applied');
    assert.equal(controls().effort, 'max');
    assert.equal((await change('effort', 'off')).state, 'applied');
    assert.equal(controls().effort, 'off');
    assert.equal((await change('model', 'b/flash')).state, 'applied');
    assert.equal(controls().effort, 'high');
    assert.equal((await change('model', 'b/other/plain')).state, 'applied');
    assert.equal(controls().effort, undefined);
    assert.deepEqual(calls, [
      [id, { provider: 'b', model: 'flash', reasoningEffort: 'max' }],
      [id, { provider: 'b', model: 'flash', reasoningEffort: 'off' }],
      [id, { provider: 'b', model: 'flash' }],
      [id, { provider: 'b', model: 'other/plain' }],
    ]);
    assert.deepEqual(agents.get(other).model.current(), initial);
    assert.equal(states.get(other).capabilities.controls.model, 'a/flash');
    for (const args of [
      ['access', 'full'],
      ['effort', 'max'],
      ['model', 'flash'],
      ['model', 'a/flash', 'bogus'],
    ])
      assert.equal((await change(...args)).state, 'rejected');
    const attempt = () => change('model', 'a/flash');
    pendingInput = ['approval'];
    assert.equal((await attempt()).reason, 'busy');
    pendingInput = [];
    active = false;
    assert.equal((await attempt()).reason, 'busy');
    active = true;
    available = false;
    assert.equal((await attempt()).reason, 'unsupported');
    available = true;
    failCatalog = true;
    assert.equal((await attempt()).reason, 'unsupported');
    failCatalog = false;
    beforeWrite = () => agent.inbox.nextTurn.push({});
    assert.equal((await attempt()).reason, 'busy');
    agent.inbox.nextTurn = [];
    beforeWrite = () => {
      agent.status = 'running';
    };
    assert.equal((await attempt()).reason, 'busy');
    agent.status = 'idle';
    beforeWrite = () => {
      agent.session.seq++;
    };
    assert.equal((await attempt()).reason, 'settings_changed');
    agent.session.seq--;
    beforeWrite = undefined;
    assert.equal(calls.length, 4);
    hideWrite = true;
    assert.equal((await attempt()).state, 'unknown');
    assert.equal(calls.length, 5);
  },
);
