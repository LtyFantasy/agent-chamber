/** RH-05a. Real SQLite, signatures and loopback HTTP. No real Windows process or startup link. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, randomUUID, sign } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:http');
const {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { background } = require('../dist/background');
const { compareVersions, parseRelease } = require('../dist/releases');
const { checkRelease, guardFile } = require('../dist/upgrade');
const { DatabaseSync } = require('node:sqlite');
const { notifyWorker } = require('../dist/worker-control');

const { account, programName, target } = require('../dist/platform');
const prefix = '/connector/' + target.channel + '/';
const initial = '1.2.0';
function publisher() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    release(version, content = version) {
      const bytes = Buffer.byteLength(content);
      const sha256 = createHash('sha256').update(content).digest('hex');
      const payload = Buffer.from(JSON.stringify([1, target.platform, version, bytes, sha256]));
      const signature = sign(null, payload, privateKey).toString('base64');
      return { schema: 1, platform: target.platform, version, bytes, sha256, signature };
    },
  };
}

async function until(predicate) {
  for (let i = 0; i < 250; i++) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail('Timed out waiting for simulated worker');
}

async function fixture(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'rh 试用-')));
  const exe = join(dir, 'download.exe');
  const config = join(dir, account().credential);
  const journal = join(dir, 'history.sqlite');
  const manager = join(dir, 'bin', programName);
  const base = join(dir, 'background', programName);
  const ctl = new AbortController();
  const { publicKey, release } = publisher();
  const f = {
    dir,
    exe,
    config,
    journal,
    manager,
    base,
    release,
    requests: [],
    launches: [],
    workers: [],
    activations: [],
    links: [],
    endpointId: randomUUID(),
    shortcut: 'absent',
    paired: 0,
    offer: release('1.10.0'),
    files: () => readdirSync(join(dir, 'bin')).sort(),
    target: () => join(dir, 'bin', 'worker-' + f.offer.sha256 + target.suffix),
  };
  writeFileSync(exe, initial);
  const server = createServer((req, res) => {
    f.requests.push({ path: req.url, headers: req.headers });
    if (req.url === prefix + 'release.json') {
      if (f.manifestResponse) return f.manifestResponse(res);
      return res.end(JSON.stringify(f.offer));
    }
    if (req.url === prefix + 'chamber-connector-' + f.offer.version + target.suffix) {
      if (f.binaryResponse) return f.binaryResponse(res);
      return res.end(f.offer.version);
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  f.origin = 'http://127.0.0.1:' + server.address().port;
  f.pair = async () => {
    f.paired++;
    writeFileSync(config, 'fixture-only-credentials', { flag: 'wx' });
    writeFileSync(journal, 'original-history', { flag: 'wx' });
    return { endpointId: f.endpointId };
  };
  f.host = {
    // Exercise the inherited-Desktop branch on both test runners.
    desktop: true,
    exe,
    build: { publicKey, version: initial },
    protect: (_, input) => input,
    endpoint: () => f.endpointId,
    site: () => ({ endpointId: f.endpointId, origin: f.origin }),
    async link(action, path, id, _, previous) {
      f.links.push({ action, path, id, previous });
      if (f.shortcut !== 'conflict') {
        if (action === 'install') f.shortcut = 'enabled';
        if (action === 'uninstall') f.shortcut = 'absent';
      }
      return f.shortcut;
    },
    async launch(install, id) {
      const version = readFileSync(install.exe, 'utf8');
      f.launches.push({ id, install, version });
      if (version === f.refuseSpawn) throw Error('Cannot start candidate');
      f.workers.push(f.command('worker', { id }, { exe: install.exe }));
    },
    activate(path, id) {
      f.activations.push({ path, id });
      return true;
    },
    async run({ log, signal, onIdleProbe, desktopClient }) {
      const { version } = f.launches.at(-1);
      f.log = (event) => log({ event });
      onIdleProbe(() => {
        f.probes = (f.probes ?? 0) + 1;
        return f.idle;
      });
      assert.equal(typeof desktopClient, 'function');
      if (version === f.crash) throw Error('Stopped before handshake');
      if (version !== f.holdReady) f.log('ready');
      if (!signal.aborted) await once(signal, 'abort');
    },
  };
  f.command = (action, options = {}, host = {}) =>
    background({ stateDir: dir, signal: ctl.signal, action, ...options }, { ...f.host, ...host });
  f.install = (options = {}, host = {}) =>
    f.command('install', { pair: f.pair, server: f.origin, ...options }, host);
  f.check = (only = false) => checkRelease(dir, f.host, only, ctl.signal);
  t.after(async () => {
    ctl.abort();
    server.closeAllConnections();
    await Promise.all(f.workers);
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return f;
}

test('signed manifest binds platform, version, size and digest to the pinned publisher', () => {
  const { publicKey, release } = publisher();
  const good = release('1.10.0');
  assert.equal(parseRelease(good, publicKey).version, '1.10.0');
  assert.ok(compareVersions('1.10.0', '1.9.9') > 0);
  for (const bad of [
    null,
    {},
    { schema: 2 },
    { platform: 'win32-arm64' },
    { platform: process.platform === 'win32' ? 'linux-x64' : 'win32-x64' },
    { version: '1.1.0' },
    { bytes: good.bytes + 1 },
    { sha256: 'a'.repeat(64) },
    { signature: good.signature.slice(1) },
    { signature: 'A'.repeat(86) + '==' },
    { bytes: 0 },
    { bytes: 1.5 },
    { bytes: 150 * 1024 * 1024 + 1 },
  ]) {
    const value = bad && Object.keys(bad).length ? { ...good, ...bad } : bad;
    assert.throws(() => parseRelease(value, publicKey));
  }
  for (const version of ['01.0.0', '2.0.0-rc', '2.0', '1.0.0/..', '9007199254740992.0.0'])
    assert.throws(() => parseRelease(release(version), publicKey));
  assert.throws(() => parseRelease(good, publisher().publicKey));
});

test('check only never downloads; downgrade and same-version replacement cannot stage', async (t) => {
  const f = await fixture(t);
  const installed = await f.install();
  assert.equal(installed.update.version, initial);
  assert.equal(installed.update.phase, 'idle');
  const available = await f.check(true);
  assert.equal(available.check, 'available');
  assert.equal(available.available, '1.10.0');
  assert.ok(available.checkedAt > 0);
  f.offer = f.release(initial);
  assert.equal((await f.check()).check, 'current');
  f.offer = f.release(initial, 'different bytes');
  assert.equal((await f.check()).check, 'rejected');
  f.offer = f.release('1.1.9');
  assert.equal((await f.check()).check, 'rejected');
  assert.deepEqual(f.files(), [programName]);
  assert.equal(f.requests.length, 4);
  for (const { path, headers } of f.requests) {
    assert.equal(path, prefix + 'release.json');
    assert.equal(headers.authorization, undefined);
    assert.equal(headers.cookie, undefined);
    assert.equal(headers['x-api-key'], undefined);
    assert.equal(headers['accept-encoding'], 'identity');
  }
  assert.doesNotMatch(JSON.stringify(await f.command('status')), /fixture-only|publicKey|sha256/);
});

test('manifest errors and redirects never trigger a binary request', async (t) => {
  const f = await fixture(t);
  await f.install();
  const badSignature = publisher().release('9.9.9');
  for (const respond of [
    (res) => res.writeHead(302, { location: '/unexpected' }).end(),
    (res) => res.writeHead(404).end(),
    (res) => res.end('{'),
    (res) => res.end(' '.repeat(16384) + JSON.stringify(f.offer)),
    (res) => res.end(JSON.stringify(badSignature)),
  ]) {
    f.manifestResponse = respond;
    assert.equal((await f.check()).check, 'unavailable');
  }
  assert.equal(f.requests.length, 5);
  assert.ok(f.requests.every(({ path }) => path === prefix + 'release.json'));
  assert.deepEqual(f.files(), [programName]);
});

test('bad binary, redirect, oversized header or stream and truncation leave no partial file', async (t) => {
  const f = await fixture(t);
  await f.install();
  for (const respond of [
    (res) => res.writeHead(307, { location: '/unexpected' }).end(),
    (res) => res.end('x'.repeat(f.offer.bytes)),
    (res) => res.end(f.offer.version + '!'),
    (res) => {
      res.write(f.offer.version);
      res.end('!');
    },
    (res) => res.end(f.offer.version.slice(1)),
  ]) {
    f.binaryResponse = respond;
    const update = await f.check();
    assert.equal(update.check, 'rejected');
    assert.equal(update.pending, undefined);
    assert.deepEqual(f.files(), [programName]);
  }
  assert.equal(f.requests.length, 10);
  assert.equal(f.launches.length, 1);
  f.binaryResponse = (res) => {
    res.write(f.offer.version.slice(0, 2));
    res.end(f.offer.version.slice(2));
  };
  assert.equal((await f.check()).phase, 'waitingForIdle');
  assert.equal(readFileSync(f.target(), 'utf8'), f.offer.version);
});

test('legacy install migrates the same device and startup identity without interrupting work', async (t) => {
  const f = await fixture(t);
  writeFileSync(f.exe, 'legacy');
  const legacy = await f.install({}, { build: null });
  const id = f.links[0].id;
  assert.equal(f.links[0].path, f.base);
  assert.equal(legacy.update, undefined);
  writeFileSync(f.exe, initial);
  const migrated = await f.install();
  assert.equal(migrated.update.version, 'legacy');
  assert.equal(migrated.update.pending, initial);
  assert.equal(migrated.update.phase, 'waitingForIdle');
  assert.equal(migrated.endpointId, legacy.endpointId);
  assert.deepEqual(
    f.links.find((link) => link.previous),
    {
      action: 'install',
      path: f.manager,
      previous: f.base,
      id,
    },
  );
  await f.install();
  assert.equal(f.launches.length, 1);
  assert.equal(readFileSync(f.base, 'utf8'), 'legacy');
  assert.equal(readFileSync(f.manager, 'utf8'), initial);
  await f.command('stop');
  const login = await f.command('login', { id }, { exe: f.manager });
  assert.equal(login.update.version, initial);
  assert.equal(login.update.phase, 'applied');
  assert.equal(login.endpointId, legacy.endpointId);
  assert.equal(login.startup, true);
  assert.ok(f.links.every((link) => link.id === id));
  assert.ok(
    f.launches.every(
      ({ install }) => install.id === id && install.endpointId === legacy.endpointId,
    ),
  );
  assert.deepEqual(
    f.launches.map(({ version }) => version),
    ['legacy', initial],
  );
  assert.equal(f.paired, 1);
  assert.equal(readFileSync(f.config, 'utf8'), 'fixture-only-credentials');
  assert.equal(readFileSync(f.journal, 'utf8'), 'original-history');
});

test('repeat install preserves trust, scope, site, device ID and login ownership', async (t) => {
  const f = await fixture(t);
  const first = await f.install();
  const again = await f.install();
  assert.equal(first.endpointId, again.endpointId);
  assert.equal(f.paired, 1);
  await assert.rejects(f.install({ explicitScope: true }));
  await assert.rejects(f.install({ server: 'http://127.0.0.1:1' }));
  await assert.rejects(f.install({ web: 'http://127.0.0.1:1' }));
  await assert.rejects(
    f.install({}, { build: { version: initial, publicKey: publisher().publicKey } }),
  );
  await assert.rejects(
    f.install({}, { site: () => ({ endpointId: randomUUID(), origin: f.origin }) }),
  );
  f.shortcut = 'conflict';
  await assert.rejects(f.install());
  await f.command('stop');
  await assert.rejects(f.command('start'));
  assert.equal((await f.command('status')).startupConflict, true);
  assert.equal(f.launches.length, 1);
  assert.equal(f.paired, 1);
});

test('an expired poll cannot download after a different launch takes over', async (t) => {
  const f = await fixture(t);
  await f.install();
  const old = f.launches[0].id;
  await f.command('stop');
  await f.command('start');
  assert.notEqual(f.launches.at(-1).id, old);
  await assert.rejects(
    checkRelease(f.dir, f.host, false, new AbortController().signal, old),
    /Disabled/,
  );
  assert.equal(f.requests.length, 0);
  assert.equal((await f.command('status')).update.phase, 'idle');
});

function mockWorkerTimers(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  // The CLI waits for a real worker/SQLite handshake using timers/promises.
  // Virtualize the worker's deadlines only, not that independent wait loop.
  // A second mock of the same method restores the fake delay in the next test.
  // Keep the original here and let the test runner restore its own timer mock.
  require('node:timers/promises').setTimeout = delay;
}

test('automatic check stages once and waits for an explicitly idle connected worker', async (t) => {
  mockWorkerTimers(t);
  const f = await fixture(t);
  await f.install();
  t.mock.timers.tick(15001);
  await until(async () => (await f.command('status')).update.pending === f.offer.version);
  assert.equal(f.requests.length, 2);
  t.mock.timers.tick(5100);
  assert.deepEqual(f.activations, []);
  f.idle = false;
  t.mock.timers.tick(5100);
  assert.deepEqual(f.activations, []);
  f.log('disconnected');
  f.idle = true;
  t.mock.timers.tick(5100);
  assert.deepEqual(f.activations, []);
  f.log('ready');
  await until(() => {
    t.mock.timers.tick(5100);
    return f.activations.length === 1;
  });
  assert.deepEqual(f.activations, [{ path: f.manager, id: f.launches[0].id }]);
  // The manager must acquire a fresh handover lease before the old worker may stop.
  assert.equal((await f.command('status')).running, true);
  // Simulate the 1.112.0 manager, which cannot send a pipe notification.
  t.mock.method(require('../dist/worker-control'), 'notifyWorker', () => {});
  const [active] = await Promise.all([
    f.command('activate', { id: f.activations[0].id }, { exe: f.manager }),
    until(() => {
      t.mock.timers.tick(250);
      return f.launches.length === 2;
    }),
  ]);
  assert.equal(active.update.phase, 'applied');
  assert.equal(active.update.version, f.offer.version);
  assert.equal(active.endpointId, f.endpointId);
  assert.equal(active.startup, true);
  assert.equal(f.launches.at(-1).install.exe, f.target());
  await f.command('activate', { id: f.activations[0].id }, { exe: f.manager });
  assert.equal(f.launches.length, 2);
});

test('attached Desktop survives activation, and cloud ready alone cannot confirm an inherited Desktop', async (t) => {
  mockWorkerTimers(t);
  const f = await fixture(t);
  await f.install();
  f.log('desktopConnected');
  f.idle = true;
  const root = join(f.dir, 'background');
  const guard = guardFile(join(root, 'desktop.lock'));
  const db = new DatabaseSync(join(root, 'control.sqlite'));
  const id = randomUUID();
  const current = () => db.prepare('SELECT instance FROM desktop_host').get()?.instance;
  try {
    db.prepare('INSERT INTO desktop_host(slot,instance,joined) VALUES(1,?,1)').run(id);
    await f.check();
    await until(() => {
      t.mock.timers.tick(5100);
      return f.activations.length === 1;
    });
    const activate = () =>
      f.command('activate', { id: f.activations.at(-1).id }, { exe: f.manager });
    const trial = activate();
    await until(
      () =>
        f.launches.length === 2 &&
        db.prepare('SELECT event FROM lifecycle').get().event === 'ready',
    );
    assert.equal((await f.command('status')).update.phase, 'verifying');
    f.log('desktopConnected');
    assert.equal((await f.command('status')).update.phase, 'verifying');
    f.log('codexWebSocket');
    const active = await trial;
    assert.equal(active.update.phase, 'applied');
    assert.equal(current(), id);
    assert.equal(f.paired, 1);
    f.offer = f.release('1.11.0');
    await f.check();
    await until(() => {
      t.mock.timers.tick(5100);
      return f.activations.length === 2;
    });
    const failure = activate();
    await until(
      () =>
        f.launches.length === 3 &&
        db.prepare('SELECT event FROM lifecycle').get().event === 'ready',
    );
    t.mock.timers.tick(61000);
    const reverted = await failure;
    assert.equal(reverted.update.blocked, '1.11.0');
    assert.equal(reverted.update.version, '1.10.0');
    assert.equal(current(), id);
    assert.equal(f.paired, 1);
  } finally {
    db.close();
    guard.close();
  }
});

test('unopened desktop does not permanently veto a staged update', async (t) => {
  mockWorkerTimers(t);
  const f = await fixture(t);
  await f.install();
  f.log('waitingForDesktop');
  f.idle = true;
  await f.check();
  await until(() => {
    t.mock.timers.tick(5100);
    return f.activations.length === 1;
  });
  const status = await f.command('status');
  assert.equal(status.running, true);
  assert.equal(status.update.phase, 'waitingForIdle');
});

test('no idle probes before staging, and a wake without a valid lease cannot stop a worker', async (t) => {
  mockWorkerTimers(t);
  const f = await fixture(t);
  await f.install();
  f.idle = true;
  await delay(60);
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  // Use real elapsed time as well to catch an accidental return of the 250ms interval.
  t.mock.timers.tick(14000);
  await delay(560);
  assert.equal(prepare.mock.callCount(), 0);
  prepare.mock.restore();
  assert.equal(f.probes ?? 0, 0);
  assert.equal(f.requests.length, 0);
  const id = f.launches[0].id;
  notifyWorker(id);
  await delay(40);
  assert.ok((await f.command('status')).running);
  await f.check();
  const db = new DatabaseSync(join(f.dir, 'background', 'control.sqlite'));
  try {
    const claim = db.prepare('INSERT OR REPLACE INTO handover VALUES(1,?,?)');
    claim.run(randomUUID(), Date.now() + 1800);
    await delay(80);
    assert.ok((await f.command('status')).running);
    claim.run(id, Date.now() - 1);
    await delay(80);
    assert.ok((await f.command('status')).running);
    f.idle = false;
    claim.run(id, Date.now() + 1800);
    await until(() => f.probes > 0);
    assert.ok((await f.command('status')).running);
    // A 1.112.0 manager only updates SQLite, without the new pipe.
    db.exec('UPDATE lifecycle SET requested=NULL');
    await until(async () => !(await f.command('status')).running);
    assert.equal((await f.command('status')).event, 'stopped');
  } finally {
    db.close();
  }
});

test('a manual stage rechecks the live interaction gate even after desktop connection', async (t) => {
  mockWorkerTimers(t);
  const f = await fixture(t);
  await f.install();
  await f.check();
  await until(() => {
    t.mock.timers.tick(510);
    return f.probes === 1;
  });
  assert.equal(f.probes, 1);
  f.log('desktopConnected');
  t.mock.timers.tick(5100);
  assert.ok(f.probes > 1);
  assert.deepEqual(f.activations, []);
  f.idle = true;
  await until(() => {
    t.mock.timers.tick(5100);
    return f.activations.length === 1;
  });
});

test('legacy stop survives silent loss of both notifications within the manager wait', async (t) => {
  mockWorkerTimers(t);
  t.mock.method(require('../dist/worker-control'), 'observeControl', () => () => {});
  const f = await fixture(t);
  await f.install();
  const db = new DatabaseSync(join(f.dir, 'background', 'control.sqlite'));
  try {
    db.exec('UPDATE lifecycle SET requested=NULL');
    t.mock.timers.tick(11999);
    assert.equal((await f.command('status')).event, 'stopping');
    t.mock.timers.tick(1);
    await until(async () => !(await f.command('status')).running);
    assert.equal((await f.command('status')).event, 'stopped');
    assert.equal(f.requests.length, 0);
  } finally {
    db.close();
  }
});

test('checking, downloading and verifying are observable; a transfer cannot overlap', async (t) => {
  const f = await fixture(t);
  await f.install();
  const manifest = Promise.withResolvers();
  const binary = Promise.withResolvers();
  f.manifestResponse = manifest.resolve;
  f.binaryResponse = binary.resolve;
  const pending = f.check();
  const json = await manifest.promise;
  assert.equal((await f.command('status')).update.phase, 'checking');
  await assert.rejects(f.check(), /in progress/);
  json.end(JSON.stringify(f.offer));
  const file = await binary.promise;
  assert.equal((await f.command('status')).update.phase, 'downloading');
  await assert.rejects(f.check(true), /in progress/);
  file.end(f.offer.version);
  assert.equal((await pending).phase, 'waitingForIdle');
  await f.command('stop');
  f.holdReady = f.offer.version;
  const start = f.command('start');
  await until(() => {
    if (f.launches.length !== 2) return false;
    // The parent releases the command lock before waiting for a worker handshake.
    const lock = guardFile(join(f.dir, 'background', 'command.lock'));
    lock?.close();
    return !!lock;
  });
  assert.equal((await f.command('status')).update.phase, 'verifying');
  await assert.rejects(f.check(), /Inactive channel/);
  f.log('ready');
  assert.equal((await start).update.phase, 'applied');
});

for (const failure of ['refuseSpawn', 'crash']) {
  test(
    failure + ' rolls back to the last confirmed image and quarantines the bad version',
    async (t) => {
      const f = await fixture(t);
      await f.install();
      await f.check();
      await f.command('stop');
      const good = await f.command('start');
      const stable = good.update.version;
      assert.equal(stable, f.offer.version);
      f.offer = f.release('2.0.0');
      await f.check();
      f[failure] = f.offer.version;
      await f.command('stop');
      const restored = await f.command('start');
      assert.equal(restored.running, true);
      assert.equal(restored.event, 'ready');
      assert.equal(restored.startup, true);
      assert.equal(restored.endpointId, good.endpointId);
      assert.equal(restored.update.phase, 'rolledBack');
      assert.equal(restored.update.version, stable);
      assert.equal(restored.update.blocked, f.offer.version);
      assert.equal(restored.update.pending, undefined);
      assert.deepEqual(
        f.launches.map(({ version }) => version),
        [initial, stable, '2.0.0', stable],
      );
      assert.equal(existsSync(f.target()), false);
      const before = f.requests.length;
      assert.equal((await f.check()).check, 'rejected');
      assert.equal(f.requests.length, before + 1);
      assert.equal(f.launches.length, 4);
      f.offer = f.release('2.0.1');
      assert.equal((await f.check()).pending, '2.0.1');
      assert.equal(f.paired, 1);
    },
  );
}

test('occupied target and modified staged image cannot replace trusted binaries', async (t) => {
  const f = await fixture(t);
  await f.install();
  const occupied = f.target();
  writeFileSync(occupied, 'foreign', { flag: 'wx' });
  assert.equal((await f.check()).check, 'rejected');
  assert.equal(readFileSync(occupied, 'utf8'), 'foreign');
  f.offer = f.release('1.11.0');
  await f.check();
  assert.equal((await f.check()).check, 'staged');
  const pending = f.target();
  writeFileSync(pending, 'tampered');
  await f.command('stop');
  const status = await f.command('start');
  assert.equal(status.update.check, 'rejected');
  assert.equal(status.update.blocked, '1.11.0');
  assert.equal(status.update.version, initial);
  assert.deepEqual(
    f.launches.map(({ version }) => version),
    [initial, initial],
  );
  assert.equal(readFileSync(pending, 'utf8'), 'tampered');
  assert.equal(readFileSync(occupied, 'utf8'), 'foreign');
});

for (const action of ['revoked', 'uninstall']) {
  test(action + ' during transfer wins over a late successful response', async (t) => {
    const f = await fixture(t);
    await f.install();
    const binary = Promise.withResolvers();
    f.binaryResponse = binary.resolve;
    const download = f.check();
    const file = await binary.promise;
    if (action === 'revoked') f.log('revoked');
    else await f.command('uninstall');
    file.end(f.offer.version);
    await assert.rejects(download, /Disabled/);
    const status = await f.command('status');
    assert.equal(status.startup, false);
    if (action === 'revoked') assert.equal(status.reason, 'revoked');
    else assert.equal(status.installed, false);
    assert.equal(status.update?.pending, undefined);
    assert.equal(existsSync(f.target()), false);
    assert.ok(!existsSync(join(f.dir, 'bin')) || !f.files().some((file) => file.endsWith('.part')));
    assert.equal(f.launches.length, 1);
  });
}

test('login preflight precedes pairing and never interferes with a manual install', async (t) => {
  const f = await fixture(t);
  const { StartupError, startupHint } = require('../dist/platform/startup');
  const blocked = new StartupError('unsafe_unit_dir', 'secret-test-argument');
  f.host.checkStartup = () => {
    throw blocked;
  };
  await assert.rejects(f.install(), { issue: 'unsafe_unit_dir' });
  assert.equal(f.paired, 0);
  assert.equal(f.launches.length, 0);
  assert.equal((await f.command('status')).paired, false);
  assert.match(startupHint(blocked.issue), /--no-startup/);
  assert.doesNotMatch(startupHint(blocked.issue), /secret-test/);
  const manual = await f.install({ startup: false });
  assert.equal(manual.running, true);
  assert.equal(manual.startup, false);
  assert.equal((await f.install()).startup, false);
  assert.equal(f.links.length, 0);
  assert.equal(f.paired, 1);
});

test('after approval a failed registration preserves signed channel, diagnostics and original device', async (t) => {
  const f = await fixture(t);
  const { StartupError } = require('../dist/platform/startup');
  const blocked = async () => {
    throw new StartupError('unsafe_wants_dir', 'sensitive-hidden-path');
  };
  await assert.rejects(f.install({}, { link: blocked }), { issue: 'unsafe_wants_dir' });
  for (const action of ['status', 'stop', 'uninstall']) {
    const state = await f.command(action, {}, { link: blocked });
    assert.equal(state.startupIssue, 'unsafe_wants_dir');
    assert.equal(state.startupConflict, true);
    assert.equal(state.cleanupPending, true);
    assert.equal(state.installed, false);
    assert.equal(state.paired, true);
    assert.equal(state.endpointId, f.endpointId);
    assert.equal(state.update.version, initial);
    assert.doesNotMatch(JSON.stringify(state), /sensitive-hidden/);
    assert.ok(existsSync(f.base) && existsSync(f.manager));
  }
  await assert.rejects(f.install({ explicitScope: true }), { issue: 'existing_install_options' });
  await assert.rejects(f.install({ startup: false }), { issue: 'existing_install_options' });
  assert.equal(f.launches.length, 0);
  const repaired = await f.command('install');
  assert.equal(repaired.endpointId, f.endpointId);
  assert.equal(repaired.startup, true);
  assert.equal(repaired.running, true);
  assert.equal(repaired.startupIssue, undefined);
  assert.equal(f.paired, 1);
  assert.equal((await f.command('uninstall')).event, 'uninstalled');
  assert.equal(readFileSync(f.journal, 'utf8'), 'original-history');
});

test('an inaccessible login entry cannot hide a running profile or remove a foreign file', async (t) => {
  const f = await fixture(t);
  const { StartupError } = require('../dist/platform/startup');
  await f.install();
  const blocked = {
    link: async () => {
      throw new StartupError('unsafe_unit_dir');
    },
  };
  const active = await f.command('status', {}, blocked);
  assert.equal(active.paired, true);
  assert.equal(active.running, true);
  assert.equal(active.installed, true);
  assert.equal(active.startupIssue, 'unsafe_unit_dir');
  const pending = await f.command('uninstall', {}, blocked);
  assert.equal(pending.cleanupPending, true);
  assert.ok(existsSync(f.manager));
  assert.equal((await f.command('uninstall')).event, 'uninstalled');
});
