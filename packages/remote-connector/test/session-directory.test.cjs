const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { WebSocketServer } = require('ws');
const { deviceFrameSchema } = require('@agent-chamber/remote-protocol');
const { Lease } = require('../dist/connector');
const { workspaceGrants } = require('../dist/pairing');
const { sessionDirectory, nativeTime } = require('../dist/session-directory');

test('RH-21 directory rejects invalid clocks and unsafe paths', () => {
  const base = { os: process.platform, origin: false };
  for (const cwd of [
    'relative',
    __dirname + '\nsecret',
    __dirname + '\u202E',
    __dirname + 'a'.repeat(4096),
  ])
    assert.deepEqual(sessionDirectory({ cwd }, {}), base);
  for (const at of [null, false, undefined, 'unknown', '2026-12-13', 0, Infinity, -1, 1e15])
    assert.equal(nativeTime(at), undefined);
});

test(
  'RH-21 lease rechecks directory, collaboration and project access on ordered replay',
  { timeout: 10000 },
  async (t) => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    t.after(() => server.close());
    const [grant] = workspaceGrants([__dirname], 'codex');
    const { installationId, workspaceId } = grant.view;
    const streamId = randomUUID(),
      nativeId = randomUUID(),
      runtimeId = randomUUID();
    const update = {
      session: {
        installationId,
        workspaceId,
        nativeId,
        runtimeId,
        turnId: 'one',
        phase: 'active',
        title: 'display',
        approvals: [],
        updatedAt: '2025-01-03T00:00:00.000Z',
        capabilities: {
          send: true,
          busySend: 'steer',
          stop: true,
          approve: false,
          resume: true,
          native: {
            rename: true,
            goal: {
              revision: 'v1',
              objective: 'private',
              status: 'paused',
              operations: ['resume'],
            },
          },
        },
        directory: sessionDirectory(grant, { lastActivityAt: '2025-01-01T00:00:00.000Z' }),
        activity: { turnId: 'one' },
      },
      messages: [],
    };
    const text = JSON.stringify(
      deviceFrameSchema.parse({ type: 'update', streamId, seq: 1, update }),
    );
    for (const [directory, collaboration, allowed, sessionTools = false] of [
      [true, true, true, true],
      [false, false, true, true],
      [true, true, true],
      [false, true, true],
      [true, false, true],
      [false, false, true],
      [true, true, false],
    ]) {
      const frames = [];
      const stop = new AbortController();
      const lease = new Lease(
        { workspaces: [grant.view], announce() {}, canShare: () => allowed },
        {
          streamId,
          highWater: 1,
          recent: () => [],
          next: (seq) => (seq ? null : { seq: 1, text }),
        },
        stop.signal,
        (value) => assert.equal(value, 'ready'),
        assert.fail,
        new Map(),
        { online() {}, offline() {} },
      );
      assert.equal(lease.projection(update).session.directory, undefined);
      assert.equal(lease.projection(update).session.capabilities.native, undefined);
      server.once('connection', (ws, req) => {
        assert.equal(req.headers['x-chamber-directory'], '1');
        assert.equal(req.headers['x-chamber-session-tools'], '1');
        ws.on('message', (data) => {
          const frame = deviceFrameSchema.parse(JSON.parse(data));
          if (frame.type === 'hello') {
            assert(!String(data).includes(JSON.stringify(grant.cwd)));
            ws.send(
              JSON.stringify({
                type: 'ready',
                version: 1,
                ...(directory && { directory: true }),
                ...(sessionTools && { sessionTools: true }),
                ...(collaboration && { collaboration: true }),
                discovery: {
                  mode: 'all',
                  revision: 1,
                  excludedHarnesses: [],
                  excludedProjects: [],
                },
              }),
            );
          } else {
            frames.push(frame);
            stop.abort();
          }
        });
      });
      await lease.connect(
        { server: 'http://127.0.0.1:' + server.address().port, token: randomUUID() },
        () => {},
        assert.fail,
      );
      assert.equal(frames.length, 1);
      if (!allowed) assert.deepEqual(frames[0], { type: 'skip', streamId, seq: 1 });
      else {
        assert.equal(frames[0].seq, 1);
        assert.equal(!!frames[0].update.session.activity, collaboration);
        assert.deepEqual(
          frames[0].update.session.capabilities.native,
          sessionTools ? update.session.capabilities.native : undefined,
        );
        assert.equal(update.session.capabilities.native.goal.objective, 'private');
        assert.deepEqual(
          frames[0].update.session.directory,
          directory ? update.session.directory : undefined,
        );
      }
    }
  },
);
