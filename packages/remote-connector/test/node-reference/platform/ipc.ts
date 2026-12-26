/** AGENT-CODE-HOOK | Remote Harness §12.26
 * The Connector owns these local IPC addresses. No remote field can supply
 * an arbitrary filesystem path. The DSH plugin mirrors the dsh branch. */
import { darwinProcess, darwinInbox, darwinOwnedInbox } from './darwin-process';
import { socketPath } from './unix';
import { liveProcess, inboxPath, ownedInbox } from './linux-process';

const pipes = {
  control: '\\\\.\\pipe\\chamber-connector-',
  claude: '\\\\.\\pipe\\LOCAL\\chamber-claude-',
  dsh: '\\\\.\\pipe\\chamber-dsh-',
};

export function ipcAddress(kind: keyof typeof pipes, id: string) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id))
    throw Error('Invalid socket instance');
  return process.platform === 'win32' ? pipes[kind] + id : socketPath(kind, id);
}

/** Claude publishes its own socket. Check the PID incarnation while reading
 * the catalog, then verify the actual inbox again before writing. No Unix
 * write access until that host implements both checks. */
export function nativeInbox(address: unknown, pid?: number): address is string {
  if (typeof address !== 'string') return false;
  if (process.platform === 'win32')
    return /^\\\\\.\\pipe\\LOCAL\\cc-msg-[a-z0-9-]{8,100}$/i.test(address);
  if (process.platform === 'darwin') return darwinInbox(address, pid);
  return process.platform === 'linux' && inboxPath(address, pid);
}
export function currentProcess(pid: number, start: unknown, startedAt?: unknown, domain?: unknown) {
  if (process.platform === 'darwin') return darwinProcess(pid, startedAt, domain);
  if (process.platform === 'linux') return liveProcess(pid, start);
  if (process.platform !== 'win32') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
export function canWriteInbox(address: string) {
  if (process.platform === 'darwin') return darwinOwnedInbox(address);
  return nativeInbox(address) && (process.platform === 'win32' || ownedInbox(address));
}
