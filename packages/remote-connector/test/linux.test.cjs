/** AGENT-CODE-HOOK | Remote Harness §12.26. All profile files and units
 * use per-test roots. Never install into the developer's login session. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { account, target, programName, readCredential, checkProfile } = require('../dist/platform');
const { currentProcess, nativeInbox, canWriteInbox, ipcAddress } = require('../dist/platform/ipc');
const { linuxStartup, checkLinuxStartup } = require('../dist/platform/linux-startup');
const { unixExecutable } = require('../dist/platform/unix');
const { discoverProxy } = require('../dist/codex-rpc');
const linux = { skip: process.platform !== 'linux' };
function home(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'chamber-linux-')));
  // os.homedir() reads the native environment, not a replaced JS object.
  const prev = { ...process.env };
  process.env.HOME = dir;
  process.env.XDG_STATE_HOME = join(dir, 'state');
  process.env.XDG_CONFIG_HOME = join(dir, 'config');
  t.after(() => {
    for (const name of [
      'HOME',
      'PATH',
      'XDG_STATE_HOME',
      'XDG_CONFIG_HOME',
      'XDG_RUNTIME_DIR',
      'TMPDIR',
    ]) {
      if (prev[name] === undefined) delete process.env[name];
      else process.env[name] = prev[name];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test(
  'Linux separates state, user key and login data, and validates device files before reading',
  linux,
  (t) => {
    const dir = home(t),
      host = account(),
      state = host.state();
    assert.equal(state, join(dir, 'state/agent-chamber/remote-connector'));
    assert.equal(host.credential, 'device.sealed');
    assert.equal(programName, 'chamber-connector');
    assert.equal(target.platform, 'linux-x64');
    checkProfile(state, true);
    const plain = Buffer.from('only a test'),
      value = host.protect('Protect', plain);
    assert(!value.includes(plain));
    assert(!host.protect('Protect', plain).equals(value));
    const key = join(dir, 'config/agent-chamber/connector/profile.key');
    assert.equal(fs.statSync(key).mode & 0o777, 0o600);
    assert.equal(fs.statSync(state).mode & 0o777, 0o700);
    const path = join(state, host.credential);
    fs.writeFileSync(path, value, { mode: 0o600 });
    assert.deepEqual(host.protect('Unprotect', readCredential(path)), plain);
    const invalid = Buffer.from(value);
    invalid[invalid.length - 1] ^= 1;
    assert.throws(() => host.protect('Unprotect', invalid));
    fs.chmodSync(path, 0o644);
    assert.throws(() => readCredential(path));
    fs.chmodSync(path, 0o600);
    fs.linkSync(path, join(state, 'extra'));
    assert.throws(() => readCredential(path));
    fs.unlinkSync(path);
    fs.symlinkSync(key, path);
    assert.throws(() => readCredential(path));
    fs.unlinkSync(key);
    assert.throws(() => host.protect('Unprotect', value));
    assert(!fs.existsSync(key));
    host.protect('Protect', plain);
    assert.throws(() => host.protect('Unprotect', value));
    fs.chmodSync(key, 0o640);
    assert.throws(() => host.protect('Protect', plain));
  },
);
test(
  'never creates private files below redirected directories or repairs foreign permissions',
  linux,
  (t) => {
    const dir = home(t),
      open = join(dir, 'shared'),
      alias = join(dir, 'link');
    fs.mkdirSync(open);
    fs.chmodSync(open, 0o755);
    assert.throws(() => checkProfile(open, true));
    assert.equal(fs.statSync(open).mode & 0o777, 0o755);
    fs.symlinkSync(open, alias);
    assert.throws(() => checkProfile(join(alias, 'private'), true));
    assert.deepEqual(fs.readdirSync(open), []);
    assert.throws(() => ipcAddress('control', '../../foo'));
    assert.notEqual(
      ipcAddress('control', '12345678-1111-1111-1111-111111111111'),
      ipcAddress('dsh', '12345678-1111-1111-1111-111111111111'),
    );
  },
);
test(
  'systemd login survives spaces and percent, refuses edits and only removes its own entry',
  linux,
  async (t) => {
    const dir = home(t),
      id = randomUUID(),
      name = 'agent-chamber-' + id + '.service',
      exe = join(dir, 'dir with % and $ space', 'chamber-connector'),
      root = join(dir, 'units'),
      file = join(root, name),
      link = join(root, 'default.target.wants', name);
    fs.mkdirSync(join(dir, 'dir with % and $ space'));
    fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const linkOp = (action) => linuxStartup(action, exe, id, root);
    assert.equal(await linkOp('status'), 'absent');
    assert.equal(await linkOp('install'), 'enabled');
    assert.equal(await linkOp('install'), 'enabled');
    assert.equal(await linkOp('status'), 'enabled');
    const original = fs.readFileSync(file, 'utf8');
    assert(original.includes('ExecStart=:"' + exe.replace('%', '%%') + '" login ' + id));
    assert.equal(fs.readlinkSync(link), '../' + name);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    await assert.rejects(linuxStartup('install', exe + '\nmalformed', id, root));
    if (fs.existsSync('/usr/bin/systemd-analyze') && process.env.XDG_RUNTIME_DIR) {
      const verified = spawnSync('/usr/bin/systemd-analyze', ['--user', 'verify', file], {
        timeout: 4000,
        encoding: 'utf8',
      });
      assert.equal(verified.status, 0, verified.stderr);
    }
    fs.writeFileSync(file, 'edited');
    assert.equal(await linkOp('install'), 'conflict');
    assert.equal(await linkOp('uninstall'), 'conflict');
    assert.equal(fs.readFileSync(file, 'utf8'), 'edited');
    fs.writeFileSync(file, original);
    fs.unlinkSync(link);
    fs.symlinkSync('other', link);
    assert.equal(await linkOp('uninstall'), 'conflict');
    assert.equal(fs.readlinkSync(link), 'other');
    fs.unlinkSync(link);
    assert.equal(await linkOp('install'), 'enabled');
    assert.equal(await linkOp('uninstall'), 'absent');
    assert(!fs.existsSync(file));
    assert(!fs.lstatSync(link, { throwIfNoEntry: false }));
  },
);
test(
  'Unix discovery ignores a project PATH stub and rejects foreign or reused inboxes',
  linux,
  (t) => {
    const dir = home(t),
      user = join(dir, '.local/bin');
    fs.mkdirSync(user, { recursive: true, mode: 0o700 });
    fs.writeFileSync(join(dir, 'codex'), 'stub', { mode: 0o700 });
    process.env.PATH = dir;
    assert.notEqual(unixExecutable('codex'), join(dir, 'codex'));
    const cli = join(user, 'codex');
    fs.writeFileSync(cli, 'installed', { mode: 0o700 });
    assert.equal(discoverProxy(), cli);
    fs.chmodSync(cli, 0o722);
    assert.notEqual(unixExecutable('codex'), cli);
    const pid = process.pid,
      stat = fs.readFileSync('/proc/self/stat', 'utf8');
    const birth = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19];
    assert.equal(currentProcess(pid, birth), true);
    assert.equal(currentProcess(pid, 'stale'), false);
    process.env.XDG_RUNTIME_DIR = dir;
    const box = join(dir, 'cc-socks', pid + '.sock');
    assert(nativeInbox(box, pid));
    assert(!nativeInbox(box, pid + 1));
    assert(!nativeInbox(join(dir, pid + '.sock'), pid));
    fs.mkdirSync(join(dir, 'cc-socks'), { mode: 0o700 });
    fs.writeFileSync(box, 'regular', { mode: 0o600 });
    assert(!canWriteInbox(box));
    delete process.env.XDG_RUNTIME_DIR;
    process.env.TMPDIR = join(dir, 'other');
    assert(!nativeInbox(box, pid));
    process.env.TMPDIR = dir;
    assert(nativeInbox(box, pid));
    assert(!nativeInbox(box, 0));
    assert(!canWriteInbox(box)); // A regular file is never the native peer.
    process.env.TMPDIR = 'relative';
    assert(!nativeInbox('relative/cc-socks/' + pid + '.sock', pid));
  },
);

test(
  'systemd preflight is read-only and checks both parents again after approval',
  linux,
  async (t) => {
    const dir = home(t),
      root = join(dir, 'units'),
      wants = join(root, 'default.target.wants');
    checkLinuxStartup(root);
    assert.equal(fs.existsSync(root), false);
    fs.mkdirSync(wants, { recursive: true });
    const exe = join(dir, 'program'),
      id = randomUUID();
    for (const [path, issue] of [
      [root, 'unsafe_unit_dir'],
      [wants, 'unsafe_wants_dir'],
    ]) {
      fs.chmodSync(path, 0o775);
      assert.throws(() => checkLinuxStartup(root), { issue });
      for (const action of ['install', 'status', 'uninstall']) {
        await assert.rejects(linuxStartup(action, exe, id, root), { issue });
      }
      assert.equal(fs.statSync(path).mode & 0o777, 0o775);
      assert.deepEqual(fs.readdirSync(wants), []);
      fs.chmodSync(path, 0o755);
    }
    checkLinuxStartup(root);
    fs.renameSync(wants, join(dir, 'other'));
    fs.symlinkSync(join(dir, 'other'), wants);
    await assert.rejects(linuxStartup('install', exe, id, root), { issue: 'unsafe_wants_dir' });
    assert.deepEqual(fs.readdirSync(join(dir, 'other')), []);
    fs.symlinkSync(root, join(dir, 'alias'));
    assert.throws(() => checkLinuxStartup(join(dir, 'alias', 'missing')), {
      issue: 'unsafe_unit_dir',
    });
  },
);
