/**
 * =============================================================================
 * AGENT-CODE-HOOK | Remote Harness · Codex 离线与在线交接
 * [功能概念] 原生服务未运行时仍能查看当前用户已授权的持久会话。
 * [代码职责] 按安装监督离线目录，现有服务优先，显式接续后重验原线程。
 * [权威文档] Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §12.18、§12.21、§12.24、§12.29
 * [关键不变量] 不用历史记录代答审批、判断在线状态或发言。不改投不同服务、不重放命令。
 * [修改检查]
 *   □ 先读授权、来源绑定及接续合同。
 *   □ 联查 adapters、codex-access、codex-index、codex-rollout 与 codex。
 *   □ 协议变化同步专题。
 *   □ 验证离线读取、跨项目、过期、断线及原生同会话。
 * =============================================================================
 */
import { randomUUID } from 'node:crypto';
import type { DeviceCommand, DeviceReceipt, DeviceSession } from '@agent-chamber/remote-protocol';
import type { ConnectedAdapter } from './adapters';
import { CodexAdapter } from './codex';
import { hasControlSocket, type Peer, type Source } from './codex-access';
import { HistoryError } from './codex-history';
import { CodexIndex, rolloutStamp, type CodexEntry } from './codex-index';
import { readRollout, type OfflinePage } from './codex-rollout';
import type { Publish } from './codex-session';
import type { ResolveProject } from './discovery';
import type { Journal } from './journal';
import type { MediaRelay } from './media-relay';
import { allows, type WorkspaceGrant } from './pairing';
import type { TopicOrigin } from './topic-origin';
import { sessionDirectory } from './session-directory';

type Opened = {
  entry: CodexEntry;
  grant: WorkspaceGrant;
  session: DeviceSession;
  version?: string;
  page?: OfflinePage;
};
type Connect = (peer: Peer, disconnected: () => void) => CodexAdapter;

function transport(peer: Peer) {
  return 'proxy' in peer.codex ? 'codexProxy' : 'codexWebSocket';
}

/** 未协商离线功能的服务端沿用原监督策略，绝不发送新字段。 */
export function codexInstallation(
  source: Source,
  grants: WorkspaceGrant[],
  journal: Journal,
  media: MediaRelay,
  resolve: ResolveProject | undefined,
  log: (event: string) => void,
  offlineEnabled = false,
) {
  let label: string | undefined;
  return {
    grants,
    create(disconnect: () => void, origin: (event: TopicOrigin) => void, scope: AbortSignal) {
      const connect: Connect = (peer, lost) =>
        new CodexAdapter(peer.codex, grants, journal, lost, media, origin, resolve);
      source.enable?.(scope);
      if (offlineEnabled) {
        return {
          adapter: new OfflineCodexAdapter(
            source,
            grants,
            journal,
            resolve,
            connect,
            disconnect,
            log,
          ),
        };
      }
      const peer = source();
      if (!peer || peer.signal.aborted) return;
      label = transport(peer);
      return { signal: peer.signal, adapter: connect(peer, disconnect) };
    },
    available() {
      if (label) log(label);
    },
    unavailable() {
      source.lost?.();
      log('codex_unavailable');
    },
  };
}

class OfflineCodexAdapter implements ConnectedAdapter {
  private readonly index = new CodexIndex();
  private readonly rows = new Map<string, Opened>();
  private readonly stop = new AbortController();
  private readonly reading = new Set<string>();
  private publish!: Publish;
  private online?: CodexAdapter;
  private pending?: CodexAdapter;
  private polling?: NodeJS.Timeout;
  private scanning = false;
  private starting = false;
  private checked?: { entries: CodexEntry[]; resume: boolean; until: number };

  constructor(
    private readonly source: Source,
    private readonly grants: WorkspaceGrant[],
    private readonly journal: Pick<Journal, 'codexBinding'>,
    private readonly resolve: ResolveProject | undefined,
    private readonly connect: Connect,
    private readonly disconnected: () => void,
    private readonly log: (event: string) => void,
  ) {}

  get workspaces() {
    return this.grants.filter((g) => allows(g, g.cwd)).map((g) => g.view);
  }

  async start(publish: Publish) {
    this.publish = publish;
  }

  presence() {
    return this.online?.presence() ?? [];
  }

  handoverBlocked() {
    return this.starting || this.reading.size > 0 || this.online?.handoverBlocked() === true;
  }

  private profile() {
    const home = this.index.profile();
    const binding = this.journal.codexBinding(home);
    if (
      binding === 'other' ||
      (this.source.external && binding !== 'external') ||
      (!this.source.external && binding === 'external')
    )
      throw new HistoryError();
    return home;
  }

  private resumable() {
    try {
      return !!this.source.resume && this.source.canResume?.() === true;
    } catch {
      return false;
    }
  }

  /** 只有真实握手并完成原生发现，才能取代离线投影。失败的探测不触发其他来源。 */
  private async attach(peer: Peer) {
    if (peer.signal.aborted || this.stop.signal.aborted) return;
    let lost = false;
    const fail = () => {
      lost = true;
      if (this.online === adapter) this.disconnected();
    };
    const adapter = this.connect(peer, fail);
    this.pending = adapter;
    const valid = () => !lost && !peer.signal.aborted && !this.stop.signal.aborted;
    const ended = () => {
      fail();
      void adapter.close();
    };
    peer.signal.addEventListener('abort', ended, { once: true });
    const published = new Set<string>();
    try {
      await adapter.start(async (update) => {
        if (!valid()) return;
        if (!this.online) published.add(update.session.nativeId);
        await this.publish(update);
      });
      if (!valid()) return;
      await adapter.discover();
      if (!valid()) return;
      // 原生目录已权威接管。未被同一实例证实的旧条目不能继续显示可恢复。
      for (const [id, { session }] of this.rows) {
        if (!valid()) return;
        if (!published.has(id)) await this.invalidate(session);
      }
      if (!valid()) return;
      this.online = adapter;
      published.clear();
      this.checked = undefined;
      this.index.clear();
      this.stop.signal.addEventListener(
        'abort',
        () => peer.signal.removeEventListener('abort', ended),
        { once: true },
      );
      this.rows.clear();
      clearInterval(this.polling);
      this.log(transport(peer));
      return adapter;
    } finally {
      this.pending = undefined;
      if (this.online !== adapter) {
        peer.signal.removeEventListener('abort', ended);
        await adapter.close();
        this.source.lost?.();
        // 部分在线状态已发出时必须经过池的失联投影，再建立新一代目录。
        if (published.size && !this.stop.signal.aborted) this.disconnected();
      }
    }
  }

  private invalidate(session: DeviceSession) {
    return this.publish({
      session: {
        ...session,
        phase: 'unknown',
        incomplete: true,
        capabilities: { send: false, stop: false, approve: false, busySend: 'none', resume: false },
      },
      messages: [],
    });
  }

  async discover() {
    if (
      this.online ||
      this.stop.signal.aborted ||
      this.starting ||
      this.scanning ||
      this.reading.size
    )
      return;
    this.scanning = true;
    try {
      try {
        this.source.enable?.(this.stop.signal);
        const peer = this.source();
        if (peer && (!('proxy' in peer.codex) || hasControlSocket(this.profile()))) {
          if (await this.attach(peer)) return;
        }
      } catch {
        // 未安装 CLI、原生未运行或陈旧的控制端点，都不影响独立的只读历史。
      }
      let entries: CodexEntry[] = [];
      try {
        this.profile();
        entries = this.index.scan();
      } catch {
        // 档案消失、索引损坏或来源不符时使旧能力失效。
      }
      const visible = new Set<string>();
      const resume = this.resumable();
      // 相同 DB/WAL 水位复用索引，避免每五秒重复查询全量目录身份。
      // 文件独立变化由低频重验捕获，每次操作仍重新核实。
      if (
        this.checked?.entries === entries &&
        this.checked.resume === resume &&
        Date.now() < this.checked.until
      )
        return;
      const projects = new Map<string, WorkspaceGrant | undefined>();
      for (const entry of entries) {
        if (this.stop.signal.aborted) return;
        if (!projects.has(entry.cwd)) {
          const grant = this.resolve
            ? this.resolve(entry.cwd)
            : this.grants.find((g) => allows(g, entry.cwd));
          projects.set(entry.cwd, grant && allows(grant, entry.cwd) ? grant : undefined);
        }
        const grant = projects.get(entry.cwd);
        if (!grant) continue;
        try {
          rolloutStamp(entry.rollout);
        } catch {
          continue;
        }
        visible.add(entry.id);
        const prior = this.rows.get(entry.id);
        if (
          prior?.grant === grant &&
          prior.entry.rollout === entry.rollout &&
          prior.entry.updatedAt === entry.updatedAt &&
          prior.entry.createdAt === entry.createdAt &&
          prior.entry.title === entry.title
        ) {
          if (prior.version && prior.session.capabilities.resume !== resume) {
            prior.session = {
              ...prior.session,
              capabilities: { ...prior.session.capabilities, resume },
            };
            await this.publish({ session: prior.session, messages: [] });
          }
          continue;
        }
        const session: DeviceSession = {
          installationId: grant.view.installationId,
          workspaceId: grant.view.workspaceId,
          nativeId: entry.id,
          runtimeId: randomUUID(),
          phase: 'unloaded',
          turnId: null,
          title: entry.title,
          directory: sessionDirectory(grant, {
            createdAt: entry.createdAt,
            lastActivityAt: entry.updatedAt,
          }),
          updatedAt: entry.updatedAt,
          approvals: [],
          capabilities: {
            offline: 'catalog',
            send: false,
            busySend: 'none',
            stop: false,
            approve: false,
            resume: false,
          },
        };
        this.rows.set(entry.id, { entry, grant, session });
        await this.publish({ session, messages: [] });
      }
      for (const [id, { session }] of this.rows) {
        if (visible.has(id)) continue;
        this.rows.delete(id);
        await this.invalidate(session);
      }
      this.checked = { entries, resume, until: Date.now() + 60000 };
    } finally {
      this.scanning = false;
      if (!this.polling && !this.stop.signal.aborted && !this.online) {
        this.polling = setInterval(() => void this.discover().catch(this.disconnected), 5000);
      }
    }
  }

  announce() {
    if (this.online) return this.online.announce();
    for (const { grant, entry, session } of this.rows.values()) {
      if (allows(grant, entry.cwd))
        void this.publish({ session, messages: [] }).catch(this.disconnected);
    }
  }

  async execute(
    command: DeviceCommand,
    current: () => boolean = () => true,
  ): Promise<DeviceReceipt> {
    const { commandId, target, action } = command;
    const reject = (reason: string): DeviceReceipt => ({ commandId, state: 'rejected', reason });
    if (this.starting) return reject('busy');
    if (this.online) return this.online.execute(command, current);
    if (action.kind !== 'open' || command.notification || !target) return reject('unavailable');
    const row = this.rows.get(target.nativeId);
    if (
      !row ||
      row.session.runtimeId !== target.runtimeId ||
      row.session.workspaceId !== target.workspaceId ||
      row.session.installationId !== target.installationId
    )
      return reject('stale_target');
    const { entry, grant } = row;
    const valid = () =>
      !this.stop.signal.aborted && current() && Date.parse(command.expiresAt) > Date.now();
    if (!valid()) return reject('expired');
    if (this.scanning || this.reading.has(entry.id) || (action.resume && this.reading.size))
      return reject('busy');
    if (action.historyPage && (action.resume || row.page?.token !== action.historyPage))
      return reject('stale_target');
    this.reading.add(entry.id);
    try {
      const home = this.profile();
      const matches = () =>
        valid() && allows(grant, entry.cwd) && this.profile() === home && this.index.matches(entry);
      if (!matches()) return reject('workspace');
      if (action.resume === true) {
        const resume = this.source.resume;
        if (
          !row.version ||
          !row.session.capabilities.resume ||
          !resume ||
          !this.resumable() ||
          rolloutStamp(entry.rollout) !== row.version
        )
          return reject('stale_target');
        this.starting = true;
        const peer = await resume(home, this.stop.signal, matches);
        if (!peer || !matches() || peer.signal.aborted) return reject('unavailable');
        const adapter = await this.attach({
          ...peer,
          codex: { ...peer.codex, expectedHome: home },
        });
        if (!adapter || !valid() || peer.signal.aborted) return { commandId, state: 'unknown' };
        return await adapter.resumeOffline(command, () => valid() && !peer.signal.aborted);
      }
      const page = await readRollout(
        entry,
        grant,
        valid,
        action.historyPage ? row.page : undefined,
      );
      if (!matches()) return reject('stale_target');
      const session: DeviceSession = {
        ...row.session,
        incomplete: page.incomplete,
        capabilities: {
          ...row.session.capabilities,
          offline: 'history',
          resume: this.resumable(),
          historyPage: page.next?.token,
        },
      };
      await this.publish({ session, messages: page.messages });
      row.version = page.version;
      row.page = page.next;
      row.session = session;
      return { commandId, state: 'applied' };
    } catch (error) {
      if (this.starting) return { commandId, state: 'unknown' };
      return reject(error instanceof HistoryError ? error.reason : 'history_unavailable');
    } finally {
      this.reading.delete(entry.id);
      if (action.resume) this.starting = false;
    }
  }

  async close() {
    this.stop.abort();
    clearInterval(this.polling);
    this.rows.clear();
    await Promise.all([this.pending?.close(), this.online?.close()]);
  }
}
