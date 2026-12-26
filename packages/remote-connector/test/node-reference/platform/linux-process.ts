/** AGENT-CODE-HOOK | Remote Harness §12.26, §12.29 · PID reuse and Unix inbox ownership.
 * Keep /proc out of the shared Unix transport. Darwin checks its own PID domain.
 */
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { privateDirectory } from './unix';

export function liveProcess(pid: number, start: unknown) {
  try {
    if (!Number.isSafeInteger(pid) || pid <= 0 || typeof start !== 'string') return false;
    const dir = '/proc/' + pid;
    if (lstatSync(dir).uid !== process.getuid!()) return false;
    const snapshot = readFileSync(join(dir, 'stat'), 'utf8');
    // comm is parenthesized and may itself contain spaces and parentheses.
    const fields = snapshot.slice(snapshot.lastIndexOf(') ') + 2).split(' ');
    return fields[0] !== 'Z' && fields[19] === start;
  } catch {
    return false;
  }
}

export function inboxPath(value: string, pid?: number) {
  const uid = process.getuid!();
  const roots = ['/run/user/' + uid, '/tmp'];
  // Native background sessions inherit TMPDIR. Only trust local launch configuration,
  // never a path derived from the session registry. ownedInbox still verifies the socket.
  for (const root of [process.env.XDG_RUNTIME_DIR, process.env.TMPDIR]) {
    if (root?.startsWith('/') && !/[\x00-\x1f\x7f]/.test(root)) roots.push(root);
  }
  const match = /\/cc-socks\/([1-9]\d{0,9})\.sock$/.exec(value);
  return (
    !!match &&
    (pid === undefined || String(pid) === match[1]) &&
    roots.some((root) => join(root, 'cc-socks', match[1] + '.sock') === value)
  );
}

export function ownedInbox(address: string) {
  try {
    if (!inboxPath(address)) return false;
    privateDirectory(dirname(address));
    const st = lstatSync(address);
    return st.isSocket() && st.uid === process.getuid!() && !(st.mode & 0o077);
  } catch {
    return false;
  }
}
