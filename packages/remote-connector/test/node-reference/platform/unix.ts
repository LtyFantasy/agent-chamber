/** AGENT-CODE-HOOK | Remote Harness §12.26
 * Unix filesystem boundaries. Only private, user-owned directories may carry
 * control sockets or keys. Never chmod a pre-existing path to make it pass.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/** Reject redirects before creating any missing child, including key and
 * service directories whose parents do not exist on a fresh account. */
export function ensureDirectory(path: string) {
  if (!isAbsolute(path)) throw Error('Invalid absolute directory');
  path = resolve(path);
  const missing: string[] = [];
  let parent = path;
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    missing.push(parent);
    parent = dirname(parent);
  }
  if (realpathSync.native(parent) !== parent) throw Error('Expected canonical directory');
  for (const dir of missing.reverse()) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid!() || st.mode & 0o077)
      throw Error('Unsafe user directory');
  }
}

export function privateDirectory(path: string, create = false) {
  if (!isAbsolute(path) || !process.getuid) throw Error('Expected Unix user directory');
  if (create) ensureDirectory(path);
  const st = lstatSync(path);
  if (
    !st.isDirectory() ||
    st.uid !== process.getuid() ||
    (st.mode & 0o077) !== 0 ||
    realpathSync.native(path) !== resolve(path)
  )
    throw Error('Expected private directory owned by the current user');
  return path;
}

/** A fixed short parent avoids losing the UUID to sun_path truncation. Both
 * ends can be launched independently without inheriting the same environment. */
export function socketPath(kind: 'claude' | 'dsh' | 'control', id: string) {
  if (!process.getuid) throw Error('Invalid socket instance');
  const root = join(realpathSync.native('/tmp'), 'chamber-ipc-' + process.getuid());
  return join(privateDirectory(root, true), kind + '-' + id + '.sock');
}

/** Never search the workspace or execute a shim from an arbitrary inherited PATH.
 * npm installs use a symlink, so verify its canonical target before use. */
export function unixExecutable(name: 'codex' | 'claude') {
  const home = homedir();
  const dirs = [
    join(home, '.local/bin'),
    join(home, '.npm-global/bin'),
    join(home, 'bin'),
    join(home, '.local/share/pnpm'),
    '/usr/local/bin',
    '/usr/bin',
    '/opt/homebrew/bin',
  ];
  return dirs
    .map((dir) => join(dir, name))
    .find((file) => {
      try {
        const target = realpathSync.native(file);
        const st = lstatSync(target);
        return (
          st.isFile() &&
          !!(st.mode & 0o111) &&
          !(st.mode & 0o022) &&
          (st.uid === 0 || st.uid === process.getuid!()) &&
          [home, '/usr', '/opt'].some((root) => target.startsWith(root + '/'))
        );
      } catch {
        return false;
      }
    });
}

/** Private local files are also used for the login unit. No special files,
 * links or multiple names for secrets. Read and inspect the same descriptor. */
export function privateFile(file: string, limit: number) {
  if (!existsSync(file)) return;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (
      !st.isFile() ||
      st.uid !== process.getuid!() ||
      st.nlink !== 1 ||
      st.mode & 0o077 ||
      st.size > limit
    )
      throw Error('Invalid user file');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function createPrivate(file: string, bytes: Buffer | string) {
  writeFileSync(file, bytes, { mode: 0o600, flag: 'wx', flush: true });
}
