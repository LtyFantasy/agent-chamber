/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Remote Harness · Windows 原生桌面接入
 * [代码职责]
 *   - 启动受保护的本机 App Server。独立验证桌面与本机 worker。保持地址稳定，配套引擎在空闲时换代。
 * [权威文档]
 *   - Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §4、§10.3.3、§12.4、§12.5、§12.21、§12.27、§12.29
 * [关键不变量]
 *   - 只监听回环。不可把无凭据的桌面入口开放给任意进程，不写聊天内容、地址或密钥日志。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer as httpServer } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { bind, launchEngine, loopback, type VerifyFactory } from './engine';
import { DesktopPeerVerifier } from './peer';
import { Rollover, type StoreChecks } from './rollover';
import { Relay } from './relay';
import type { DesktopInstall } from './windows';
export { serverEnvironment } from '../platform/environment';

export interface DesktopBridge {
  readonly address: string;
  readonly codex: { url: string; token: string; managed: true };
  /** 独立宿主验证工作进程后，只在该管道存续期内授予显式接续入口。 */
  remoteWorker?(signal: AbortSignal): DesktopBridge['codex'];
  readonly workerAttached?: boolean;
  readonly clients: number;
  /** 首次桌面接入前，已有服务晚启动时仅允许撤回完全空闲的入口。 */
  retireIfIdle(): boolean;
  /** 停用或撤权先停止换代，保留在用桌面连接自然排空。 */
  drain(): void;
  readonly exited: Promise<void>;
  close(): Promise<void>;
}

export async function startBridge(
  install: DesktopInstall,
  cwd: string,
  env: NodeJS.ProcessEnv,
  report?: (event: string) => void,
  createVerifier: VerifyFactory = (image, pid) => new DesktopPeerVerifier(image, pid),
  checks?: StoreChecks,
): Promise<DesktopBridge> {
  const launch = (image: DesktopInstall) => launchEngine(image, cwd, env, createVerifier);
  const first = await launch(install);
  const token = randomBytes(32).toString('base64url');
  const auth = Buffer.from('Bearer ' + token);
  const route = '/desktop/' + randomBytes(24).toString('base64url');
  const sessions = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    clientTracking: false,
  });
  let retiring = false;
  let accepted = false;
  let workerAttached = false;
  const workers = new Map<string, AbortSignal>();
  let disposed = false;
  let resolve!: () => void;
  const exited = new Promise<void>((done) => {
    resolve = done;
  });
  const rotation = new Rollover(first, launch, (event) => report?.(event), dispose, checks);
  const peers = new Set<Socket>();
  const active = new Set<Socket>();
  const front = httpServer({ maxHeaderSize: 8192, headersTimeout: 5000 }, (_req, res) => {
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });
  front.maxConnections = 12;
  front.on('connection', (s) => {
    peers.add(s);
    s.once('close', () => peers.delete(s));
    s.on('error', () => s.destroy());
    s.setTimeout(12000, () => s.destroy());
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    rotation.stop();
    for (const socket of peers) socket.destroy();
    if (front.listening) front.close();
    sessions.close();
    resolve();
  }
  async function close() {
    dispose();
    await rotation.close();
  }

  try {
    const frontPort = await bind(front);
    if (disposed) throw new Error('The bundled Codex process exited.');
    const host = loopback + ':' + frontPort;
    front.on('upgrade', (req, stream, head) => {
      const socket = stream as Socket;
      const nonce = req.headers['sec-websocket-key'];
      const desktop = req.url === route;
      const supplied = Buffer.from(req.headers.authorization ?? '');
      // 原 /worker 仍须经过桌面握手。接续入口另有随机路径，也须通过原票据鉴权。
      const remote = workers.get(req.url ?? '');
      const worker =
        ((req.url === '/worker' && accepted) || remote) &&
        supplied.length === auth.length &&
        timingSafeEqual(auth, supplied);
      const reject = () =>
        socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      if (
        disposed ||
        retiring ||
        req.method !== 'GET' ||
        (!desktop && !worker) ||
        req.headers.host !== host ||
        req.headers.upgrade?.toLowerCase() !== 'websocket' ||
        req.headers['sec-websocket-version'] !== '13' ||
        !nonce ||
        !/^[A-Za-z0-9+/]{22}==$/.test(nonce) ||
        socket.remoteAddress !== loopback ||
        !socket.remotePort
      ) {
        reject();
        return;
      }
      const source = socket.remotePort;
      if (remote) {
        const revoke = () => socket.destroy();
        remote.addEventListener('abort', revoke, { once: true });
        socket.once('close', () => remote.removeEventListener('abort', revoke));
      }
      socket.pause();
      const verify = async () => {
        const engine = rotation.current;
        const release = rotation.claim();
        try {
          if (!(await engine.check.verify('desktop', source, frontPort)) || !engine.live()) {
            if (!disposed && !active.size && !socket.destroyed) report?.('desktopIdentityRejected');
            reject();
            return;
          }
          return engine;
        } finally {
          release();
        }
      };
      const relay = async () => {
        const initial = desktop ? await verify() : undefined;
        if (desktop) {
          if (!initial || socket.destroyed) return;
          // Windows 正在注册或引擎自检缓慢时，不耗尽原生客户端的握手窗口。
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            rotation.refresh(true),
            new Promise<void>((done) => {
              timer = setTimeout(done, 5500);
            }),
          ]);
          clearTimeout(timer);
        }
        while (rotation.switching) await rotation.switching;
        const release = rotation.claim();
        let upstream: WebSocket | undefined;
        try {
          if (disposed || retiring || socket.destroyed) return socket.destroy();
          if (desktop && initial !== rotation.current && !(await verify())) return;
          upstream = await rotation.current.connection();
          if (
            disposed ||
            retiring ||
            remote?.aborted ||
            socket.destroyed ||
            !rotation.current.live() ||
            upstream.readyState !== WebSocket.OPEN
          )
            return socket.destroy();
          // 只在受管端已通过真实 101 握手后升级前端。客户端的地址、头和 token 不向上游转发。
          sessions.handleUpgrade(req, socket, head, (client) => {
            const link = new Relay(client, upstream!, desktop, rotation.changed);
            rotation.links.add(link);
            upstream = undefined;
            client.once('close', () => {
              rotation.links.delete(link);
              rotation.changed();
              active.delete(socket);
            });
            socket.setTimeout(0);
            if (desktop) {
              accepted = true;
              active.add(socket);
              report?.('desktopConnected');
            } else if (remote) workerAttached = true;
            socket.resume();
          });
        } finally {
          upstream?.terminate();
          release();
        }
      };
      void relay().catch(() => {
        if (!disposed && !active.size && desktop) report?.('desktopServerUnavailable');
        socket.destroy();
      });
    });
    return {
      address: 'ws://' + host + route,
      codex: { url: 'ws://' + host + '/worker', token, managed: true },
      get workerAttached() {
        return workerAttached;
      },
      remoteWorker(signal) {
        if (disposed || retiring || signal.aborted) throw new Error('Desktop unavailable');
        const path = '/resume/' + randomBytes(24).toString('base64url');
        workers.set(path, signal);
        signal.addEventListener('abort', () => workers.delete(path), { once: true });
        return { url: 'ws://' + host + path, token, managed: true };
      },
      get clients() {
        return active.size;
      },
      retireIfIdle() {
        if (disposed || retiring || accepted || peers.size || workers.size) return false;
        retiring = true;
        rotation.stop();
        front.close();
        return true;
      },
      drain() {
        retiring = true;
        rotation.stop();
      },
      close,
      exited,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
