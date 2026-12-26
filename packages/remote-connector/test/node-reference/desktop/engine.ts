/**
 * AGENT-CODE-HOOK | Remote Harness §12.5、§12.27
 * 一代受管引擎独占自己的进程、鉴权与核验器。任何时候都不能按名称关闭外部 Codex。
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer, type Server } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { serverEnvironment } from '../platform/environment';
import type { DesktopInstall } from './windows';
import type { DesktopPeerVerifier } from './peer';

export const loopback = '127.0.0.1';
export async function bind(server: Server): Promise<number> {
  server.listen(0, loopback);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Could not reserve a loopback port.');
  return address.port;
}

async function serverPort() {
  const reserved = createServer((socket) => socket.destroy());
  const port = await bind(reserved);
  await new Promise<void>((resolve) => reserved.close(() => resolve()));
  return port;
}

export type Verifier = Pick<DesktopPeerVerifier, 'verify' | 'close'>;
export type VerifyFactory = (install: DesktopInstall, pid: number) => Verifier;
export type Engine = Awaited<ReturnType<typeof launchEngine>>;

/** 即使端口在两次连接之间被占用，也不向未核实的监听者发送令牌。 */
async function verifiedConnection(
  port: number,
  verifier: Verifier,
  alive: () => boolean,
  starting: boolean,
) {
  for (let i = 0; i < (starting ? 100 : 1) && alive(); i++) {
    const socket = connect(port, loopback);
    socket.on('error', () => socket.destroy());
    try {
      await once(socket, 'connect');
    } catch {
      socket.destroy();
      if (starting) await delay(100);
      continue;
    }
    if (
      socket.localPort &&
      (await verifier.verify('server', port, socket.localPort)) &&
      !socket.destroyed &&
      alive()
    )
      return socket;
    socket.destroy();
    break;
  }
  throw new Error('Cannot confirm the identity of the shared Codex App Server.');
}

export async function launchEngine(
  install: DesktopInstall,
  cwd: string,
  env: NodeJS.ProcessEnv,
  createVerifier: VerifyFactory,
) {
  const token = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest('hex');
  const port = await serverPort();
  const url = 'ws://' + loopback + ':' + port;
  const child = spawn(
    install.codex,
    ['app-server', '--listen', url, '--ws-auth', 'capability-token', '--ws-token-sha256', digest],
    {
      env: serverEnvironment(env),
      cwd,
      windowsHide: true,
      stdio: 'ignore',
    },
  );
  let alive = true;
  let verifier: Verifier | undefined;
  const exited = new Promise<void>((resolve) => {
    const finish = () => {
      alive = false;
      void verifier?.close();
      resolve();
    };
    child.once('error', finish);
    child.once('exit', finish);
  });
  async function close() {
    if (alive && child.pid) child.kill();
    await exited;
    await verifier?.close();
  }
  try {
    const pid = child.pid;
    if (!pid) throw new Error('Unable to launch bundled Codex.');
    const check = createVerifier(install, pid);
    verifier = check;
    const live = () => alive && child.exitCode === null && child.signalCode === null;
    async function open(authenticated = true) {
      const socket = await verifiedConnection(port, check, live, !authenticated);
      const ws = new WebSocket(url, {
        createConnection: () => socket,
        headers: authenticated ? { Authorization: 'Bearer ' + token } : {},
        perMessageDeflate: false,
        handshakeTimeout: 5000,
      });
      ws.on('error', () => ws.terminate());
      return ws;
    }
    // 先证实服务拒绝匿名升级，再证实正确令牌可用。这两次握手必须分别核验 TCP 对端。
    const anonymous = await open(false);
    const denied = await new Promise<boolean>((resolve) => {
      anonymous.once('error', () => resolve(false));
      anonymous.once('open', () => resolve(false));
      anonymous.once('unexpected-response', (_, res) => {
        res.destroy();
        resolve([401, 403].includes(res.statusCode ?? 0));
      });
    });
    anonymous.terminate();
    if (!denied) throw new Error('Codex App Server authentication is unavailable.');
    async function connection() {
      const ws = await open();
      await once(ws, 'open');
      return ws;
    }
    (await connection()).terminate();
    if (!live()) throw new Error('The bundled Codex process exited.');
    return { install, pid, connection, check, live, exited, close };
  } catch (error) {
    await close();
    throw error;
  }
}
