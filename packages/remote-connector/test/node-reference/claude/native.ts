/**
 * AGENT-CODE-HOOK | Remote Harness §10.4、§12.25
 * Distinguish native interactive foreground, background and SDK processes by
 * entrypoint. Job IDs only address background jobs. Never probe with attach.
 */
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { currentProcess, nativeInbox, canWriteInbox } from '../platform/ipc';
import { unixExecutable } from '../platform/unix';
import { directory } from '../pairing';
import { smallFile } from './hooks';
import { uuid } from './wire';

const run = promisify(execFile);
export interface Instance {
  id: string;
  pid: number;
  start: number;
  identity: string;
  cwd: string;
  title?: string;
  status: string;
  address?: string;
  /** Includes unsupported clients in occupancy checks, never for control. */
  supported: boolean;
}

/** Resolve only native user or system installs. Never search the
 * workspace or execute a shim, a .cmd file or the current directory's PATH. */
export function cliPath() {
  if (process.platform !== 'win32') return unixExecutable('claude');
  const bin = join(homedir(), '.local', 'bin', 'claude.exe');
  if (!existsSync(bin) || !lstatSync(bin).isFile()) return;
  directory(dirname(bin));
  return bin;
}

export const isPipe = nativeInbox;

export function sameDirectory(a: string, b: string) {
  return process.platform === 'win32'
    ? a.replaceAll('/', '\\').toLowerCase() === b.replaceAll('/', '\\').toLowerCase()
    : a === b;
}

export function instance(row: Record<string, unknown>, pid: number): Instance | undefined {
  const {
    sessionId: id,
    startedAt: start,
    cwd,
    version,
    kind,
    status,
    messagingSocketPath: address,
  } = row;
  if (
    row.pid !== pid ||
    typeof id !== 'string' ||
    !uuid.test(id) ||
    typeof cwd !== 'string' ||
    typeof start !== 'number' ||
    !Number.isSafeInteger(start) ||
    start < 1 ||
    start > Date.now() + 60000
  )
    return;
  const build = typeof version === 'string' ? /^2\.1\.(\d+)$/.exec(version) : null;
  return {
    id,
    pid,
    cwd,
    start,
    identity: [pid, start, row.procStart, id].join(':'),
    status: typeof status === 'string' ? status : 'unknown',
    title: typeof row.name === 'string' ? row.name : undefined,
    address: isPipe(address, pid) ? address : undefined,
    supported:
      !!build &&
      Number(build[1]) >= 355 &&
      row.peerProtocol === 1 &&
      row.entrypoint === 'cli' &&
      (kind === 'interactive' || kind === 'bg') &&
      isPipe(address, pid),
  };
}

export function runtime(home: string, pid: number) {
  const dir = join(home, 'sessions');
  try {
    if (!Number.isSafeInteger(pid) || pid < 1) return;
    directory(dir);
    const row = JSON.parse(smallFile(join(dir, pid + '.json'), 128 * 1024) ?? 'null');
    if (!row) return;
    if (!currentProcess(pid, row.procStart, row.startedAt, row.pidDomain)) return;
    return instance(row, pid);
  } catch {
    return;
  }
}

/** A second process with the same session ID is a conflict, not a new target. */
export function runtimes(home: string) {
  const out = new Map<string, Instance | null>();
  const dir = join(home, 'sessions');
  if (!existsSync(dir)) return out;
  directory(dir);
  for (const name of readdirSync(dir)) {
    if (!/^[1-9]\d*\.json$/.test(name)) continue;
    const active = runtime(home, Number(name.slice(0, -5)));
    if (active) out.set(active.id, out.has(active.id) ? null : active);
  }
  return out;
}

/** No shell or API overrides. The installed CLI owns authentication, workspace
 * trust, provider selection and its permission decisions. */
async function invoke(bin: string, cwd: string, args: string[]) {
  if (cliPath() !== bin) throw Error('Claude installation changed');
  const env = { ...process.env };
  for (const k of Object.keys(env))
    if (
      /^(CHAMBER_|CLAUDE_CODE_MESSAGING_|CLAUDE_CONFIG_DIR$|CLAUDECODE$|NODE_OPTIONS$|ELECTRON_RUN_AS_NODE$)/i.test(
        k,
      )
    )
      delete env[k];
  const task = run(bin, args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 12000,
    maxBuffer: 2 * 1024 * 1024,
  });
  task.child.stdin?.end();
  return (await task).stdout;
}

export async function agents(bin: string, cwd: string) {
  const value = JSON.parse(await invoke(bin, cwd, ['agents', '--json']));
  if (
    !Array.isArray(value) ||
    value.some((x) => !x || typeof x.sessionId !== 'string' || !uuid.test(x.sessionId))
  )
    throw Error('Claude catalog unavailable');
  return value as { sessionId: string; pid?: number; cwd: string; id?: string; kind?: string }[];
}

/** --bg assigns both identities. A resume is explicit and may never fork to
 * a new native ID. Unknown output means reconcile by discovery, never retry. */
export async function background(
  bin: string,
  cwd: string,
  options: { resume?: string; mode?: string },
) {
  const args = ['--bg'];
  if (options.resume) args.push('--resume', options.resume);
  if (options.mode && options.mode !== 'native') {
    if (!['manual', 'plan', 'acceptEdits'].includes(options.mode))
      throw Error('Invalid Claude mode');
    args.push('--permission-mode', options.mode);
  }
  try {
    const output = await invoke(bin, cwd, args);
    const match = /\bbackgrounded\s*·\s*([0-9a-f]{8})\b/i.exec(output);
    return match ? { job: match[1] } : {};
  } catch (error) {
    const diagnostic = (error as { stderr?: string }).stderr;
    if (typeof diagnostic === 'string' && diagnostic.includes('Workspace not trusted'))
      return { untrusted: true };
    return {};
  }
}

/** Posting to Claude's authenticated inbox provides no response. Only a
 * matching new queue record can confirm acceptance. Never send a control frame. */
export function post(address: string, token: string, text: string, valid: () => boolean) {
  if (!canWriteInbox(address)) return Promise.resolve('stale' as const);
  return new Promise<'stale' | 'sent' | 'unknown'>((resolve) => {
    let wrote = false;
    const socket = createConnection(address);
    socket.setTimeout(1600, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => resolve(wrote ? 'unknown' : 'stale'));
    socket.once('connect', () => {
      try {
        if (!valid()) {
          socket.destroy();
          return;
        }
        const auth = JSON.stringify({ type: 'auth', token });
        const input = JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
        wrote = true;
        socket.end(auth + '\n' + input + '\n', () => {
          resolve('sent');
          socket.destroy();
        });
      } catch {
        socket.destroy();
      }
    });
  });
}
