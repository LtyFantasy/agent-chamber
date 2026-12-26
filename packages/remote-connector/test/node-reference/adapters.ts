/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness · 同一设备的多个原生安装
 * [代码职责] 组装适配器，独立监督原生连接，按已授权的安装与工作区分流。
 * [权威文档] Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §2.3、§4、§7.1、§9.1、§12.9、§12.18、§12.21、§12.24、§12.29
 * [关键不变量]
 *   - 本地目录只读，按租约协商。只有显式恢复可启动服务，原生连接须重新核定身份。
 *   - hello 保持授权快照。原生断线不换厂商、不跨实例重试、不影响其他厂商的云端租约。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { HarnessAdapter } from '@agent-chamber/harness-core';
import {
  OBSERVATION_LIMIT,
  creationModes,
  supportsCreation,
  type DeviceCommand,
  type DeviceReceipt,
  type DiscoveryPolicy,
  type RemoteObservation,
  type RemoteWorkspace,
  type SessionUpdate,
} from '@agent-chamber/remote-protocol';
import { codexInstallation } from './codex-offline';
import type { TopicOrigin } from './topic-origin';
import type { Source } from './codex-access';
import { ProjectCatalog, type Scope } from './discovery';
import { DshAdapter } from './dsh';
import { ClaudeAdapter } from './claude/adapter';
import { removeClaudeHooks } from './claude/hooks';
import type { Journal } from './journal';
import { KimiAdapter } from './kimi';
import type { MediaRelay } from './media-relay';
import { allows, type WorkspaceGrant } from './pairing';

export { withTransports, type Source } from './codex-access';

type Publish = Parameters<HarnessAdapter['start']>[0];
type Origin = (frame: TopicOrigin) => void;

/** 设备租约可见的补充能力，保留 HarnessAdapter 的本地测试入口。 */
export interface ConnectedAdapter extends Omit<HarnessAdapter, 'execute'> {
  /** 同步应用本租约的范围，先订正目录，后回放旧事实。 */
  configure?(
    policy: DiscoveryPolicy | undefined,
    catalog: (view: RemoteWorkspace) => void,
    dsh?: boolean,
    claude?: boolean,
    offline?: boolean,
  ): void;
  canShare?(scope: Scope): boolean;
  /** 只有依赖当前订阅的交互能阻塞更新。离线目录和原生执行不持有交接锁。 */
  handoverBlocked?(): boolean;
  discover(): Promise<void>;
  announce(): void;
  presence(): RemoteObservation[];
  execute(command: DeviceCommand, current: () => boolean): Promise<DeviceReceipt>;
}

function stopped(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

export interface Installation {
  grants: WorkspaceGrant[];
  available?(): void;
  /** 桌面尚未连接时无实例，不得改用代理。 */
  create(
    disconnected: () => void,
    origin: Origin,
    scope: AbortSignal,
  ): { adapter: ConnectedAdapter; signal?: AbortSignal } | undefined;
  unavailable(): void;
}

type Live = { adapter: ConnectedAdapter; signal: AbortSignal; fail: () => void };

/** 每个安装只监督一个实例。全局的命令去重、事件序号和云端重连仍由 Lease 管理。 */
export class AdapterPool implements ConnectedAdapter {
  private readonly stop = new AbortController();
  private readonly live = new Map<Installation, Live>();
  private tasks?: Promise<void>[];
  private publish!: Publish;

  constructor(
    private readonly grants: WorkspaceGrant[],
    private readonly installations: Installation[],
    private readonly report: Origin,
  ) {}

  get workspaces() {
    return this.grants.filter((g) => allows(g, g.cwd)).map((g) => g.view);
  }

  async start(publish: Publish) {
    this.publish = publish;
  }

  handoverBlocked(): boolean {
    for (const { adapter, signal } of this.live.values())
      if (!signal.aborted && adapter.handoverBlocked?.()) return true;
    return false;
  }

  async discover() {
    // ready 后才发现。云端重新握手只需 announce，不能再起第二个本机订阅。
    this.tasks ??= this.installations.map((slot) => this.supervise(slot));
  }

  private permitted(slot: Installation, scope: Scope) {
    return slot.grants.find(
      ({ view }) =>
        view.installationId === scope.installationId && view.workspaceId === scope.workspaceId,
    );
  }

  private async supervise(slot: Installation) {
    const stop = this.stop.signal;
    let attempts = 0;
    while (!stop.aborted) {
      const failed = new AbortController();
      const fail = () => failed.abort();
      let active: Live | undefined;
      let closed: Promise<void> | undefined;
      // 只缓存失联投影所需的最少字段，不能跨原生连接继续报告可操作或空闲。
      const known = new Map<string, SessionUpdate['session']>();
      let wait = 500;
      try {
        const instance = slot.create(
          fail,
          (frame) => {
            if (active && !active.signal.aborted && this.permitted(slot, frame.target))
              this.report(frame);
          },
          stop,
        );
        if (instance) {
          const { adapter } = instance;
          const signal = AbortSignal.any([
            stop,
            failed.signal,
            ...(instance.signal ? [instance.signal] : []),
          ]);
          active = { adapter, signal, fail };
          // 中止在途原生 RPC，避免撤权卡在首轮发现。
          closed = stopped(signal)
            .then(() => adapter.close())
            .catch(() => {});
          if (signal.aborted) throw new Error('Native unavailable');
          await adapter.start(async (update) => {
            const session = update.session;
            if (signal.aborted || !this.permitted(slot, session)) return;
            const { nativeId, installationId, workspaceId, runtimeId, updatedAt, title } = session;
            if (session.phase === 'unknown' || session.phase === 'error') known.delete(nativeId);
            else
              known.set(nativeId, {
                nativeId,
                installationId,
                workspaceId,
                runtimeId,
                updatedAt,
                title,
                ...(session.directory && { directory: { ...session.directory, origin: false } }),
                phase: 'unknown',
                turnId: null,
                approvals: [],
                incomplete: true,
                capabilities: {
                  ...(session.capabilities?.claude && { claude: 'waiting' as const }),
                  send: false,
                  busySend: 'none',
                  stop: false,
                  approve: false,
                  resume: false,
                },
              });
            await this.publish(update);
          });
          if (!signal.aborted) {
            this.live.set(slot, active);
            await adapter.discover();
            // A stale pipe descriptor can outlive a crashed Desktop. Keep backing off
            // until an actual discovery succeeds, even if discover() signaled failure.
            if (!signal.aborted) {
              slot.available?.();
              attempts = 0;
            }
            await stopped(signal);
          }
        }
      } catch {
        fail();
      } finally {
        this.live.delete(slot);
        if (!stop.aborted && (failed.signal.aborted || active)) {
          slot.unavailable();
          wait = Math.min(30000, 500 * 2 ** Math.min(attempts++, 6));
          for (const session of known.values()) {
            if (stop.aborted) break;
            await this.publish({ session, messages: [] });
          }
        }
        fail();
        await closed;
      }
      if (!stop.aborted) await delay(wait, undefined, { signal: stop }).catch(() => {});
    }
  }

  announce() {
    for (const { adapter, signal, fail } of this.live.values()) {
      if (signal.aborted) continue;
      try {
        adapter.announce();
      } catch {
        fail();
      }
    }
  }

  presence() {
    // 同一设备共享 96 条上限，轮流取各厂商优先级最高的当前观察。
    const groups: RemoteObservation[][] = [];
    for (const [slot, { adapter, signal, fail }] of this.live) {
      if (signal.aborted) continue;
      try {
        groups.push(adapter.presence().filter((o) => this.permitted(slot, o)));
      } catch {
        fail();
      }
    }
    const result: RemoteObservation[] = [];
    for (let i = 0; groups.some((g) => i < g.length); i++) {
      for (const group of groups) {
        if (group[i]) result.push(group[i]);
        if (result.length === OBSERVATION_LIMIT) return result;
      }
    }
    return result;
  }

  async execute(command: DeviceCommand, current = () => true): Promise<DeviceReceipt> {
    const { action, commandId, target } = command;
    const scope = action.kind === 'create' ? action : target;
    const reject = (reason: string): DeviceReceipt => ({ commandId, state: 'rejected', reason });
    if (!scope || (action.kind === 'create') !== (target === null)) return reject('workspace');
    for (const slot of this.installations) {
      const grant = this.permitted(slot, scope);
      if (!grant) continue;
      if (
        !allows(grant, grant.cwd) ||
        (action.kind === 'create' &&
          !supportsCreation(
            { ...grant.view, createAccessModes: creationModes(grant.view.harness) },
            action.access,
          ))
      )
        return reject('workspace');
      const instance = this.live.get(slot);
      if (!instance || instance.signal.aborted) return reject('unavailable');
      // Recheck the deadline before a delayed native launch as well as on entry.
      const deadline = Date.parse(command.expiresAt);
      const valid = () => !instance.signal.aborted && current() && Date.now() < deadline;
      if (!valid()) return reject('expired');
      try {
        return await instance.adapter.execute(command, valid);
      } catch {
        // 原生可能已接收。只对账，不把这条请求再次交给新实例。
        instance.fail();
        return { commandId, state: 'unknown' };
      }
    }
    return reject('workspace');
  }

  async close() {
    this.stop.abort();
    await Promise.allSettled(this.tasks ?? []);
  }
}

/** 旧配对用原快照握手。范围改变只替换原生订阅，设备、桌面桥和顺序日志保持不变。 */
export function registeredAdapter(
  grants: WorkspaceGrant[],
  source: Source,
  journal: Journal,
  media: MediaRelay,
  report: Origin,
  fail: () => void,
  log: (event: string) => void,
  kimiHome?: string,
): ConnectedAdapter {
  let publish: Publish;
  let pool: AdapterPool | undefined;
  let catalog: ProjectCatalog | undefined;
  let offlineEnabled = false;
  let notify: (view: RemoteWorkspace) => void;
  let closing = Promise.resolve();

  function createPool(next: ProjectCatalog) {
    const automatic = next.policy?.mode === 'all';
    const slots: Installation[] = [];
    for (const [harness, group] of next.slots()) {
      if (harness === 'codex') {
        slots.push(
          codexInstallation(
            source,
            group,
            journal,
            media,
            automatic ? (path) => next.resolve(harness, path) : undefined,
            log,
            offlineEnabled,
          ),
        );
      } else if (harness === 'claude-code') {
        slots.push({
          grants: group,
          create: (disconnect, origin) => ({
            adapter: new ClaudeAdapter(
              group,
              journal,
              disconnect,
              automatic ? (path) => next.resolve(harness, path) : undefined,
              log,
              undefined,
              origin,
            ),
          }),
          unavailable: () => log('claude_unavailable'),
        });
      } else if (harness === 'deepseek-harness') {
        slots.push({
          grants: group,
          create: (disconnect, origin) => ({
            adapter: new DshAdapter(
              group,
              journal,
              disconnect,
              automatic ? (path) => next.resolve(harness, path) : undefined,
              log,
              undefined,
              offlineEnabled,
              origin,
            ),
          }),
          unavailable: () => log('dsh_unavailable'),
        });
      } else {
        slots.push({
          grants: group,
          create: (_, origin) => ({
            adapter: new KimiAdapter(
              group,
              journal,
              origin,
              media,
              automatic ? next.kimi(harness, kimiHome) : undefined,
              offlineEnabled,
            ),
          }),
          unavailable: () => log('kimi_unavailable'),
        });
      }
    }
    const created = new AdapterPool(grants, slots, report);
    void created
      .start(async (update) => {
        if (catalog === next && next.permitted(update.session)) await publish(update);
      })
      .catch(fail);
    return created;
  }

  return {
    workspaces: grants.map((g) => g.view),
    async start(send) {
      publish = send;
    },
    configure(policy, announce, dsh = false, claude = false, offline = false) {
      notify = announce;
      if (
        !catalog ||
        catalog.dsh !== dsh ||
        catalog.claude !== claude ||
        offlineEnabled !== offline ||
        JSON.stringify(catalog.policy) !== JSON.stringify(policy)
      ) {
        const next: ProjectCatalog = new ProjectCatalog(
          grants,
          journal,
          policy,
          (view) => {
            if (catalog === next) notify(view);
          },
          dsh,
          claude,
        );
        // close() 同步中止旧池的所有在途命令与回调，等待释放后才打开新连接。
        if (pool) closing = Promise.all([closing, pool.close()]).then(() => undefined);
        if (claude && ![...next.slots()].some(([name]) => name === 'claude-code')) {
          // Scope changes can arrive on an existing connection. Only remove
          // the entries owned by this pairing, never another state directory.
          try {
            journal.pruneClaudeLinks([]);
            removeClaudeHooks(journal.streamId);
          } catch {
            log('claude_cleanup_pending');
          }
        }
        offlineEnabled = offline;
        catalog = next;
        pool = createPool(next);
      }
      if (policy?.mode === 'all') for (const view of catalog.current()) notify(view);
    },
    canShare: (scope) => catalog?.permitted(scope) === true,
    handoverBlocked: () => !pool || pool.handoverBlocked(),
    async discover() {
      const active = pool;
      await closing;
      if (active && active === pool) await active.discover();
    },
    announce: () => pool?.announce(),
    presence: () => pool?.presence() ?? [],
    async execute(command, current) {
      if (!pool) return { commandId: command.commandId, state: 'rejected', reason: 'unavailable' };
      return pool.execute(command, current);
    },
    async close() {
      const active = pool;
      pool = undefined;
      catalog = undefined;
      await Promise.all([closing, active?.close()]);
    },
  };
}
