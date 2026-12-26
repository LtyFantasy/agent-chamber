/**
 * AGENT-CODE-HOOK | Remote Harness §12.5
 * One verifier per desktop bridge. Each decision requires its own native query.
 * A failed worker denies every pending request and never answers for a replacement.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { peerScript } from './peer-native';
import type { DesktopInstall } from './windows';

type Role = 'desktop' | 'server';
const isPort = (port: number) => Number.isInteger(port) && port > 0 && port <= 65535;

function startWorker(install: DesktopInstall, serverPid: number) {
  const shell = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  // Do not pass the desktop WebSocket secret or connector credentials to the verifier.
  const {
    SystemRoot,
    windir,
    TEMP,
    TMP,
    USERPROFILE,
    LOCALAPPDATA,
    APPDATA,
    ProgramData,
    ProgramFiles,
  } = process.env;
  const child = spawn(
    shell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(peerScript, 'utf16le').toString('base64'),
    ],
    {
      windowsHide: true,
      env: {
        SystemRoot,
        windir,
        TEMP,
        TMP,
        USERPROFILE,
        LOCALAPPDATA,
        APPDATA,
        ProgramData,
        ProgramFiles,
        RH_SERVER_IMAGE: install.codex,
        RH_SERVER_PID: String(serverPid),
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  const lines = createInterface({ input: child.stdout });
  const requests = new Map<string, (match: boolean) => void>();
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let sequence = 0;
  let stopped = false;

  function stop() {
    if (stopped) return;
    stopped = true;
    for (const finish of requests.values()) finish(false);
    requests.clear();
    lines.close();
    child.stdin.destroy();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
  }
  child.on('error', stop);
  child.once('exit', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  // readline forwards input errors to the interface before the stream's own listener runs.
  lines.on('error', stop);
  lines.once('close', stop);
  lines.on('line', (line) => {
    const match = /^([1-9][0-9]*) ([01])$/.exec(line);
    const finish = match && requests.get(match[1]);
    if (!match || !finish) return stop();
    requests.delete(match[1]);
    finish(match[2] === '1');
  });
  return {
    get stopped() {
      return stopped;
    },
    stop,
    exited,
    verify(role: Role, local: number, remote: number): Promise<boolean> {
      if (stopped || requests.size >= 12) return Promise.resolve(false);
      const id = String(++sequence);
      return new Promise<boolean>((resolve) => {
        // A hung helper must not hold a connection past the original deadline.
        const timer = setTimeout(stop, 12000);
        requests.set(id, (ok) => {
          clearTimeout(timer);
          resolve(ok);
        });
        child.stdin.write(id + ' ' + role + ' ' + local + ' ' + remote + '\n');
      });
    },
  };
}

export class DesktopPeerVerifier {
  private worker?: ReturnType<typeof startWorker>;
  private closed = false;
  constructor(
    private readonly install: DesktopInstall,
    private readonly serverPid: number,
  ) {}
  async verify(role: Role, local: number, remote: number): Promise<boolean> {
    if (
      this.closed ||
      process.platform !== 'win32' ||
      !isPort(local) ||
      !isPort(remote) ||
      !Number.isSafeInteger(this.serverPid) ||
      this.serverPid <= 0 ||
      this.serverPid > 0xffffffff ||
      (role !== 'server' && role !== 'desktop')
    )
      return false;
    try {
      // Never replay an in-flight decision. Only a new connection may restart the worker.
      if (!this.worker || this.worker.stopped)
        this.worker = startWorker(this.install, this.serverPid);
      return await this.worker.verify(role, local, remote);
    } catch {
      return false;
    }
  }
  async close() {
    this.closed = true;
    this.worker?.stop();
    await this.worker?.exited;
  }
}
