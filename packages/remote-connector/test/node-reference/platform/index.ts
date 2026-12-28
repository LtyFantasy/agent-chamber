/** AGENT-CODE-HOOK | Remote Harness §12.26
 * Only this boundary selects user services and credential protection.
 * Unix IPC and executable discovery are shared. A new OS must provide a
 * complete account backend before requesting device authorization.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { windowsHost } from './windows';
import { unixProtect } from './unix-vault';
import { checkDarwinStartup, darwinStartup } from './darwin-startup';
import { checkLinuxStartup, linuxStartup } from './linux-startup';
import { privateDirectory, privateFile } from './unix';

export const isWindows = process.platform === 'win32';
/** User-level behavior required before a new platform can be enrolled. */
export interface AccountHost {
  state(): string;
  credential: string;
  protect(action: 'Protect' | 'Unprotect', input: Buffer): Buffer;
  /** Read-only check before consuming a device authorization. */
  checkStartup?(): void;
  link(
    operation: 'install' | 'status' | 'uninstall',
    exe: string,
    id: string,
    folder?: string,
    previous?: string,
  ): Promise<'enabled' | 'absent' | 'conflict'>;
  open(url: string): boolean;
}

const linuxHost: AccountHost = {
  state: () => {
    const state = process.env.XDG_STATE_HOME;
    return join(
      state && isAbsolute(state) ? state : join(homedir(), '.local', 'state'),
      'agent-chamber',
      'remote-connector',
    );
  },
  credential: 'device.sealed',
  protect: unixProtect,
  checkStartup: checkLinuxStartup,
  link: linuxStartup,
  open(url: string) {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
    return spawnSync('/usr/bin/xdg-open', [url], { timeout: 8000, stdio: 'ignore' }).status === 0;
  },
};

const darwinHost: AccountHost = {
  state: () =>
    join(homedir(), 'Library', 'Application Support', 'Agent Chamber', 'remote-connector'),
  credential: 'device.sealed',
  protect: unixProtect,
  checkStartup: checkDarwinStartup,
  link: darwinStartup,
  open(url: string) {
    // In an SSH installation leave browser handoff to the code/QR prompt.
    if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return false;
    return spawnSync('/usr/bin/open', [url], { timeout: 8000, stdio: 'ignore' }).status === 0;
  },
};

export function account(): AccountHost {
  if (isWindows) return windowsHost;
  if (process.platform === 'linux') return linuxHost;
  if (process.platform === 'darwin' && process.arch === 'arm64') return darwinHost;
  throw Error('Unsupported Connector account platform');
}

export function checkProfile(dir: string, create = false) {
  if (!isWindows) privateDirectory(dir, create);
  else if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Use the same protections for status, upgrade and interactive commands. */
export function readCredential(path: string) {
  if (isWindows) return readFileSync(path);
  privateDirectory(dirname(path));
  const data = privateFile(path, 4 * 1024 * 1024);
  if (!data) throw Error('Device not paired');
  return data;
}

/** Runtime identity is never selected by an untrusted remote manifest. */
export const target = isWindows
  ? { platform: 'win32-x64', channel: 'windows-x64', suffix: '.exe' }
  : process.platform === 'linux'
    ? { platform: 'linux-x64', channel: 'linux-x64', suffix: '' }
    : process.platform === 'darwin' && process.arch === 'arm64'
      ? { platform: 'darwin-arm64', channel: 'macos-arm64', suffix: '' }
      : { platform: 'unsupported', channel: 'unsupported', suffix: '' };
export function supportsPackage() {
  return process.platform === 'darwin'
    ? process.arch === 'arm64'
    : process.arch === 'x64' && (isWindows || process.platform === 'linux');
}
export const programName = 'chamber-connector' + target.suffix;
