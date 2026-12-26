/** AGENT-CODE-HOOK | Remote Harness §12.28
 * macOS Claude publishes pidDomain and a millisecond registration timestamp,
 * not a Linux procStart. Keep interactive writes bound to a live local PID.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { privateDirectory } from './unix';

/** Never copy the user's environment or ask ps for command-line arguments. */
function inspect(tool: '/bin/ps' | '/usr/sbin/lsof', args: string[]) {
  const result = spawnSync(tool, args, {
    env: { LC_ALL: 'C', TZ: 'UTC', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    encoding: 'utf8',
    timeout: 1200,
    maxBuffer: 128 * 1024,
  });
  return result.status === 0 ? result.stdout : '';
}

export function darwinProcess(pid: number, startedAt: unknown, domain: unknown) {
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    domain !== 'darwin' ||
    typeof startedAt !== 'number' ||
    !Number.isSafeInteger(startedAt)
  )
    return false;
  try {
    // Reject stale registry files without spawning a process for each one.
    process.kill(pid, 0);
    const row = inspect('/bin/ps', ['-p', String(pid), '-o', 'uid=,stat=,lstart=']).trim();
    const fields = /^(\d+)\s+(\S+)\s+(.+)$/.exec(row);
    if (!fields || Number(fields[1]) !== process.getuid!() || fields[2].includes('Z')) return false;
    // ps reports whole seconds. Registration can legitimately lag process
    // launch by several seconds but cannot precede the current incarnation.
    const start = Date.parse(fields[3] + ' UTC');
    return start <= startedAt && startedAt <= Date.now() + 60000;
  } catch {
    return false;
  }
}

export function darwinInbox(address: string, pid?: number) {
  const match = /\/cc-socks\/([1-9]\d{0,9})\.sock$/.exec(address);
  if (!match || (pid !== undefined && String(pid) !== match[1])) return false;
  const custom = process.env.CLAUDE_CODE_TMPDIR;
  const roots = ['/tmp', '/private/tmp'];
  if (custom && isAbsolute(custom) && !/[\x00-\x1f\x7f]/.test(custom)) roots.push(custom);
  return roots.some((root) => join(root, 'cc-socks', match[1] + '.sock') === address);
}

export function darwinOwnedInbox(address: string) {
  try {
    if (!darwinInbox(address)) return false;
    // /tmp is Apple's symlink to /private/tmp. No other redirects are allowed.
    const canonical = address.replace(/^\/tmp\//, '/private/tmp/');
    privateDirectory(dirname(canonical));
    if (realpathSync.native(address) !== canonical) return false;
    const st = lstatSync(address);
    if (!st.isSocket() || st.uid !== process.getuid!() || st.mode & 0o077) return false;
    // Check the actual listening process immediately before connecting. Never
    // infer peer ownership solely from the socket name or the launch registry.
    const pid = address.slice(address.lastIndexOf('/') + 1, -5);
    const rows = inspect('/usr/sbin/lsof', ['-nP', '-a', '-p', pid, '-U', '-Fpn']).split('\n');
    return (
      rows.includes('p' + pid) && (rows.includes('n' + address) || rows.includes('n' + canonical))
    );
  } catch {
    return false;
  }
}
