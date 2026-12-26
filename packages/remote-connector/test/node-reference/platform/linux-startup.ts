/** AGENT-CODE-HOOK | Remote Harness §12.26
 * One systemd --user login trigger per installation. No token or shell in the
 * unit. Never let uninstall disable or replace another application's entry.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createPrivate, privateFile } from './unix';
import { checkStartupDirectory } from './unix-startup';
import { StartupError } from './startup';

function unit(exe: string, id: string) {
  if (
    !isAbsolute(exe) ||
    /[\x00-\x1f\x7f]/.test(exe) ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
  )
    throw Error('Invalid login target');
  // systemd parses ExecStart itself. Quote the executable and escape specifiers.
  const arg = JSON.stringify(exe.replaceAll('%', '%%'));
  return [
    '[Unit]',
    'Description=Agent Chamber Remote Connector',
    '',
    '[Service]',
    'Type=oneshot',
    'RemainAfterExit=yes',
    'UMask=0077',
    'ExecStart=:' + arg + ' login ' + id,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function unitRoot() {
  const config = process.env.XDG_CONFIG_HOME;
  return join(
    config && isAbsolute(config) ? config : join(homedir(), '.config'),
    'systemd',
    'user',
  );
}

/** Before contacting Chamber. Installation repeats both checks after authorization. */
export function checkLinuxStartup(root = unitRoot()) {
  if (checkStartupDirectory(root, 'preflight', 'unsafe_unit_dir'))
    checkStartupDirectory(join(root, 'default.target.wants'), 'preflight', 'unsafe_wants_dir');
}

export async function linuxStartup(
  operation: 'install' | 'status' | 'uninstall',
  exe: string,
  id: string,
  folder?: string,
  previous?: string,
): Promise<'enabled' | 'absent' | 'conflict'> {
  const root = folder ?? unitRoot();
  if (!isAbsolute(root)) throw Error('Invalid systemd config home');
  const data = unit(exe, id);
  const name = 'agent-chamber-' + id + '.service';
  const file = join(root, name),
    wants = join(root, 'default.target.wants'),
    link = join(wants, name);
  const adding = operation === 'install';
  const mode = adding ? 'create' : 'inspect';
  if (!checkStartupDirectory(root, mode, 'unsafe_unit_dir')) return 'absent';
  const haveWants = checkStartupDirectory(wants, mode, 'unsafe_wants_dir');
  let before: string | undefined;
  try {
    before = privateFile(file, 16384)?.toString();
  } catch {
    return 'conflict';
  }
  try {
    const entry = haveWants && lstatSync(link, { throwIfNoEntry: false });
    if (entry && (!entry.isSymbolicLink() || readlinkSync(link) !== '../' + name))
      return 'conflict';
    if (before === undefined && entry) return 'conflict';
    if (
      before !== undefined &&
      before !== data &&
      !(adding && previous && before === unit(previous, id))
    )
      return 'conflict';
    if (operation === 'status') return before === data && entry ? 'enabled' : 'absent';
    if (adding) {
      if (before !== data) {
        if (before !== undefined) unlinkSync(file);
        createPrivate(file, data);
      }
      if (!entry) symlinkSync('../' + name, link);
    } else {
      if (entry) unlinkSync(link);
      if (before !== undefined) unlinkSync(file);
    }
  } catch {
    throw new StartupError('startup_unavailable');
  }
  // A WSL/headless login may not have a running user bus yet. The next user
  // manager reads default.target.wants directly. No sudo and no system unit.
  if (!folder && process.env.XDG_RUNTIME_DIR)
    spawnSync('/usr/bin/systemctl', ['--user', 'daemon-reload'], {
      timeout: 5000,
      stdio: 'ignore',
    });
  return adding ? 'enabled' : 'absent';
}
