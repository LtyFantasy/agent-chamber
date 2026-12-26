const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { background } = require('../dist/background');
const { startupLink } = require('../dist/desktop/startup');

const { account, programName } = require('../dist/platform');
function fixture(t) {
  const dir = realpathSync.native(mkdtempSync(join(__dirname, "background-测试 ' &-")));
  const download = join(dir, 'download.exe');
  const copy = join(dir, 'background', programName);
  const config = join(dir, account().credential);
  const journal = join(dir, 'endpoint.sqlite');
  const proxy = join(dir, 'codex.exe');
  writeFileSync(download, 'download');
  writeFileSync(proxy, 'proxy');
  const ctl = new AbortController();
  const state = {
    dir,
    download,
    copy,
    config,
    journal,
    proxy,
    calls: [],
    workers: [],
    shortcut: 'absent',
    endpoint: randomUUID(),
  };
  const host = {
    exe: download,
    protect: (_, input) => input,
    endpoint: () => {
      if (!existsSync(config)) throw new Error('No credentials');
      return state.endpoint;
    },
    async link(operation, exe, id) {
      assert.equal(exe, copy);
      assert.equal(id, state.id ?? id);
      state.id = id;
      if (state.shortcut !== 'conflict') {
        if (operation === 'install') state.shortcut = 'enabled';
        if (operation === 'uninstall') state.shortcut = 'absent';
      }
      return state.shortcut;
    },
    async launch(install, id) {
      assert.equal(install.exe, copy);
      assert.equal(readFileSync(copy, 'utf8'), 'download');
      state.home = install.home;
      state.workers.push(state.command('worker', { id }, copy));
    },
    async run({ signal, log }, proxy, external) {
      state.external = external;
      state.calls.push(proxy ?? 'desktop');
      state.log = (event) => log({ event, endpointId: 'private' });
      if (state.fail) throw new Error('unprintable secret');
      state.log(proxy ? 'ready' : 'waitingForDesktop');
      await new Promise((resolve) => {
        state.finish = resolve;
        signal.addEventListener(
          'abort',
          () => {
            if (state.drain) state.log('waitingForDesktopExit');
            else resolve();
          },
          { once: true },
        );
      });
    },
  };
  state.command = (action, args, exe = download) =>
    background({ stateDir: dir, signal: ctl.signal, action, ...args }, { ...host, exe });
  state.pair = async () => {
    writeFileSync(config, 'credential', { flag: 'wx' });
    writeFileSync(journal, 'history', { flag: 'wx' });
    return { endpointId: state.endpoint };
  };
  t.after(async () => {
    ctl.abort();
    state.finish?.();
    await Promise.all(state.workers);
    rmSync(dir, { recursive: true, force: true });
  });
  return state;
}

test('a future Codex profile and unavailable client do not block background discovery', async (t) => {
  const f = fixture(t);
  const old = process.env.CODEX_HOME;
  try {
    const home = join(f.dir, 'future');
    process.env.CODEX_HOME = home;
    await f.command('install', { pair: f.pair, kimiOnly: true });
    assert.equal(f.home, home);
    assert.equal(existsSync(home), false);
    f.log('ready');
    f.log('kimi_unavailable');
    assert.equal((await f.command('status')).event, 'waitingForDesktop');
    f.log('desktopConnected');
    assert.equal((await f.command('status')).event, 'ready');
    assert.equal((await f.command('status')).codex, 'desktopConnected');
    f.log('desktopIdentityRejected');
    assert.equal((await f.command('status')).codex, 'desktopIdentityRejected');
    f.log('desktopServerUnavailable');
    assert.equal((await f.command('status')).codex, 'desktopServerUnavailable');
    f.log('ready');
    f.log('codex_unavailable');
    assert.equal((await f.command('status')).event, 'ready');
    f.log('disconnected');
    assert.equal((await f.command('status')).event, 'disconnected');
  } finally {
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
  }
});

test('explicit local server persists privately and is never combined with proxy', async (t) => {
  const f = fixture(t);
  const external = { url: 'ws://127.0.0.1:11111', token: 'fixture-only' };
  await assert.rejects(
    f.command('install', { pair: f.pair, external, proxy: f.proxy }),
    /Ambiguous/,
  );
  await assert.rejects(
    f.command('install', { pair: f.pair, external: { ...external, url: 'ws://example.com' } }),
    /local/,
  );
  await f.command('install', { pair: f.pair, external });
  assert.deepEqual(f.external, external);
  f.log('desktopConnected');
  f.log('ready');
  f.log('codexWebSocket');
  const status = await f.command('status');
  assert.equal(status.event, 'ready');
  assert.equal(status.codex, 'codexWebSocket');
  assert.doesNotMatch(JSON.stringify(status), /fixture-only|11111/);
  await f.command('stop');
  f.external = undefined;
  await f.command('start');
  assert.deepEqual(f.external, external);
  await assert.rejects(
    f.command('install', { external: { ...external, token: 'another' } }),
    /changing options/,
  );
});

test('explicit install only, one worker, private status and login after download moves', async (t) => {
  const f = fixture(t);
  const { command, pair, copy, download } = f;
  await assert.rejects(command('start'), /Install first/);
  assert.equal((await command('status')).installed, false);
  await assert.rejects(command('install'), /No credentials/);
  const installed = await command('install', { pair });
  assert.equal(installed.startup, true);
  assert.equal(installed.endpointId, f.endpoint);
  assert.equal(installed.event, 'waitingForDesktop');
  assert.equal((await command('install')).running, true);
  assert.equal((await command('start')).running, true);
  assert.deepEqual(f.calls, ['desktop']);
  f.log('private path or secret');
  assert.doesNotMatch(JSON.stringify(await command('status')), /private|secret|download|desktop\./);
  unlinkSync(download);
  const stopped = await command('stop', {}, copy);
  assert.equal(stopped.event, 'stopped');
  assert.equal(stopped.running, false);
  assert.equal(stopped.startup, true);
  await assert.rejects(command('login', { id: randomUUID() }, copy), /Unexpected/);
  assert.equal((await command('login', { id: f.id }, copy)).running, true);
  assert.equal(f.calls.length, 2);
  f.drain = true;
  const draining = await command('uninstall', {}, copy);
  assert.equal(draining.event, 'waitingForDesktopExit');
  assert.equal(draining.installed, false);
  assert.equal(draining.startup, false);
  assert.equal(draining.cleanupPending, true);
  f.finish();
  await Promise.all(f.workers);
  await assert.rejects(command('start'), /Install first/);
  writeFileSync(download, 'download');
  const uninstalled = await command('uninstall');
  assert.equal(uninstalled.paired, true);
  assert.equal(uninstalled.running, false);
  assert.equal(existsSync(copy), false);
  assert.equal(readFileSync(f.journal, 'utf8'), 'history');
  await assert.rejects(command('login', { id: f.id }, copy), /Install first/);
});

test('proxy-only install, no autostart, worker fault and crash recovery with a fresh lock', async (t) => {
  const f = fixture(t);
  await f.pair();
  f.fail = true;
  const options = { proxy: f.proxy, startup: false };
  await f.command('install', options);
  await Promise.all(f.workers);
  assert.equal((await f.command('status')).event, 'failed');
  assert.equal(f.id, undefined);
  f.fail = false;
  assert.equal((await f.command('start')).event, 'ready');
  await assert.rejects(f.command('install', { startup: false }), /changing options/);
  await f.command('stop');
  // A previous worker died without updating the last ready event. No process holds its lock.
  const db = new DatabaseSync(join(f.dir, 'background', 'control.sqlite'));
  db.exec("UPDATE lifecycle SET event='ready'");
  db.close();
  assert.equal((await f.command('status')).event, 'crashed');
  assert.equal((await f.command('start')).running, true);
  assert.deepEqual(f.calls, [f.proxy, f.proxy, f.proxy]);
  await f.command('stop');
  f.endpoint = randomUUID();
  await f.command('start');
  await Promise.all(f.workers);
  assert.equal((await f.command('status')).event, 'failed');
  assert.equal(f.calls.length, 3);
  assert.equal((await f.command('uninstall')).installed, false);
  assert.equal(f.id, undefined);
});

for (const reason of ['revoked', 'unauthorized']) {
  test(reason + ' prevents login recovery without killing an attached desktop', async (t) => {
    const f = fixture(t);
    await f.command('install', { pair: f.pair });
    f.log(reason);
    f.log('waitingForDesktopExit');
    const draining = await f.command('status');
    assert.equal(draining.reason, reason);
    assert.equal(draining.event, 'waitingForDesktopExit');
    assert.equal(draining.startup, false);
    f.finish();
    await Promise.all(f.workers);
    const finished = await f.command('status');
    assert.equal(finished.event, reason);
    assert.equal(finished.running, false);
    await assert.rejects(f.command('login', { id: f.id }, f.copy), /Unexpected/);
    assert.equal(f.calls.length, 1);
  });
}

test('foreign executables and edited shortcuts are never overwritten or deleted', async (t) => {
  const f = fixture(t);
  await f.pair();
  await assert.rejects(f.command('install', { proxy: 'codex.exe' }), /Invalid proxy/);
  writeFileSync(f.copy, 'foreign');
  await assert.rejects(f.command('install'), /Occupied/);
  assert.equal(readFileSync(f.copy, 'utf8'), 'foreign');
  unlinkSync(f.copy);
  await f.command('install');
  await f.command('stop');
  f.shortcut = 'conflict';
  const status = await f.command('uninstall');
  assert.equal(status.startupConflict, true);
  assert.equal(f.shortcut, 'conflict');
  f.shortcut = 'absent';
  writeFileSync(f.copy, 'changed');
  assert.equal((await f.command('uninstall')).cleanupPending, true);
  assert.equal(readFileSync(f.copy, 'utf8'), 'changed');
});

test('development CLI and invalid flags never install or echo arguments', (t) => {
  const f = fixture(t);
  for (const args of [
    ['install'],
    ['start', '--no-startup'],
    ['status', '--server', 'private'],
    ['status', '--legacy'],
    ['start', '--no-browser'],
  ]) {
    const child = spawnSync(
      process.execPath,
      [join(__dirname, '../dist/cli.js'), ...args, '--state-dir', f.dir],
      {
        env: { ...process.env, CHAMBER_PAIRING_CODE: 'private' },
        encoding: 'utf8',
        windowsHide: true,
      },
    );
    assert.equal(child.status, 1);
    assert.doesNotMatch(child.stdout + child.stderr, /private/);
    assert.equal(existsSync(f.copy), false);
  }
});

test(
  'Windows COM shortcut lifecycle in a disposable folder only',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = fixture(t);
    const id = randomUUID();
    const check = (action, path = f.copy) => startupLink(action, path, id, f.dir);
    assert.equal(await check('install'), 'enabled');
    assert.equal(await check('status'), 'enabled');
    assert.equal(await check('install', f.download), 'conflict');
    assert.equal(await check('uninstall', f.download), 'conflict');
    assert.equal(readdirSync(f.dir).filter((name) => name.endsWith('.lnk')).length, 1);
    assert.equal(await startupLink('install', f.download, id, f.dir, f.proxy), 'conflict');
    assert.equal(await startupLink('install', f.download, id, f.dir, f.copy), 'enabled');
    assert.equal(await check('status', f.download), 'enabled');
    assert.equal(await check('uninstall'), 'conflict');
    assert.equal(await check('uninstall', f.download), 'absent');
    assert.equal(await check('status'), 'absent');
    assert.equal(readdirSync(f.dir).filter((name) => /\.(?:lnk|bak)$/.test(name)).length, 0);
  },
);
