/**
 * AGENT-CODE-HOOK | Remote Harness §12.21、§12.24、§12.27、§12.29 · Windows 独立桌面宿主
 * 只持有桌面租约和本机 App Server。不会打开设备日志、连接 Chamber 或接收云端命令。
 * worker 消失、交接、回退都不释放入口。停止或撤权只恢复本实例的设置，等桌面自然排空。
 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from '../journal';
import { dpapi } from '../pairing';
import { executable, guardFile } from '../upgrade';
import type { Installation } from '../background';
import { digest } from '../releases';
import { guardControl, observeControl } from '../worker-control';
import { startBridge, type DesktopBridge } from './bridge';
import { acquireDesktopLease } from './lease';
import { discoverDesktop } from './windows';

type Db = InstanceType<typeof DatabaseSync>;
export interface DesktopIdentity {
  id: string;
  endpointId: string;
  home?: string;
}

export function pipeName(instance: string) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(instance))
    throw new Error('Invalid desktop instance');
  return '\\\\.\\pipe\\chamber-desktop-v1-' + instance;
}

/** 仅靠表中残留行不能证明宿主在线。锁覆盖启动和排空阶段。 */
export function hostRunning(root: string) {
  const free = guardFile(join(root, 'desktop.lock'));
  free?.close();
  return !free;
}

export function activeHost(root: string, db: Db) {
  if (!hostRunning(root)) return;
  return db.prepare('SELECT instance,joined FROM desktop_host WHERE slot=1').get();
}

function enabled(db: Db) {
  return db
    .prepare('SELECT requested FROM lifecycle WHERE slot=1 AND enabled=1 AND reason IS NULL')
    .get()?.requested;
}

const windows = {
  async start(report: (event: string) => void) {
    return startBridge(await discoverDesktop(), homedir(), process.env, report);
  },
  acquire: (address: string) => acquireDesktopLease(address, 'User'),
  protect: (data: Buffer) => dpapi('Protect', data),
};

/** 只有第一次启动依赖启动代，后续 worker 可在不触碰桌面租约的情况下交接。 */
export async function serveDesktop(
  root: string,
  launch: string,
  identity: DesktopIdentity,
  signal: AbortSignal,
  platform = windows,
) {
  const lock = guardFile(join(root, 'desktop.lock'));
  if (!lock) return;
  const db = new DatabaseSync(join(root, 'control.sqlite'));
  const shutdown = new AbortController();
  const lifetime = AbortSignal.any([signal, shutdown.signal]);
  const stop = () => shutdown.abort();
  const instance = randomUUID();
  const proof = randomUUID();
  const peers = new Set<Socket>();
  const server = createServer();
  let bridge: DesktopBridge | undefined;
  let lease: Awaited<ReturnType<typeof platform.acquire>> | undefined;
  let unsubscribe: (() => void) | undefined;
  let unguard: (() => void) | undefined;
  let joined = false;
  let status = 'waitingForDesktop';
  const report = (event: string) => {
    if (lifetime.aborted) return;
    if (!joined && event === 'desktopConnected') {
      joined = true;
      try {
        db.prepare('UPDATE desktop_host SET joined=1 WHERE instance=?').run(instance);
      } catch {
        // 已建立的本机流优先。新 worker 仍通过宿主核实连接。
      }
    }
    if (event === status) return;
    status = event;
    for (const peer of peers) if (!peer.write(status + '\n')) peer.destroy();
  };
  const check = () => {
    try {
      // 换代期间 requested 仍指向原代或下一代。只有明确停用、撤权、卸载才排空。
      if (!enabled(db)) stop();
    } catch {
      stop();
    }
  };
  try {
    db.exec('PRAGMA busy_timeout=3000');
    if (!launch || enabled(db) !== launch || lifetime.aborted) return;
    db.exec('DELETE FROM desktop_host');
    unsubscribe = observeControl(root, '', check);
    unguard = guardControl(db, check);
    check();
    if (lifetime.aborted) return;
    bridge = await platform.start(report);
    lifetime.addEventListener('abort', () => bridge?.drain?.(), { once: true });
    void bridge.exited.then(stop);
    if (lifetime.aborted) return;
    // 管道只传当前用户可解开的密文，令牌不进入 SQLite、环境或命令行。
    const ticket = (codex: DesktopBridge['codex']) =>
      platform
        .protect(
          Buffer.from(
            JSON.stringify({
              ...identity,
              instance,
              proof,
              codex,
              wake: !!bridge?.remoteWorker,
              continuing: !!bridge?.workerAttached,
            }),
          ),
        )
        .toString('base64');
    server.maxConnections = 8;
    server.on('connection', (peer) => {
      peers.add(peer);
      peer.once('close', () => peers.delete(peer));
      peer.on('error', () => peer.destroy());
      try {
        peer.write(ticket(bridge!.codex) + '\n' + (joined ? 'desktopConnected' : status) + '\n');
      } catch {
        return void peer.destroy();
      }
      // 让位保持旧协议。显式接续仅接受当前启动代，每条工作管道至多领一个入口。
      let issued = false;
      let request = '';
      peer.on('data', (bytes) => {
        request += bytes.toString('ascii');
        if (request.length > 75 || lifetime.aborted) return void peer.destroy();
        if (!request.endsWith('\n')) return;
        try {
          const current = enabled(db);
          if (!current) return void peer.destroy();
          const claim = proof + ' ' + current + '\n';
          if (request === '+' + claim && bridge?.remoteWorker && !issued) {
            request = '';
            issued = true;
            const access = new AbortController();
            peer.once('close', () => access.abort());
            const codex = bridge.remoteWorker(AbortSignal.any([access.signal, lifetime]));
            peer.write('worker ' + ticket(codex) + '\n');
            return;
          }
          if (request !== claim) return void peer.destroy();
          request = '';
          if (bridge?.retireIfIdle()) {
            peer.end('retired\n');
            stop();
          } else peer.write('busy\n');
        } catch {
          peer.destroy();
        }
      });
    });
    server.listen(pipeName(instance));
    await once(server, 'listening');
    server.on('error', stop);
    check();
    if (lifetime.aborted) return;
    lease = await platform.acquire(bridge.address);
    void lease.ended.then(stop);
    db.prepare('INSERT OR REPLACE INTO desktop_host(slot,instance,joined) VALUES(1,?,?)').run(
      instance,
      Number(joined),
    );
    if (!lifetime.aborted) await once(lifetime, 'abort');
  } finally {
    stop();
    unsubscribe?.();
    unguard?.();
    if (server.listening) server.close();
    for (const peer of peers) if (!peer.writableEnded) peer.end('draining\n');
    try {
      await lease?.release();
    } finally {
      try {
        while (bridge && bridge.clients > 0) await delay(500);
        await bridge?.close();
        db.prepare('DELETE FROM desktop_host WHERE instance=?').run(instance);
      } finally {
        for (const peer of peers) peer.destroy();
        db.close();
        lock.close();
      }
    }
  }
}

/** 私有 SEA 入口。复核曾获授权的工作版本与安装档案，不接收路径、身份或凭据参数。 */
export async function desktopMain(launch: string, signal: AbortSignal) {
  const dir = dirname(dirname(process.execPath));
  const root = join(dir, 'background');
  const db = new DatabaseSync(join(root, 'control.sqlite'));
  let install: Installation;
  try {
    const row = db
      .prepare(
        'SELECT config FROM lifecycle WHERE slot=1 AND requested=? AND enabled=1 AND reason IS NULL',
      )
      .get(launch);
    if (!row) throw new Error('Expired desktop launch');
    install = JSON.parse(dpapi('Unprotect', Buffer.from(row.config as Uint8Array)).toString());
  } finally {
    db.close();
  }
  const { id, endpointId, home } = install;
  const image = executable(dir, install);
  if (
    !id ||
    !endpointId ||
    install.external ||
    install.proxy ||
    install.exe !== join(root, 'chamber-connector.exe') ||
    image.exe !== process.execPath ||
    (await digest(image.exe)) !== image.digest ||
    home !== process.env.CODEX_HOME
  )
    throw new Error('Invalid desktop identity');
  if (install.channel?.active) {
    const images = new DatabaseSync(join(root, 'control.sqlite'));
    try {
      images
        .prepare('INSERT OR IGNORE INTO desktop_images VALUES (?,?)')
        .run(image.digest, install.channel.active.version);
    } finally {
      images.close();
    }
  }
  await serveDesktop(root, launch, { id, endpointId, home }, signal);
}
