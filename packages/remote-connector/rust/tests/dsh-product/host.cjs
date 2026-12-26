'use strict';
// Disposable Windows DSH Host. The test wrapper owns its sole child and
// passes the random desktop IPC challenge in memory. No shell, GUI or login.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');

assert.equal(process.platform, 'win32');
const [exe, root] = process.argv.slice(2);
const home = path.join(root, 'home');
const dsh = path.join(home, '.dsh');
const profile = path.join(dsh, 'profiles', 'desktop');
const resources = path.join(path.dirname(exe), 'resources');
const dir = path.join(resources, 'app.asar', 'dsh');
assert(path.isAbsolute(exe) && path.basename(exe) === 'DeepSeek Harness.exe');
assert(fs.statSync(path.join(resources, 'app.asar')).isFile());
assert(path.isAbsolute(root) && path.basename(root).startsWith('rh24-life-'));
assert(fs.lstatSync(path.join(root, '.fixture')).isFile());
assert.equal(fs.realpathSync.native(profile), profile);
assert.equal(process.cwd(), profile);
assert.equal(process.env.HOME, home);
assert.equal(process.env.USERPROFILE, home);
assert.equal(process.env.DSH_HOME, dsh);
assert.equal(process.env.RH24_QA_MODEL, 'loopback');
assert(fs.lstatSync(path.join(profile, 'chamber-remote', 'host.cjs')).isFile());
const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: '1',
  DSH_PRIMARY_RUNTIME: path.join(resources, 'runtime', 'primary-runtime'),
};
const child = spawn(
  exe,
  [
    '--expose-internals',
    path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js'),
    dir,
    profile,
    env.DSH_PRIMARY_RUNTIME,
  ],
  { env, cwd: profile, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
);
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  if (child.connected) child.send({ type: 'shutdown' });
  setTimeout(() => child.kill(), 9000).unref();
}
child.on('message', ({ type }) => {
  if (type === 'starting')
    child.send({ type: 'desktop-auth', secret: randomBytes(32).toString('base64url') });
  if (type === 'fatal') stop();
});
child.on('exit', (code) => {
  process.exit(stopping && code === 0 ? 0 : 1);
});
process.on('SIGTERM', stop);
process.stdin.on('end', stop);
process.stdin.resume();
