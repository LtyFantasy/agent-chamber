/** AGENT-CODE-HOOK | Remote Harness §12.28. Never edit a real LaunchAgents folder. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createServer } = require('node:net');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { account, target, supportsPackage, checkProfile } = require('../dist/platform');
const { darwinStartup, checkDarwinStartup } = require('../dist/platform/darwin-startup');
const { darwinProcess, darwinInbox, darwinOwnedInbox } = require('../dist/platform/darwin-process');

const mac = { skip: process.platform !== 'darwin' || process.arch !== 'arm64' };
const unix = { skip: process.platform === 'win32' };
function temporary(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'rh19-')));
  const env = { ...process.env };
  process.env.HOME = join(root, 'QA & <user>');
  fs.mkdirSync(process.env.HOME, { mode: 0o700 });
  t.after(() => {
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'CLAUDE_CODE_TMPDIR']) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return process.env.HOME;
}

test('Apple Silicon binds the native channel and a separate private key across login', mac, (t) => {
  const home = temporary(t);
  process.env.XDG_CONFIG_HOME = process.env.XDG_STATE_HOME = join(home, 'ssh-only');
  const host = account();
  assert(supportsPackage());
  assert.deepEqual(target, { platform: 'darwin-arm64', channel: 'macos-arm64', suffix: '' });
  assert.equal(
    host.state(),
    join(home, 'Library/Application Support/Agent Chamber/remote-connector'),
  );
  checkProfile(host.state(), true);
  const plain = Buffer.from('private input');
  const sealed = host.protect('Protect', plain);
  const key = join(home, '.config/agent-chamber/connector/macos.key');
  assert(!sealed.includes(plain));
  assert.equal(fs.statSync(key).mode & 0o777, 0o600);
  assert(!fs.existsSync(process.env.XDG_CONFIG_HOME));
  delete process.env.XDG_CONFIG_HOME;
  assert.deepEqual(host.protect('Unprotect', sealed), plain);
  const altered = Buffer.from(sealed);
  altered[altered.length - 1] ^= 1;
  assert.throws(() => host.protect('Unprotect', altered));
  fs.chmodSync(key, 0o640);
  assert.throws(() => host.protect('Unprotect', sealed));
  fs.unlinkSync(key);
  assert.throws(() => host.protect('Unprotect', sealed));
  assert(!fs.existsSync(key));
});

test(
  'LaunchAgent preserves argument boundaries, exact ownership and previous-manager recovery',
  unix,
  async (t) => {
    const home = temporary(t);
    const root = join(home, 'Library/LaunchAgents');
    const exe = join(
      home,
      'Library/Application Support/Agent Chamber/test "a" $x/chamber-connector',
    );
    const id = randomUUID();
    const link = (action) => darwinStartup(action, exe, id, root);
    checkDarwinStartup();
    assert.equal(await link('status'), 'absent');
    assert(!fs.existsSync(root));
    await assert.rejects(darwinStartup('install', exe, 'bad/label', root));
    await assert.rejects(darwinStartup('install', exe + '\nx', id, root));
    assert.equal(await link('install'), 'enabled');
    assert.equal(await link('install'), 'enabled');
    assert.equal(await link('status'), 'enabled');
    const file = join(root, 'pro.tianyu.chamber.connector.' + id + '.plist');
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert(text.includes('QA &amp; &lt;user&gt;'));
    assert(!text.includes('/bin/sh'));
    if (process.platform === 'darwin') {
      const plist = JSON.parse(
        execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], {
          encoding: 'utf8',
        }),
      );
      assert.deepEqual(plist.ProgramArguments, [exe, 'login', id]);
      assert.equal(plist.EnvironmentVariables.HOME, home);
      assert.equal(plist.RunAtLoad, true);
      assert.equal(plist.KeepAlive, undefined);
    }
    const next = exe + '.new';
    assert.equal(await darwinStartup('install', next, id, root), 'conflict');
    assert.equal(await darwinStartup('install', next, id, root, exe), 'enabled');
    assert.equal(await link('uninstall'), 'conflict');
    assert.equal(await darwinStartup('uninstall', next, id, root), 'absent');
    assert(!fs.existsSync(file));
    fs.writeFileSync(file, 'owner content', { mode: 0o600 });
    for (const op of ['install', 'status', 'uninstall']) assert.equal(await link(op), 'conflict');
    assert.equal(fs.readFileSync(file, 'utf8'), 'owner content');
    fs.unlinkSync(file);
    fs.symlinkSync('missing', file);
    assert.equal(await link('install'), 'conflict');
    assert(fs.lstatSync(file).isSymbolicLink());
  },
);

test(
  'LaunchAgent preflight rejects redirects and shared folders, including a change after authorization',
  unix,
  async (t) => {
    const home = temporary(t);
    const root = join(home, 'Library/LaunchAgents');
    const id = randomUUID(),
      exe = join(home, 'manager');
    const issue = { issue: 'unsafe_launch_agents_dir' };
    fs.symlinkSync(home, join(home, 'Library'));
    assert.throws(() => checkDarwinStartup(), issue);
    fs.unlinkSync(join(home, 'Library'));
    fs.mkdirSync(root, { recursive: true, mode: 0o755 });
    checkDarwinStartup();
    fs.chmodSync(root, 0o775);
    assert.throws(() => checkDarwinStartup(), issue);
    for (const action of ['install', 'status', 'uninstall'])
      await assert.rejects(darwinStartup(action, exe, id, root), issue);
    assert.deepEqual(fs.readdirSync(root), []);
    assert.equal(fs.statSync(root).mode & 0o777, 0o775);
  },
);

test(
  'Darwin rejects mismatched PID domains, stale incarnations and a socket held by a different PID',
  mac,
  async (t) => {
    const home = temporary(t);
    const pid = process.pid;
    assert(darwinProcess(pid, Date.now(), 'darwin'));
    assert(!darwinProcess(pid, 1, 'darwin'));
    assert(!darwinProcess(pid, Date.now(), 'linux'));
    assert(!darwinProcess(-1, Date.now(), 'darwin'));
    assert(darwinInbox('/tmp/cc-socks/' + pid + '.sock', pid));
    assert(!darwinInbox('/tmp/cc-socks/' + pid + '.sock', pid + 1));
    assert(!darwinInbox('/tmp/other/cc-socks/' + pid + '.sock'));
    process.env.CLAUDE_CODE_TMPDIR = home;
    const root = join(home, 'cc-socks');
    fs.mkdirSync(root, { mode: 0o700 });
    const file = join(root, process.ppid + '.sock');
    const srv = createServer();
    srv.listen(file);
    await once(srv, 'listening');
    try {
      fs.chmodSync(file, 0o600);
      assert(darwinInbox(file, process.ppid));
      assert(!darwinOwnedInbox(file));
    } finally {
      await new Promise((r) => srv.close(r));
    }
  },
);
