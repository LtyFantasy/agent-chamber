/** AGENT-CODE-HOOK | Remote Harness §12.28
 * One login trigger per installation in the user's GUI domain. Install
 * starts the worker itself. Loading this RunAtLoad job while holding the
 * installation lock would race a second login against the same profile.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { StartupError } from './startup';
import { checkStartupDirectory } from './unix-startup';
import { createPrivate, privateFile } from './unix';

function agentRoot() {
  return join(homedir(), 'Library', 'LaunchAgents');
}

function xmlPath(value: string) {
  if (!isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw Error('Invalid login path');
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** No shell, terminal environment, service token or personal launch arguments. */
function plist(label: string, exe: string, id: string) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    '<key>Label</key><string>' + label + '</string>',
    '<key>ProgramArguments</key><array>',
    '<string>' + xmlPath(exe) + '</string><string>login</string><string>' + id + '</string>',
    '</array>',
    '<key>EnvironmentVariables</key><dict>',
    '<key>HOME</key><string>' + xmlPath(homedir()) + '</string>',
    '<key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>',
    '</dict>',
    '<key>Umask</key><integer>63</integer>',
    '<key>RunAtLoad</key><true/>',
    '<key>AbandonProcessGroup</key><true/>',
    '</dict></plist>',
    '',
  ].join('\n');
}

/** launchd caches jobs after their one-shot process exits. Only forget a
 * previously loaded job if it actually came from this installation's file. */
function unload(label: string, file: string) {
  const target = 'gui/' + process.getuid!() + '/' + label;
  const run = (operation: string) =>
    spawnSync('/bin/launchctl', [operation, target], { encoding: 'utf8', timeout: 5000 });
  const job = run('print');
  // No such service or no GUI domain (SSH without a logged-in desktop).
  if (job.status === 113 || job.status === 125) return true;
  if (job.status !== 0) throw new StartupError('startup_unavailable');
  if (!job.stdout.split('\n').some((line) => line.trimStart() === 'path = ' + file)) return false;
  const removed = run('bootout');
  if (removed.status !== 0 && removed.status !== 113 && removed.status !== 125)
    throw new StartupError('startup_unavailable');
  return true;
}

export function checkDarwinStartup() {
  checkStartupDirectory(agentRoot(), 'preflight', 'unsafe_launch_agents_dir');
}

export async function darwinStartup(
  operation: 'install' | 'status' | 'uninstall',
  exe: string,
  id: string,
  folder?: string,
  previous?: string,
): Promise<'enabled' | 'absent' | 'conflict'> {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))
    throw Error('Invalid login target');
  const root = folder ?? agentRoot();
  const label = 'pro.tianyu.chamber.connector.' + id;
  const file = join(root, label + '.plist');
  const data = plist(label, exe, id);
  const adding = operation === 'install';
  if (!checkStartupDirectory(root, adding ? 'create' : 'inspect', 'unsafe_launch_agents_dir'))
    return 'absent';
  let before: string | undefined;
  try {
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return 'conflict';
    before = privateFile(file, 16384)?.toString();
  } catch {
    return 'conflict';
  }
  if (
    before !== undefined &&
    before !== data &&
    !(adding && previous && before === plist(label, previous, id))
  )
    return 'conflict';
  if (operation === 'status' || (adding && before === data)) return before ? 'enabled' : 'absent';
  try {
    if (before !== undefined) {
      if (!folder && !unload(label, file)) return 'conflict';
      unlinkSync(file);
    }
    if (adding) createPrivate(file, data);
  } catch {
    throw new StartupError('startup_unavailable');
  }
  return adding ? 'enabled' : 'absent';
}
