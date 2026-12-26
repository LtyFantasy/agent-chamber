/**
 * AGENT-CODE-HOOK | Remote Harness §2.3、§4.1、§12.21、§12.24、§12.29
 * 后台自动接入只探测本机已存在的控制端点。探测不列会话、不写绑定、
 * 不启动替代服务，不对已选中的执行实例做跨通道故障转移。
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { serverEnvironment } from './platform/environment';
import { CodexRpc, discoverProxy, proxyCandidates, type CodexTransport } from './codex-rpc';
import type { RunOptions } from './connector';
import { runDesktop } from './desktop';
import { grantedHarnesses, type WorkspaceGrant } from './pairing';
import type { Journal } from './journal';

/** Windows 的 AF_UNIX 文件可能拒绝 stat。目录项仅作线索，握手成功才算在线。 */
export function hasControlSocket(home: string) {
  try {
    return readdirSync(join(home, 'app-server-control')).includes('app-server-control.sock');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** 只创建短命的原生 proxy，超时和撤权都只关闭这个客户端。 */
async function identify(proxy: string, signal: AbortSignal): Promise<string | undefined> {
  const rpc = new CodexRpc(
    { proxy },
    () => {},
    () => {},
  );
  const stop = () => rpc.close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await rpc.initialize();
  } catch {
    return undefined;
  } finally {
    signal.removeEventListener('abort', stop);
    rpc.close();
  }
}

const local = { hasControlSocket, identify, proxyCandidates };
export type Access =
  | { kind: 'proxy'; transport: CodexTransport }
  | { kind: 'desktop' | 'wait' | 'boundDesktop' };

function profileHome(home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  try {
    return realpathSync.native(home);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return home;
  }
}

/** 既有授权比自动发现优先。未绑定的档案在桌面等待期间仍可加入晚启动的服务。 */
export async function selectAccess(
  journal: Pick<Journal, 'codexBinding'>,
  signal: AbortSignal,
  home?: string,
  host = local,
): Promise<Access> {
  signal.throwIfAborted();
  const profile = profileHome(home);
  const binding = journal.codexBinding(profile);
  if (binding === 'other') throw new Error('Different Codex installation');
  if (binding === 'external') return { kind: 'wait' };
  if (binding === 'ws') return { kind: 'boundDesktop' };
  if (host.hasControlSocket(profile)) {
    // Windows 上过期的端点文件可残留。一次探测共享时间预算，禁止扫描端口。
    const paths = await host.proxyCandidates();
    signal.throwIfAborted();
    const budget = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    let uncertain = false;
    for (const proxy of paths) {
      if (budget.aborted) return { kind: 'wait' };
      const attempt = AbortSignal.any([
        budget,
        AbortSignal.timeout(Math.max(500, Math.floor(4500 / paths.length))),
      ]);
      const actual = await host.identify(proxy, attempt);
      signal.throwIfAborted();
      if (attempt.aborted) {
        uncertain = true;
        continue;
      }
      if (!actual) continue;
      if (actual !== profile) throw new Error('Unexpected Codex profile');
      return { kind: 'proxy', transport: { proxy, expectedHome: profile } };
    }
    if (uncertain) return { kind: 'wait' };
  }
  return { kind: binding === 'proxy' ? 'wait' : 'desktop' };
}

export type Peer = { codex: CodexTransport; signal: AbortSignal };
export type Source = (() => Peer | undefined) & {
  enable?: (scope?: AbortSignal) => void;
  lost?: () => void;
  /** 已明确的外部 WS 不得推测档案。离线目录只有核实同一档案后才能显示。 */
  external?: boolean;
  canResume?: () => boolean;
  resume?: (
    profile: string,
    scope: AbortSignal,
    current: () => boolean,
  ) => Promise<Peer | undefined>;
};
type Serve = (signal: AbortSignal, source: Source) => Promise<void>;

/** 只在人类接续时启动同一档案的原生监听器。daemon start 另装常驻升级器，不适用于此处。 */
async function resumeProxy(
  proxy: string,
  profile: string,
  scope: AbortSignal,
  current: () => boolean,
): Promise<Peer | undefined> {
  const signal = AbortSignal.any([scope, AbortSignal.timeout(18000)]);
  const valid = () => !signal.aborted && current() && profileHome() === profile;
  if (!isAbsolute(proxy) || !valid()) return;
  const bin = realpathSync.native(proxy);
  const peer = { signal: scope, codex: { proxy: bin, expectedHome: profile } };
  if (hasControlSocket(profile)) {
    const probe = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
    const actual = await identify(bin, probe);
    if (probe.aborted || !valid()) return;
    if (actual) return actual === profile ? peer : undefined;
  }
  // 遗留的套接字不代表服务可用。由原生独占监听在同一档案原子裁决，不删除 socket。
  if (!valid()) return;
  const server = spawn(bin, ['app-server', '--listen', 'unix://'], {
    cwd: profile,
    env: { ...serverEnvironment(process.env), CODEX_HOME: profile },
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
  });
  let failed = false;
  server.on('error', () => {
    failed = true;
  });
  server.unref();
  // 从同一个原生 proxy 重新握手。若另一端恰好先监听，复用胜出的同一档案服务。
  while (valid() && !failed) {
    await delay(150, undefined, { signal });
    if (hasControlSocket(profile)) {
      const actual = await identify(bin, signal);
      if (actual) return valid() && actual === profile ? peer : undefined;
    }
    if (server.exitCode !== null || server.signalCode !== null) return;
  }
}

/** 原桌面监督器持有用户设置和排空责任。混合模式的 Kimi 不等 ChatGPT 启动。 */
export async function withTransports(
  grants: WorkspaceGrant[],
  options: RunOptions,
  serve: Serve,
  desktop = options.desktopClient ?? runDesktop,
  journal?: Pick<Journal, 'codexBinding'>,
  select = selectAccess,
) {
  const initial = grants.length > 0 && grantedHarnesses(grants).includes('codex');
  const { codex, signal, singleLaunch } = options;
  if (!codex) {
    if (initial) throw new Error('Missing Codex transport');
    return serve(signal, () => undefined);
  }
  let enabled = initial;
  if (codex !== 'desktop' && codex !== 'discover') {
    const source: Source = () =>
      enabled
        ? { signal, codex: codex === 'auto' ? { proxy: discoverProxy() } : codex }
        : undefined;
    source.enable = () => {
      enabled = true;
    };
    source.external = codex !== 'auto' && 'url' in codex;
    if (!source.external) {
      source.canResume = () => {
        const peer = source();
        const binding = journal?.codexBinding(profileHome());
        return (
          !!peer &&
          'proxy' in peer.codex &&
          !signal.aborted &&
          (!binding || binding === 'unbound' || binding === 'proxy')
        );
      };
      source.resume = async (profile, scope, current) => {
        const peer = source();
        if (!peer || !('proxy' in peer.codex) || signal.aborted) return;
        const binding = journal?.codexBinding(profile);
        if (binding && binding !== 'unbound' && binding !== 'proxy') return;
        return resumeProxy(peer.codex.proxy, profile, AbortSignal.any([signal, scope]), current);
      };
    }
    return serve(signal, source);
  }

  // 桌面桥属于设备生命周期，不随云端范围变化重启。仅 Kimi 的档案直到明确扩权后才启用。
  const shutdown = new AbortController();
  const shared = AbortSignal.any([signal, shutdown.signal]);
  let connected: Peer | undefined;
  let task: Promise<void> | undefined;
  let probe: Promise<void> | undefined;
  let owner: 'proxy' | 'desktop' | undefined;
  let resumeDesktop = options.resumeDesktop;
  let retire: (() => boolean | Promise<boolean>) | undefined;
  let wake: (() => Promise<boolean>) | undefined;
  let claiming = false;
  let bridge: AbortController | undefined;
  let retryAt = 0;
  let nextProbe = 0;
  const source: Source = () => connected;
  const unavailable = () => options.log?.({ event: 'codex_unavailable', endpointId: '' });
  const host = () => {
    if (task || shared.aborted || Date.now() < retryAt) return;
    // 前台单次模式仍自行排空。安装版只持有到独立进程的订阅。
    bridge = new AbortController();
    const lifetime = AbortSignal.any([shared, bridge.signal]);
    task = desktop(
      {
        ...options,
        signal: lifetime,
        onWaiting: (claim, resume) => {
          retire = claim;
          wake = resume;
        },
      },
      async (peer) => {
        if (lifetime.aborted) return;
        owner = 'desktop';
        retire = undefined;
        wake = undefined;
        connected = peer;
        const connectedUntil = AbortSignal.any([lifetime, peer.signal]);
        if (!connectedUntil.aborted) await once(connectedUntil, 'abort');
        connected = undefined;
      },
    )
      .catch(() => {
        if (!lifetime.aborted) unavailable();
      })
      .finally(() => {
        retire = undefined;
        wake = undefined;
        bridge = undefined;
        task = undefined;
        retryAt = Date.now() + 30000;
        if (singleLaunch) shutdown.abort();
      });
  };
  const adopt = async (transport: CodexTransport, valid: () => boolean) => {
    if (!valid() || connected || owner === 'desktop') return;
    if (task) {
      if (!(await retire?.()) || !valid() || connected) return;
      bridge?.abort();
      await task;
      if (!valid()) return;
    }
    owner = 'proxy';
    connected = { signal: shared, codex: transport };
    return connected;
  };
  // 自动探测只在云端授权启用 Codex 后进行，不阻塞其他适配器。等待期间由
  // AdapterPool 驱动节流重试。只有空闲、未接入过的临时桥能让位给已有服务。
  source.enable = (scope = shared) => {
    if (scope.aborted || claiming) return;
    if (codex === 'desktop' || owner === 'desktop') return host();
    if (!task && !owner && resumeDesktop && journal && !shared.aborted) {
      try {
        resumeDesktop = false;
        if (journal.codexBinding(profileHome()) === 'unbound') return host();
      } catch {
        unavailable();
        return;
      }
    }
    if (
      !journal ||
      shared.aborted ||
      connected ||
      probe ||
      (task && !retire) ||
      Date.now() < nextProbe
    )
      return;
    nextProbe = Date.now() + 3000;
    const pending = AbortSignal.any([shared, scope]);
    probe = select(journal, pending)
      .then(async (choice) => {
        if (pending.aborted || connected || owner === 'desktop') return;
        if (choice.kind === 'proxy') {
          await adopt(choice.transport, () => !pending.aborted);
        } else if (choice.kind === 'wait' || owner === 'proxy') {
          if (!task) unavailable();
        } else {
          if (choice.kind === 'boundDesktop') owner = 'desktop';
          host();
        }
      })
      .catch(() => {
        if (!pending.aborted) unavailable();
      })
      .finally(() => {
        probe = undefined;
      });
  };
  source.lost = () => {
    if (owner === 'proxy') connected = undefined;
  };
  const proxyAllowed = () => {
    if (task || codex === 'desktop' || owner === 'desktop') return false;
    const kind = journal?.codexBinding(profileHome());
    return kind === 'proxy' || (kind === 'unbound' && !resumeDesktop && retryAt > 0);
  };
  source.canResume = () => !!wake || !!connected || (proxyAllowed() && !!discoverProxy());
  source.resume = async (profile, scope, current) => {
    if (claiming || !journal) return;
    claiming = true;
    const valid = () => !shared.aborted && !scope.aborted && current() && profile === profileHome();
    try {
      await probe;
      if (!valid()) return;
      if (connected) return connected;
      if (wake) {
        const binding = journal.codexBinding(profile);
        if (binding !== 'unbound' && binding !== 'ws') return;
        // 上一次轮询后 CLI 可能刚刚启动。未绑定档案在真正认领前再查最后一次。
        if (binding === 'unbound' && codex === 'discover' && !owner) {
          const choice = await select(journal, AbortSignal.any([shared, scope]), profile);
          if (!valid()) return;
          if (connected) return connected;
          if (choice.kind === 'proxy') return await adopt(choice.transport, valid);
          if (choice.kind !== 'desktop') return;
        }
        if (await wake?.()) return valid() ? source() : undefined;
        return;
      }
      if (!proxyAllowed()) return;
      const [proxy] = await proxyCandidates();
      if (!proxy || !valid() || !proxyAllowed()) return;
      const peer = await resumeProxy(proxy, profile, AbortSignal.any([shared, scope]), valid);
      if (!peer || !valid() || !proxyAllowed()) return;
      owner = 'proxy';
      connected = { ...peer, signal: shared };
      return connected;
    } finally {
      claiming = false;
    }
  };
  // 保留已授权的旧桌面冷启动顺序。云端暂不可达时也能恢复本机入口；
  // 新档案和后来扩权的设备仍在有效范围下选路，握手前不枚举。
  if (initial && codex === 'discover' && journal) {
    try {
      if (journal.codexBinding(profileHome()) === 'ws') owner = 'desktop';
    } catch {
      unavailable();
    }
  }
  if (initial && (codex === 'desktop' || owner === 'desktop')) host();
  try {
    await serve(singleLaunch ? shared : signal, source);
  } finally {
    shutdown.abort();
    await Promise.all([task, probe]);
  }
}
