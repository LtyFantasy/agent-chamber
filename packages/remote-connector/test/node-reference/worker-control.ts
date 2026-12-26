/**
 * AGENT-CODE-HOOK | Remote Harness §12.22 · 后台控制通知
 * 管道不传指令、路径或凭据。连接仅提示当前启动代重读本机已提交的控制状态。
 * 首装管理器不会随工作版本替换，1.112.0 只写 SQLite，需同时兼容旧入口。
 */
import { ipcAddress } from './platform/ipc';
import { watch, type FSWatcher } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { DatabaseSync } from './journal';

function pipe(launch: unknown) {
  // 仅使用本地生成的启动 UUID，不能把数据库字符串当作任意管道地址。
  if (typeof launch === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(launch))
    try {
      return ipcAddress('control', launch);
    } catch {
      return undefined;
    }
}

/** 先提交再提示。旧进程、已退出或尚未开始监听的 worker 都可能没有这个入口。 */
export function notifyWorker(launch: unknown) {
  const path = pipe(launch);
  if (!path) return;
  try {
    const socket = connect(path);
    const close = () => socket.destroy();
    socket.once('error', close).once('connect', close).setTimeout(500, close);
  } catch {
    // 通知失败不影响已经提交的停止或版本指令。
  }
}

/**
 * 旧管理器停用后最多等 18 秒。防止文件通知静默丢失，12 秒核对一次同一连接的
 * SQLite 变更号，仅其他连接提交过才额外读状态。与查更、空闲探测各自独立。
 */
export function guardControl(db: InstanceType<typeof DatabaseSync>, refresh: () => void) {
  const version = db.prepare('PRAGMA data_version');
  let last = version.get()?.data_version;
  const timer = setInterval(() => {
    try {
      const current = version.get()?.data_version;
      if (current === last) return;
      last = current;
    } catch {
      // 读取失败时由主流程复核是否仍有运行资格。
    }
    refresh();
  }, 12_000);
  return () => clearInterval(timer);
}

/** 调用方必须在订阅后复核启动代，退出时先取消订阅，再关闭数据库。 */
export function observeControl(root: string, launch: string, refresh: () => void) {
  let closed = false;
  let pending: NodeJS.Immediate | undefined;
  const wake = () => {
    if (closed || pending) return;
    // 一次 SQLite 提交可同时触发日志、数据库和管道通知。
    pending = setImmediate(() => {
      pending = undefined;
      if (!closed) refresh();
    });
  };
  const path = pipe(launch);
  const server = path
    ? createServer((socket) => {
        socket.destroy();
        wake();
      })
    : undefined;
  if (server && path) {
    server.maxConnections = 4;
    // 管道被占用或不可用时，旧版兼容通道仍能收到提交。
    server.on('error', () => {}).listen(path);
  }

  let watcher: FSWatcher | undefined;
  let retry: NodeJS.Timeout | undefined;
  const recover = () => {
    watcher?.close();
    watcher = undefined;
    if (closed || retry) return;
    // 仅文件通知不可用时降级，仍覆盖旧管理器的 1.8 秒交接租约。
    retry = setTimeout(() => {
      retry = undefined;
      subscribe();
      wake();
    }, 800);
  };
  function subscribe() {
    try {
      watcher = watch(root, (_, name) => {
        if (!name || /^control\.sqlite(?:-journal|-wal)?$/i.test(name)) wake();
      });
      watcher.on('error', recover);
    } catch {
      recover();
    }
  }
  subscribe();
  return () => {
    closed = true;
    if (pending) clearImmediate(pending);
    clearTimeout(retry);
    watcher?.close();
    server?.close();
  };
}
