const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  existsSync,
  writeFileSync,
  renameSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const {
  prepareDesktopHost,
  desktopClient,
  releaseDesktopImages,
} = require('../dist/desktop/client');
const { activeHost, serveDesktop } = require('../dist/desktop/host');
const { dpapi } = require('../dist/pairing');
const { digest, imagePath } = require('../dist/releases');

test('reclaim only a mapped, no-longer-referenced image with matching bytes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rh-images-'));
  const root = join(dir, 'background');
  mkdirSync(root);
  const db = new DatabaseSync(join(root, 'control.sqlite'));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  prepareDesktopHost(db);
  const channel = { manager: { version: '1.0.0', sha256: 'a'.repeat(64) } };
  const candidates = [];
  for (const version of ['1.1.0', '1.2.0', '1.3.0']) {
    const path = join(dir, 'stage');
    writeFileSync(path, version);
    const image = { version, sha256: await digest(path) };
    const file = imagePath(dir, channel, image);
    renameSync(path, file);
    db.prepare('INSERT INTO desktop_images VALUES(?,?)').run(image.sha256, version);
    candidates.push({ file, image });
  }
  channel.previous = candidates[1].image;
  writeFileSync(candidates[2].file, 'other');
  await releaseDesktopImages(db, dir, channel);
  assert.deepEqual(
    candidates.map(({ file }) => existsSync(file)),
    [false, true, true],
  );
});
const windows = { skip: process.platform !== 'win32', timeout: 35000 };

async function until(predicate) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail('Desktop state timed out');
}

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rh-host-'));
  const root = join(dir, 'background');
  mkdirSync(root);
  const path = join(root, 'control.sqlite');
  const db = new DatabaseSync(path);
  db.exec(
    'CREATE TABLE lifecycle(slot INTEGER PRIMARY KEY,requested TEXT,enabled INTEGER,reason TEXT)',
  );
  prepareDesktopHost(db);
  const ctl = new AbortController();
  const identity = { id: randomUUID(), home: dir, endpointId: randomUUID() };
  const token = randomUUID();
  const f = {
    db,
    identity,
    token,
    path,
    launch: randomUUID(),
    clients: 0,
    closed: 0,
    released: 0,
    starts: 0,
    canRetire: false,
  };
  db.prepare('INSERT INTO lifecycle VALUES(1,?,1,NULL)').run(f.launch);
  const platform = {
    async start(report) {
      f.starts++;
      f.report = report;
      return {
        address: 'test',
        codex: { url: 'ws://127.0.0.1:1234', token, managed: true },
        get clients() {
          return f.clients;
        },
        exited: new Promise((resolve) => {
          f.exit = resolve;
        }),
        retireIfIdle: () => f.canRetire && !f.clients,
        close: async () => {
          f.closed++;
        },
      };
    },
    acquire: async () => ({
      ended: new Promise(() => {}),
      release: async () => {
        f.released++;
      },
    }),
    protect: (buf) => dpapi('Protect', buf),
  };
  f.active = () => activeHost(root, db);
  f.start = () => serveDesktop(root, f.launch, identity, ctl.signal, platform);
  f.host = f.start();
  t.after(async () => {
    f.clients = 0;
    ctl.abort();
    await f.host;
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await until(f.active);
  f.attach = (scope = identity) => {
    const ctl = new AbortController();
    const peer = { ctl, events: [] };
    const client = desktopClient(db, dir, f.launch, scope, '', assert.fail);
    peer.done = client(
      {
        signal: ctl.signal,
        onWaiting: (fn) => {
          peer.retire = fn;
        },
        log: ({ event }) => peer.events.push(event),
      },
      async ({ codex, signal }) => {
        peer.connected = codex.token === token;
        if (!signal.aborted) await once(signal, 'abort');
      },
    );
    return peer;
  };
  return f;
}

test(
  'desktop lease and engine survive worker exit, stale identity and loss of the cloud lease',
  windows,
  async (t) => {
    const f = await fixture(t);
    const host = f.active().instance;
    await f.start();
    assert.equal(f.starts, 1);
    const peer = f.attach();
    await until(() => peer.retire);
    assert.ok(!peer.connected);
    assert.equal(await peer.retire(), false);
    f.clients = 1;
    f.report('desktopConnected');
    await until(() => peer.connected);
    assert.equal(await peer.retire(), false);
    peer.ctl.abort();
    await peer.done;
    assert.equal(f.released, 0);
    assert.equal(f.closed, 0);
    assert.equal(f.active().instance, host);
    f.launch = randomUUID();
    f.db.prepare('UPDATE lifecycle SET requested=?').run(f.launch);
    const other = f.attach({ ...f.identity, endpointId: randomUUID() });
    await assert.rejects(other.done, /Desktop unavailable/);
    assert.ok(!other.connected);
    const next = f.attach();
    await until(() => next.connected);
    assert.ok(!readFileSync(f.path).includes(f.token));
    f.db.exec("UPDATE lifecycle SET reason='revoked'");
    await until(() => f.released);
    assert.equal(f.closed, 0);
    await next.done;
    f.clients = 0;
    await f.host;
    assert.equal(f.closed, 1);
    assert.equal(f.released, 1);
    assert.ok(!f.active());
  },
);

test('only the current launch can withdraw an unused bridge for a late CLI', windows, async (t) => {
  const f = await fixture(t);
  const first = f.attach();
  await until(() => first.retire);
  f.canRetire = true;
  f.launch = randomUUID();
  f.db.prepare('UPDATE lifecycle SET requested=?').run(f.launch);
  assert.equal(await first.retire(), false);
  await first.done;
  assert.equal(f.released, 0);
  const second = f.attach();
  await until(() => second.retire);
  assert.equal(await second.retire(), true);
  await second.done;
  await f.host;
  assert.equal(f.released, 1);
  assert.equal(f.closed, 1);
  assert.ok(!second.connected);
});
