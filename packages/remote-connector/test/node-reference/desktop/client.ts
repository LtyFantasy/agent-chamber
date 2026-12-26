/**
 * AGENT-CODE-HOOK | Remote Harness §12.24、§12.29 · 工作进程的桌面订阅
 * 交接只释放当前管道及 RPC。桌面接入仍以前端完成受验证的 101 握手为准。
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { localServer } from '../codex-rpc';
import type { DatabaseSync } from '../journal';
import { dpapi } from '../pairing';
import { digest, type Channel } from '../releases';
import { removeImage } from '../upgrade';
import { serverEnvironment } from './bridge';
import { activeHost, hostRunning, pipeName, type DesktopIdentity } from './host';
import type { runDesktop } from './index';

type Db = InstanceType<typeof DatabaseSync>;
const unavailable = () => new Error('Desktop unavailable');

/** 安装和设备身份来自本代已经解封的安装，子进程不接收云端凭据、命令或日志。 */
async function launchHost(launch: string, hash: string, signal: AbortSignal) {
  if ((await digest(process.execPath)) !== hash) throw unavailable();
  signal.throwIfAborted();
  const child = spawn(process.execPath, ['desktop-host', launch], {
    cwd: dirname(process.execPath),
    detached: true,
    windowsHide: true,
    env: serverEnvironment(process.env),
    stdio: 'ignore',
  });
  await once(child, 'spawn');
  child.unref();
  return child;
}

export function prepareDesktopHost(db: Db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS desktop_host (slot INTEGER PRIMARY KEY CHECK(slot=1), instance TEXT NOT NULL, joined INTEGER NOT NULL)',
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS desktop_images (hash TEXT PRIMARY KEY, version TEXT NOT NULL)',
  );
}

/** 跨多次更新时旧管理器可能删不掉宿主仍映射的 worker。只按已验证的镜像摘要重试。 */
export async function releaseDesktopImages(db: Db, dir: string, channel?: Channel) {
  if (!channel || hostRunning(join(dir, 'background'))) return;
  for (const { hash, version } of db.prepare('SELECT hash,version FROM desktop_images').all()) {
    if (typeof hash !== 'string' || typeof version !== 'string') continue;
    try {
      await removeImage(dir, channel, { sha256: hash, version });
      db.prepare('DELETE FROM desktop_images WHERE hash=?').run(hash);
    } catch {
      // Windows 尚未解除映射。下次冷启动前复核，不覆盖或强删文件。
    }
  }
}

/** 只在选定受管桌面后启动，既有 CLI、显式 WS、仅 Kimi/DSH 的设备不产生宿主。 */
export function desktopClient(
  db: Db,
  dir: string,
  launch: string,
  identity: DesktopIdentity,
  hash: string,
  start = launchHost,
): typeof runDesktop {
  const root = join(dir, 'background');
  return async (options, run) => {
    const { signal } = options;
    signal.throwIfAborted();
    const previous = hostRunning(root);
    if (!previous) db.exec('DELETE FROM desktop_host');
    const child = previous ? undefined : await start(launch, hash, signal);
    // 仅冷启动等待独立进程完成校验与租约准备。常态依靠管道事件，不轮询桌面。
    let row = activeHost(root, db);
    for (let i = 0; !row && i < 240 && !signal.aborted; i++) {
      if (child && (child.exitCode !== null || child.signalCode !== null)) break;
      await delay(125, undefined, { signal });
      row = activeHost(root, db);
    }
    if (!row || signal.aborted || typeof row.instance !== 'string') throw unavailable();
    const instance = row.instance;
    const socket = connect(pipeName(instance));
    const lost = new AbortController();
    const lifetime = AbortSignal.any([signal, lost.signal]);
    const close = () => socket.destroy();
    signal.addEventListener('abort', close, { once: true });
    socket.on('error', close).once('close', () => lost.abort());
    let running: Promise<void> | undefined;
    let claim: ((accepted: boolean) => void) | undefined;
    let waking = false;
    try {
      await once(socket, 'connect', { signal: lifetime });
      socket.setTimeout(10000, close);
      let buffer = '';
      let ticket:
        | {
            proof: string;
            wake?: boolean;
            continuing?: boolean;
            codex: { url: string; token: string; managed: true };
          }
        | undefined;
      const request = (wake: boolean) => {
        if (!ticket || running || lifetime.aborted || claim) return Promise.resolve(false);
        waking = wake;
        return new Promise<boolean>((resolve) => {
          const deadline = setTimeout(close, 5000);
          claim = (ok) => {
            clearTimeout(deadline);
            resolve(ok);
          };
          socket.write((wake ? '+' : '') + ticket!.proof + ' ' + launch + '\n');
        });
      };
      const join = (codex: NonNullable<typeof ticket>['codex']) => {
        running = run({ ...options, signal: lifetime, codex });
        void running.then(close, close);
      };
      for await (const chunk of socket) {
        buffer += chunk.toString('ascii');
        if (buffer.length > 131072) throw unavailable();
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          if (signal.aborted) return;
          if (!ticket || line.startsWith('worker ')) {
            if (ticket && (!waking || !claim)) throw unavailable();
            const sealed = dpapi('Unprotect', Buffer.from(ticket ? line.slice(7) : line, 'base64'));
            const value = JSON.parse(sealed.toString());
            if (
              value.instance !== instance ||
              value.id !== identity.id ||
              value.endpointId !== identity.endpointId ||
              value.home !== identity.home ||
              value.codex?.managed !== true ||
              typeof value.proof !== 'string' ||
              (ticket && value.proof !== ticket.proof) ||
              activeHost(root, db)?.instance !== instance
            )
              throw unavailable();
            localServer(value.codex.url, value.codex.token);
            if (ticket) {
              if (!running) join(value.codex);
              claim?.(true);
              claim = undefined;
              continue;
            }
            ticket = value;
            socket.setTimeout(0);
            continue;
          }
          if (line === 'busy' || line === 'retired') {
            claim?.(line === 'retired');
            claim = undefined;
            continue;
          }
          if (line === 'draining') return;
          if (
            ![
              'waitingForDesktop',
              'desktopConnected',
              'desktopIdentityRejected',
              'desktopServerUnavailable',
            ].includes(line)
          )
            throw unavailable();
          options.log?.({ event: line, endpointId: '' });
          if (!running && line === 'waitingForDesktop') {
            // 只重连本宿主已验证过的 worker。没有能力标记的旧宿主仍等本地桌面。
            if (ticket.continuing && ticket.wake) void request(true);
            else
              options.onWaiting?.(
                () => request(false),
                ticket.wake ? () => request(true) : undefined,
              );
          }
          if (!running && line === 'desktopConnected') join(ticket.codex);
        }
      }
    } catch (error) {
      // 销毁本代管道会让 Node 的异步迭代器报告提前关闭。真实的宿主断开仍交给监督器。
      if (!signal.aborted) throw error;
    } finally {
      lost.abort();
      signal.removeEventListener('abort', close);
      socket.destroy();
      claim?.(false);
      await running;
    }
  };
}
