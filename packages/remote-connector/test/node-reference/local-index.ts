/**
 * AGENT-CODE-HOOK | Remote Harness §12.29
 * Shared native SQLite metadata guard. Callers verify the canonical parent
 * first and recheck the version after reading. Never open a write connection.
 */
import { lstatSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function file(path: string) {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!st) return;
  if (
    !st.isFile() ||
    !st.ino ||
    st.nlink !== 1n ||
    (process.getuid && st.uid !== BigInt(process.getuid()))
  ) {
    throw Error('Invalid native index file');
  }
  return {
    size: st.size,
    stamp: [st.dev, st.ino, st.birthtimeNs, st.ctimeNs, st.mtimeNs, st.size].join(':'),
  };
}

export function readOnlyIndex(path: string) {
  const main = file(path);
  const wal = file(path + '-wal');
  const shm = file(path + '-shm');
  // Even readOnly opens can create -shm and -wal after a clean shutdown.
  // Never ignore a live WAL: it may contain an archive or a permission change.
  if (!main?.size || (wal?.size && !shm?.size) || file(path + '-journal')?.size)
    throw Error('Unsettled native index');
  return {
    url: pathToFileURL(path).href + (wal?.size ? '?mode=ro' : '?mode=ro&immutable=1'),
    stamp: [main.stamp, wal?.stamp].join('/'),
  };
}
