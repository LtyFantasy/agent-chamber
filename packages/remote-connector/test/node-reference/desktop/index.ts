/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Remote Harness · Windows 原图标启动
 * [代码职责]
 *   - 按用户选择启动共享通道并管理用户级地址的生命周期。
 * [权威文档]
 *   - Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §4、§10.3.3、§12.4、§12.21、§12.27
 * [关键不变量]
 *   - 不热接管私有进程。先验证本机和原生客户端，再允许云端控制。撤权停止远控，不抢停已经连接的桌面。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { startBridge, type DesktopBridge } from './bridge';
import { discoverDesktop } from './windows';
import { acquireDesktopLease } from './lease';

interface DesktopOptions {
  /** 后台自动选择在首个桌面连接前仍可发现稍后启动的原生服务。 */
  onWaiting?: (
    retireIfIdle: () => boolean | Promise<boolean>,
    resume?: () => Promise<boolean>,
  ) => void;
  stateDir?: string;
  /** Limit the user setting to one explicit cold start. Existing traffic stays connected. */
  singleLaunch?: boolean;
  signal: AbortSignal;
  log?: (info: { event: string; endpointId: string }) => void;
}
type Runner = (options: DesktopOptions & { codex: DesktopBridge['codex'] }) => Promise<void>;

/** Only after explicit desktop or install consent. Pair, run and discovery never set user variables. */
export async function runDesktop(options: DesktopOptions, run: Runner): Promise<void> {
  const install = await discoverDesktop();
  if (options.signal.aborted) return;
  const bridge = await startBridge(install, homedir(), process.env, (event) =>
    options.log?.({ event, endpointId: '' }),
  );
  await superviseDesktop(bridge, options, run, acquireDesktopLease);
}

export async function superviseDesktop(
  bridge: DesktopBridge,
  options: DesktopOptions,
  run: Runner,
  acquire: typeof acquireDesktopLease,
): Promise<void> {
  const shutdown = new AbortController();
  const signal = AbortSignal.any([options.signal, shutdown.signal]);
  signal.addEventListener('abort', () => bridge.drain?.(), { once: true });
  let fault: string | undefined;
  const fail = (reason: string) => {
    if (!signal.aborted) fault = reason;
    shutdown.abort();
  };
  void bridge.exited.then(() =>
    fail('Shared App Server exited. Restart desktop sharing before reopening ChatGPT.'),
  );
  try {
    if (signal.aborted) return;
    const lease = await acquire(bridge.address, 'User');
    let released = false;
    const restore = async () => {
      if (released) return;
      released = true;
      await lease.release();
      options.log?.({ event: 'desktopSettingRestored', endpointId: '' });
    };
    void lease.ended.then(() => {
      if (!released) fail('Desktop sharing helper exited.');
    });
    const timeout = options.singleLaunch
      ? setTimeout(() => fail('No Desktop client connected.'), 20 * 60 * 1000)
      : undefined;
    let disconnected: NodeJS.Timeout | undefined;
    try {
      // The user starts ChatGPT as usual. Do not enumerate anything until this Desktop
      // actually joined our server. Existing private windows are left alone.
      options.log?.({ event: 'waitingForDesktop', endpointId: '' });
      options.onWaiting?.(bridge.retireIfIdle);
      while (!signal.aborted && bridge.clients === 0) await delay(250);
      clearTimeout(timeout);
      if (!signal.aborted && options.singleLaunch) {
        await restore();
        // Allow transient reconnects, but never keep a one-shot remote subscription
        // alive indefinitely after the last local user has left.
        let absentSince = 0;
        disconnected = setInterval(() => {
          if (bridge.clients > 0) absentSince = 0;
          else if (!absentSince) absentSince = Date.now();
          else if (Date.now() - absentSince >= 30000) shutdown.abort();
        }, 1000);
      }
      if (!signal.aborted) {
        options.log?.({ event: 'desktopConnected', endpointId: '' });
        await run({ ...options, signal, codex: bridge.codex });
      }
      if (fault) throw new Error(fault);
    } finally {
      clearTimeout(timeout);
      clearInterval(disconnected);
      shutdown.abort();
      await restore();
    }
  } finally {
    shutdown.abort();
    if (bridge.clients > 0) options.log?.({ event: 'waitingForDesktopExit', endpointId: '' });
    // After revocation only the authenticated local Desktop can drain its conversation.
    while (bridge.clients > 0) await delay(500);
    await bridge.close();
  }
}
