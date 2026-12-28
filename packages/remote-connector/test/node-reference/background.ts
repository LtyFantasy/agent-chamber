/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Remote Harness · 当前用户后台安装与恢复
 * [代码职责]
 *   - 管理独立副本、登录启动、进程互斥、状态和协作停止。
 * [权威文档]
 *   - Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §4、§10.3.3、§12.5、§12.18、§12.21、§12.22、§12.24
 * [关键不变量]
 *   - 只有 install 建立授权。启动必须匹配安装和配对，停止不按 PID 杀进程。
 *   - 卸载不清设备日志。撤权由设备协议处理，仍在使用的桌面等本人退出。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runConnector, type RunOptions } from './connector';
import { localServer } from './codex-rpc';
import { StartupError, type StartupIssue } from './platform/startup';
import { serverEnvironment } from './platform/environment';
import { desktopClient, prepareDesktopHost, releaseDesktopImages } from './desktop/client';
import { activeHost, hostRunning } from './desktop/host';
import { updateClock } from './update-clock';
import { guardControl, notifyWorker, observeControl } from './worker-control';
import { account, isWindows, programName, checkProfile, supportsPackage } from './platform';
import { DatabaseSync } from './journal';
import { openDevice, pairedSite, statePaths } from './pairing';
import { chamberOrigin } from './origin';
import { build, digest, imagePath, type Channel } from './releases';
import {
  assertDevice,
  beginTrial,
  checkRelease,
  enroll,
  executable,
  guardFile as lock,
  initializeUpdates,
  managerPath,
  settleTrial,
  summary,
} from './upgrade';

interface BackgroundStatus {
  installed: boolean;
  endpointId?: string;
  startup: boolean;
  paired: boolean;
  running: boolean;
  event: string;
  codex?: string;
  reason?: string;
  cleanupPending?: boolean;
  startupConflict?: boolean;
  /** Local login diagnostics stay separate from the live device state. */
  startupIssue?: StartupIssue;
  update?: ReturnType<typeof summary>;
}
type ExternalServer = { url: string; token: string };
export interface Installation {
  channel?: Channel;
  id: string;
  endpointId: string;
  exe: string;
  digest: string;
  startup: boolean;
  proxy?: string;
  home?: string;
  /** 显式指定的本机认证入口只随 DPAPI 保护的安装设置保存，不进入命令行和状态。 */
  external?: ExternalServer;
}

interface Command {
  external?: ExternalServer;
  action:
    | 'install'
    | 'start'
    | 'status'
    | 'stop'
    | 'uninstall'
    | 'login'
    | 'worker'
    | 'activate'
    | 'recover';
  server?: string;
  web?: string;
  /** 高级选项只对新设备生效，不允许在重复安装时悄悄扩大或缩小授权。 */
  explicitScope?: boolean;
  matchesScope?: () => boolean;
  stateDir?: string;
  startup?: boolean;
  proxy?: string;
  /** Only a fresh install can request device authorization. */
  pair?: () => Promise<{ endpointId: string }>;
  /** CLI 从本次授权选择或已保存的档案确定。旧安装始终为 Codex。 */
  kimiOnly?: boolean;
  /** Internal login and worker calls refer to a specific installation or launch. */
  id?: string;
  signal: AbortSignal;
}

// Closed vocabulary for both process output and local status. Never print DB strings,
// exception details, installation paths, native events, credentials or command lines.
const events = new Set([
  'starting',
  'waitingForDesktop',
  'desktopConnected',
  'waitingForDesktopExit',
  'ready',
  'disconnected',
  'codex_unavailable',
  'kimi_unavailable',
  'workspace_changed',
  'outbox_full',
  'journal_error',
  'unauthorized',
  'revoked',
  'stopped',
  'failed',
]);

// 与云端租约状态独立。只保存枚举，避免后到的 ready 覆盖桌面诊断。
const codexEvents = new Set([
  'waitingForDesktop',
  'desktopConnected',
  'desktopIdentityRejected',
  'desktopServerUnavailable',
  'codexProxy',
  'codexWebSocket',
  'codex_unavailable',
  'waitingForDesktopExit',
]);

const system = {
  // The worker never touches the Desktop bridge on proxy-only platforms.
  desktop: isWindows,
  exe: process.execPath,
  build,
  site: pairedSite,
  // 脱离当前 worker 的生命周期，原 worker 安全退出后才会取得 command.lock。
  activate(exe: string, id: string) {
    const child = spawn(exe, ['activate', id], {
      cwd: dirname(exe),
      env: serverEnvironment(process.env),
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
    return !!child.pid;
  },
  protect: (...args: Parameters<ReturnType<typeof account>['protect']>) =>
    account().protect(...args),
  checkStartup: () => account().checkStartup?.(),
  link: (...args: Parameters<ReturnType<typeof account>['link']>) => account().link(...args),
  endpoint(dir: string) {
    const device = openDevice(dir);
    device.close(false);
    return device.config.endpointId;
  },
  async launch(install: Installation, id: string) {
    const env = serverEnvironment(process.env);
    delete env.CODEX_HOME;
    if (install.home) env.CODEX_HOME = install.home;
    const child = spawn(install.exe, ['worker', id], {
      cwd: dirname(install.exe),
      env,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    await once(child, 'spawn');
    child.unref();
  },
  async run(options: Omit<RunOptions, 'codex'>, proxy?: string, external?: ExternalServer) {
    await runConnector({
      ...options,
      codex: external ?? (proxy ? { proxy } : isWindows ? 'discover' : 'auto'),
    });
  },
};

export type Host = typeof system;
export async function updateConnector(
  stateDir: string | undefined,
  check: boolean,
  signal: AbortSignal,
  launch?: string,
) {
  const { dir } = statePaths(stateDir);
  return checkRelease(realpathSync.native(dir), system, check, signal, launch);
}

/** Windows DPAPI 等本机凭据保护可能耗时。定时检查单独运行，避免阻塞桌面 RPC 和心跳。
 * 只执行本次已核实的工作副本。父进程关闭管道时取消网络请求并清理临时文件。 */
async function pollInBackground(
  dir: string,
  install: Installation,
  launch: string,
  signal: AbortSignal,
) {
  const image = executable(dir, install);
  if (image.exe !== process.execPath || (await digest(image.exe)) !== image.digest)
    throw new Error('Invalid worker');
  signal.throwIfAborted();
  const child = spawn(image.exe, ['poll', launch], {
    cwd: dirname(image.exe),
    env: serverEnvironment(process.env),
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  const cancel = () => child.stdin.end();
  child.stdin.on('error', () => {});
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const [code] = await once(child, 'close');
    return code === 0;
  } finally {
    signal.removeEventListener('abort', cancel);
    child.stdin.destroy();
  }
}

type Db = InstanceType<typeof DatabaseSync>;
function state(db: Db) {
  return db.prepare('SELECT * FROM lifecycle WHERE slot=1').get();
}

async function worker(db: Db, install: Installation, cmd: Command, host: typeof system) {
  const row = state(db);
  if (
    !row?.enabled ||
    row.reason ||
    row.event !== 'launching' ||
    !cmd.id ||
    row.requested !== cmd.id ||
    host.exe !== executable(dirname(dirname(install.exe)), install).exe
  )
    throw new Error('Unexpected launch');
  const stop = new AbortController();
  const signal = AbortSignal.any([cmd.signal, stop.signal]);
  let revoked: Promise<unknown> | undefined;
  let reason: string | undefined;
  let online = false;
  let waiting = false;
  const stateDir = dirname(dirname(install.exe));
  const manager = managerPath(stateDir, install);
  let canRestart: (() => boolean) | undefined;
  const root = join(stateDir, 'background');
  if (host.desktop) prepareDesktopHost(db);
  let launching = false;
  let confirmed = false;
  const trial = install.channel?.trial;
  // 已接入的桌面必须在候选版本重新完成原生发现。单有云端 ready 不能掩盖管道不兼容。
  const inherited = host.desktop ? activeHost(root, db) : undefined;
  const cloudReady = new AbortController();
  let restored = !inherited?.joined;
  let trialExpiry: NodeJS.Timeout | undefined;
  let recovery: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let transfer: Promise<boolean> | undefined;
  let staged = false;
  let closed = false;
  const active = () => !closed && !signal.aborted && !reason;
  const eligible = () => active() && online && staged && !transfer;

  const clock = updateClock(async () => {
    if (!active()) return false;
    transfer =
      host === system
        ? pollInBackground(stateDir, install, cmd.id!, signal)
        : checkRelease(stateDir, host, false, signal, cmd.id).then(
            (result) => result.check !== 'unavailable',
          );
    try {
      return await transfer;
    } finally {
      transfer = undefined;
      // 暂存通知可能先于下载子进程退出。此时再复核，避免漏掉交接。
      reconcile();
    }
  });

  function recover() {
    if (!active()) return;
    void background({ action: 'recover', stateDir, id: cmd.id, signal }, host).catch(() => {
      if (active()) recovery = setTimeout(recover, 10_000);
    });
  }

  function armIdle(delayMs = 5000) {
    if (!eligible()) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    } else if (!idleTimer && !launching) {
      idleTimer = setTimeout(probe, delayMs);
    }
  }

  // 只有已暂存且在线时才检查当前交付。异步验包后复核全部条件。
  async function probe() {
    idleTimer = undefined;
    if (!eligible()) return;
    launching = true;
    let retry = 5000;
    try {
      if (!canRestart?.()) return;
      const hash = await digest(manager);
      if (hash !== install.channel!.manager.sha256 || !eligible() || !canRestart?.()) return;
      retry = 60_000;
      host.activate(manager, cmd.id!);
    } catch {
      retry = 60_000;
    } finally {
      launching = false;
      armIdle(retry);
    }
  }

  function reconcile() {
    if (!active()) return;
    try {
      // 通知本身永远不能停机。只认当前启动代，停用优先于任何更新。
      const current = db
        .prepare('SELECT requested,enabled,reason FROM lifecycle WHERE slot=1')
        .get();
      if (current?.requested !== cmd.id || !current?.enabled || current.reason) {
        stop.abort();
        return;
      }
    } catch {
      stop.abort();
      return;
    }
    if (!install.channel || (trial && !confirmed)) return;
    try {
      const row = db
        .prepare(
          'SELECT u.staged,h.launch,h.expires FROM upgrade u LEFT JOIN handover h ON h.slot=u.slot WHERE u.slot=1',
        )
        .get();
      staged = !!row?.staged;
      if (
        eligible() &&
        row?.launch === cmd.id &&
        Number(row?.expires) > Date.now() &&
        canRestart?.()
      ) {
        stop.abort();
        return;
      }
      armIdle();
    } catch {
      // 更新状态暂不可读时不交接，不打断桌面或云端连接。
      staged = false;
      armIdle();
    }
  }
  db.exec(
    'CREATE TABLE IF NOT EXISTS codex_status (slot INTEGER PRIMARY KEY CHECK(slot=1), event TEXT NOT NULL)',
  );
  db.exec('DELETE FROM codex_status');
  let lastNative: string | undefined;
  const log = ({ event }: { event: string }) => {
    if (event === 'codexWebSocket' && inherited && trial && !confirmed)
      restored = activeHost(root, db)?.instance === inherited.instance;
    if (
      (event === 'ready' || (online && event === 'codexWebSocket')) &&
      restored &&
      trial &&
      !confirmed &&
      active() &&
      trial.launch === cmd.id
    ) {
      db.prepare('UPDATE upgrade SET healthy=? WHERE slot=1').run(trial.launch);
      confirmed = true;
      clearTimeout(trialExpiry);
      recovery = setTimeout(recover, 5000);
    }
    if (codexEvents.has(event)) {
      if (lastNative !== event) {
        db.prepare('INSERT OR REPLACE INTO codex_status VALUES (1,?)').run(event);
        lastNative = event;
      }
      if (event === 'codexProxy' || event === 'codexWebSocket' || event === 'desktopConnected') {
        waiting = false;
        if (online) event = 'ready';
      }
    }
    if (!events.has(event)) return;
    // A single optional client is not the health of the shared device. Preserve the
    // instruction to launch ChatGPT while other adapters can already be online.
    if (event === 'ready') {
      cloudReady.abort();
      online = true;
      if (install.channel && (!trial || confirmed)) clock.wake();
      armIdle();
    }
    if (event === 'disconnected') {
      online = false;
      armIdle();
    }
    if (event === 'waitingForDesktop') waiting = true;
    if (event === 'desktopConnected' || event === 'waitingForDesktopExit') waiting = false;
    if ((online || waiting) && (event === 'codex_unavailable' || event === 'kimi_unavailable'))
      return;
    if (waiting && event === 'ready') return;
    if (event === 'revoked' || event === 'unauthorized') {
      reason = event;
      clock.close();
      armIdle();
      db.prepare('UPDATE lifecycle SET reason=?').run(event);
      // Block the next login even if a local peer needs to finish draining.
      if (install.startup) revoked = host.link('uninstall', manager, install.id).catch(() => {});
    }
    db.prepare('UPDATE lifecycle SET event=?').run(event);
  };
  const cancelGuard = guardControl(db, reconcile);
  const unsubscribe = observeControl(join(stateDir, 'background'), cmd.id, reconcile);
  try {
    reconcile();
    if (trial) {
      trialExpiry = setTimeout(() => {
        if (!confirmed) stop.abort();
      }, 60_000);
    } else if (install.channel) clock.wake();
    if (install.channel && (await digest(manager)) !== install.channel.manager.sha256)
      throw new Error('Manager changed');
    if (host.endpoint(stateDir) !== install.endpointId) throw new Error('Pairing changed');
    if (host.desktop) await releaseDesktopImages(db, stateDir, install.channel);
    const attach =
      host.desktop &&
      desktopClient(
        db,
        stateDir,
        cmd.id,
        {
          id: install.id,
          endpointId: install.endpointId,
          home: install.home,
        },
        executable(stateDir, install).digest,
      );
    log({ event: 'starting' });
    if (!signal.aborted && state(db)?.requested === cmd.id)
      await host.run(
        {
          stateDir,
          signal,
          log,
          onIdleProbe: (probe) => {
            canRestart = probe;
          },
          resumeDesktop: !!inherited,
          desktopClient: !attach
            ? undefined
            : async (options, run) => {
                // 首次从内置桥迁移时，候选未握手就回退，旧版仍能自行取得桌面设置。
                if (trial && !inherited && !cloudReady.signal.aborted)
                  await once(cloudReady.signal, 'abort', { signal: options.signal });
                await attach(options, run);
              },
        },
        install.proxy,
        install.external,
      );
    // 显式暂停和撤权保留旧管理器的排空语义。切换或试运行失败绝不等桌面退出。
    const current = state(db);
    if (
      (reason || current?.reason || !current?.requested || !current.enabled) &&
      host.desktop &&
      hostRunning(root)
    ) {
      log({ event: 'waitingForDesktopExit' });
      while (hostRunning(root)) await delay(500);
      await releaseDesktopImages(db, stateDir, install.channel);
    }
    log({ event: reason ?? (signal.aborted ? 'stopped' : 'failed') });
  } catch {
    log({ event: reason ?? 'failed' });
  } finally {
    closed = true;
    cancelGuard();
    unsubscribe();
    clock.close();
    clearTimeout(idleTimer);
    clearTimeout(trialExpiry);
    clearTimeout(recovery);
    stop.abort();
    await Promise.allSettled([revoked, transfer]);
  }
}

/** Only the CLI uses the real OS host. Tests supply a disposable executable,
 * a fake transport, and an isolated shortcut directory. No runtime bypass switches. */
export async function background(
  cmd: Command,
  host = system,
): Promise<BackgroundStatus | undefined> {
  const { dir, config } = statePaths(cmd.stateDir);
  const { action } = cmd;
  const empty = () => ({
    installed: false,
    startup: false,
    paired: existsSync(config),
    running: false,
    event: 'uninstalled',
  });
  if (action === 'install') {
    if (host === system && (!supportsPackage() || !require('node:sea').isSea()))
      throw new Error('Native single executable required');
    checkProfile(dir, true);
  } else if (host === system && existsSync(dir)) checkProfile(dir);
  const root = join(dir, 'background');
  if (!existsSync(root)) {
    if (action === 'install') mkdirSync(root, { mode: 0o700 });
    else if (action === 'status' || action === 'stop' || action === 'uninstall') return empty();
    else throw new Error('Install first');
  }
  if (!lstatSync(root).isDirectory()) throw new Error('Invalid installation directory');
  const exe = join(realpathSync.native(root), programName);
  const workerLock = join(root, 'worker.lock');
  // 查询状态使用 SQLite 的只读快照。下载、配对与进程交接时仍能查看进度。
  let guard =
    action === 'status'
      ? undefined
      : lock(action === 'worker' ? workerLock : join(root, 'command.lock'), true);
  if (!guard && (action === 'stop' || action === 'uninstall')) {
    for (let i = 0; i < 150 && !guard; i++) {
      await delay(100);
      guard = lock(join(root, 'command.lock'));
    }
  }
  if (!guard && action !== 'status') throw new Error('Busy');
  const running = () => {
    const free = lock(workerLock);
    free?.close();
    return !free;
  };
  let db: Db | undefined;
  let released = false;
  try {
    db = new DatabaseSync(join(root, 'control.sqlite'));
    db.exec('PRAGMA busy_timeout=3000');
    if (action === 'install') {
      db.exec(
        'CREATE TABLE IF NOT EXISTS lifecycle (slot INTEGER PRIMARY KEY CHECK(slot=1), ' +
          'config BLOB NOT NULL, enabled INTEGER, requested TEXT, event TEXT, reason TEXT)',
      );
    }
    // Stop must still reach a running worker if a protected local setting is damaged.
    if (action === 'stop' || action === 'uninstall') {
      const launch = db.prepare('SELECT requested FROM lifecycle WHERE slot=1').get()?.requested;
      db.exec(
        action === 'uninstall'
          ? 'UPDATE lifecycle SET requested=NULL, enabled=0'
          : 'UPDATE lifecycle SET requested=NULL',
      );
      notifyWorker(launch);
    }
    let row = state(db);
    let install: Installation;
    if (row) {
      install = JSON.parse(
        host.protect('Unprotect', Buffer.from(row.config as Uint8Array)).toString(),
      );
      if (install.exe !== exe) throw new Error('Installation moved');
    } else if (action === 'install') {
      if (existsSync(exe)) throw new Error('Occupied installation path');
      if (cmd.kimiOnly && cmd.proxy !== undefined) throw new Error('Unexpected proxy');
      if (cmd.external) {
        if (cmd.proxy !== undefined || cmd.kimiOnly) throw new Error('Ambiguous Codex transport');
        localServer(cmd.external.url, cmd.external.token);
      }
      if (
        cmd.proxy !== undefined &&
        (!isAbsolute(cmd.proxy) || (isWindows && !/\.exe$/i.test(cmd.proxy)))
      )
        throw new Error('Invalid proxy');
      const proxy = cmd.proxy && realpathSync.native(cmd.proxy);
      if (proxy && !lstatSync(proxy).isFile()) throw new Error('Invalid proxy');
      // Capture the installation profile even if Codex is added later. Never fall back to
      // another default profile merely because the requested directory is not present yet.
      let home = process.env.CODEX_HOME && resolve(process.env.CODEX_HOME);
      if (home) {
        try {
          home = realpathSync.native(home);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      const hash = await digest(host.exe);
      const paired = host.build && existsSync(config);
      if (paired) {
        const site = host.site(dir);
        if (cmd.server && chamberOrigin(cmd.server).origin !== site.origin)
          throw new Error('Different site');
        if (cmd.explicitScope && !cmd.matchesScope?.())
          throw new StartupError('existing_install_options', 'Existing device scope');
      }
      // UI approval can take several minutes. Check again when writing the entry.
      if (cmd.startup !== false) host.checkStartup?.();
      const endpointId = cmd.pair && !paired ? (await cmd.pair()).endpointId : host.endpoint(dir);
      install = {
        id: randomUUID(),
        endpointId,
        exe,
        digest: hash,
        proxy,
        external: cmd.external,
        home,
        startup: cmd.startup ?? true,
      };
      const wrapped = host.protect('Protect', Buffer.from(JSON.stringify(install)));
      db.prepare('INSERT INTO lifecycle(slot, config, enabled, event) VALUES (1,?,0,?)').run(
        wrapped,
        'stopped',
      );
    } else if (action === 'status' || action === 'stop' || action === 'uninstall') {
      return empty();
    } else throw new Error('Install first');

    if (action === 'worker') {
      await worker(db, install, cmd, host);
      return;
    }

    let link: Awaited<ReturnType<Host['link']>> | undefined;
    let startupIssue: StartupIssue | undefined;
    // Failure to inspect a login entry must not hide the device or permit file removal.
    async function inspectEntry(operation: 'status' | 'uninstall') {
      try {
        return await host.link(operation, managerPath(dir, install), install.id);
      } catch (error) {
        if (!(error instanceof StartupError)) throw error;
        startupIssue = error.issue;
        return 'conflict' as const;
      }
    }
    if (action === 'activate' || action === 'recover') {
      if (!cmd.id || row?.requested !== cmd.id || !row.enabled || row.reason || !install.channel)
        return;
    }
    if (install.channel && action !== 'status') {
      initializeUpdates(db);
      if (action !== 'stop' && action !== 'uninstall' && !row?.reason)
        await settleTrial(db, host, dir, install, running());
    }
    if (action === 'activate') {
      const ch = install.channel!;
      if (!ch.pending || host.exe !== managerPath(dir, install) || !running()) return;
      // 先在原进程仍在线时检查接管条件。短租约只绑定当前启动代，不能据历史状态主动停止。
      assertDevice(dir, install, host);
      if (
        (await digest(host.exe)) !== ch.manager.sha256 ||
        (await digest(install.exe)) !== install.digest ||
        (await digest(imagePath(dir, ch, ch.pending))) !== ch.pending.sha256 ||
        (install.startup && (await host.link('status', host.exe, install.id)) !== 'enabled')
      )
        return;
      db.prepare('INSERT OR REPLACE INTO handover VALUES (1,?,?)').run(cmd.id!, Date.now() + 1800);
      try {
        notifyWorker(cmd.id);
        for (let i = 0; i < 26 && running(); i++) await delay(100);
        if (running() && state(db)?.event === 'stopped') {
          for (let i = 0; i < 50 && running(); i++) await delay(100);
        }
      } finally {
        db.exec('DELETE FROM handover');
      }
      row = state(db);
      if (running() || row?.requested !== cmd.id || row?.reason || !row?.enabled) return;
    }
    if (action === 'recover' && running()) return;
    if (action === 'install') {
      if (row?.reason === 'revoked') throw new Error('Uninstall before pairing again');
      if (row && host.build) {
        assertDevice(dir, install, host, cmd.server);
        if (
          (cmd.explicitScope && !cmd.matchesScope?.()) ||
          (cmd.startup === false && install.startup) ||
          (cmd.proxy && realpathSync.native(cmd.proxy) !== install.proxy) ||
          (cmd.external &&
            (cmd.external.url !== install.external?.url ||
              cmd.external.token !== install.external.token)) ||
          (install.channel &&
            (host.build.publicKey !== install.channel.publicKey ||
              (cmd.web && chamberOrigin(cmd.web).origin !== install.channel.origin)))
        )
          throw new StartupError('existing_install_options', 'Uninstall before changing options');
      } else if (
        row &&
        (cmd.pair ||
          (cmd.external &&
            (cmd.external.url !== install.external?.url ||
              cmd.external.token !== install.external.token)) ||
          (cmd.startup ?? true) !== install.startup ||
          (cmd.proxy !== undefined ? realpathSync.native(cmd.proxy) : undefined) !== install.proxy)
      ) {
        throw new StartupError('existing_install_options', 'Uninstall before changing options');
      }
      if (row && install.startup) host.checkStartup?.();
      // A failed copy can be resumed. Never replace or remove an unknown executable.
      if (!existsSync(exe)) {
        if (row && (await digest(host.exe)) !== install.digest) throw new Error('Version mismatch');
        copyFileSync(host.exe, exe, constants.COPYFILE_EXCL);
      }
      if ((await digest(exe)) !== install.digest) throw new Error('Modified executable');
      cmd.signal.throwIfAborted();
      const migrate = !!row && !install.channel && !!host.build;
      if (host.build && !install.channel) {
        await enroll(dir, host, install, migrate, cmd.server, cmd.web);
        initializeUpdates(db);
      }
      if (
        install.channel &&
        (await digest(managerPath(dir, install))) !== install.channel.manager.sha256
      )
        throw new Error('Invalid manager');
      // 迁移前先保护完整配置，若写库失败，按原 ID 恢复已核实的自启入口。
      const wrapped = install.channel
        ? host.protect('Protect', Buffer.from(JSON.stringify(install)))
        : undefined;
      // On interrupted first install, retain the verified manager and channel.
      // Legacy migrations still commit only after the old entry is replaced.
      if (!row && wrapped) db.prepare('UPDATE lifecycle SET config=? WHERE slot=1').run(wrapped);
      if (install.startup) {
        link = await host.link(
          'install',
          managerPath(dir, install),
          install.id,
          undefined,
          migrate ? exe : undefined,
        );
        if (link !== 'enabled') throw new StartupError('startup_conflict', 'Cannot register login');
      }
      try {
        if (wrapped)
          db.prepare('UPDATE lifecycle SET enabled=1,config=? WHERE slot=1').run(wrapped);
        else db.exec('UPDATE lifecycle SET enabled=1');
      } catch (error) {
        if (migrate && install.startup)
          await host.link('install', exe, install.id, undefined, managerPath(dir, install));
        throw error;
      }
      if (migrate) db.exec("UPDATE upgrade SET phase='staged',staged=1 WHERE slot=1");
      row = state(db);
    }
    const manager = managerPath(dir, install);
    if (
      action === 'login' &&
      (cmd.id !== install.id || host.exe !== manager || !install.startup || row?.reason)
    )
      throw new Error('Unexpected login');

    if (action === 'stop' || action === 'uninstall') {
      if (action === 'uninstall' && install.startup) link = await inspectEntry('uninstall');
      // A confirmed local client owns its connection until the user exits.
      for (let i = 0; i < 180 && running() && state(db)?.event !== 'waitingForDesktopExit'; i++)
        await delay(100);
      if (action === 'uninstall' && !running() && (!install.startup || link === 'absent')) {
        if (
          existsSync(exe) &&
          (await digest(exe)) === install.digest &&
          (!isWindows || host.exe !== exe)
        ) {
          try {
            unlinkSync(exe);
          } catch {
            // Windows may still hold the image. Keep ownership proof for the next uninstall.
          }
        }
        let pendingCleanup = false;
        if (install.channel) {
          const ch = install.channel;
          for (const image of [
            ch.active,
            ch.previous,
            ch.pending,
            ch.trial?.previous,
            ch.manager,
          ]) {
            if (!image) continue;
            const path = imagePath(dir, ch, image);
            if (!existsSync(path)) continue;
            try {
              if ((!isWindows || path !== host.exe) && (await digest(path)) === image.sha256)
                unlinkSync(path);
              else pendingCleanup = true;
            } catch {
              pendingCleanup = true;
            }
          }
        }
        if (!existsSync(exe) && !pendingCleanup) {
          db.exec(
            'DELETE FROM lifecycle; DROP TABLE IF EXISTS upgrade; DROP TABLE IF EXISTS handover',
          );
          return empty();
        }
      }
    } else if (action !== 'status' && !running()) {
      if (
        !row?.enabled ||
        row.reason === 'revoked' ||
        (action !== 'install' && (await digest(exe)) !== install.digest)
      )
        throw new Error('Install first');
      if (install.channel) {
        assertDevice(dir, install, host);
        if (
          (await digest(manager)) !== install.channel.manager.sha256 ||
          (install.startup && (await host.link('status', manager, install.id)) !== 'enabled')
        )
          throw new Error('Manager not ready');
      }
      const id = randomUUID();
      cmd.signal.throwIfAborted();
      await beginTrial(db, host, dir, install, id);
      const image = executable(dir, install);
      db.prepare("UPDATE lifecycle SET requested=?, event='launching', reason=NULL").run(id);
      try {
        if ((await digest(image.exe)) !== image.digest) throw new Error('Worker changed');
        await host.launch({ ...install, exe: image.exe }, id);
        for (let i = 0; i < 150 && state(db)?.event === 'launching'; i++) await delay(100);
        if (state(db)?.event === 'launching') throw new Error('Worker failed to start');
      } catch (error) {
        if (!install.channel?.trial) {
          db.exec("UPDATE lifecycle SET requested=NULL, event='failed'");
          throw error;
        }
      }
      if (install.channel?.trial) {
        // 试运行等待不持有命令锁。并发 stop、uninstall、撤权或新一代启动均可抢先取消。
        guard!.close();
        released = true;
        for (let i = 0; i < 135; i++) {
          if (state(db)?.requested !== id || state(db)?.reason) break;
          if (
            db.prepare('SELECT healthy FROM upgrade WHERE slot=1').get()?.healthy === id ||
            !running()
          )
            break;
          await delay(500);
        }
        if (running()) await delay(1000);
        await background({ action: 'recover', stateDir: dir, id, signal: cmd.signal }, host);
        return await background({ action: 'status', stateDir: dir, signal: cmd.signal }, host);
      }
    }
    if (install.startup && !link) link = await inspectEntry('status');
    const live = running();
    row = state(db)!;
    const reason =
      row.reason === 'revoked' || row.reason === 'unauthorized' ? row.reason : undefined;
    const event = typeof row.event === 'string' && events.has(row.event) ? row.event : 'failed';
    const native =
      live && db.prepare("SELECT 1 FROM sqlite_master WHERE name='codex_status'").get()
        ? db.prepare('SELECT event FROM codex_status WHERE slot=1').get()?.event
        : undefined;
    return {
      installed: Boolean(row.enabled),
      // Pairing on another client may have happened at the same time. Match the Web device ID.
      endpointId: install.endpointId,
      startup: link === 'enabled',
      paired: existsSync(config),
      running: live,
      codex: typeof native === 'string' && codexEvents.has(native) ? native : undefined,
      event: live
        ? row.requested || event === 'waitingForDesktopExit'
          ? event
          : 'stopping'
        : (reason ?? (event === 'stopped' || event === 'failed' ? event : 'crashed')),
      reason,
      cleanupPending: !row.enabled,
      startupConflict: link === 'conflict',
      ...(startupIssue && { startupIssue }),
      ...(install.channel ? { update: summary(db, install.channel) } : {}),
    };
  } finally {
    db?.close();
    if (!released) guard?.close();
  }
}
