/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Remote Harness · 设备连接与租约
 * [代码职责]
 *   - 负责 WSS 鉴权、心跳、按序重传和一次命令的接收与终结。
 * [权威文档]
 *   - Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §3.2–4、§4、§6、§7.1、§8.2、§10.3–4、§12.4、§12.18、§12.21、§12.24、§12.29、§12.31
 * [关键不变量]
 *   - ready 前禁止上传正文，连接失效后禁止原生执行。先确认新会话已落库再传创建回执。
 *   - §12.31 原生会话工具双向协商，重传和实时更新执行同一投影。
 *   - 会话图片在消息 ACK 后走独立 HTTP，参见同一文档 §3.6、§6.1。
 *   - 未协商不发活动字段和来源，不执行提醒。证明只送当前在线连接，不落盘或重放。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import {
  canResumeClaude,
  deviceFrameSchema,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  serverFrameSchema,
  type DeviceCommand,
  type DeviceFrame,
  type DeviceReceipt,
  type DiscoveryPolicy,
  type RemoteWorkspace,
  type SessionUpdate,
} from '@agent-chamber/remote-protocol';
import { registeredAdapter, withTransports, type ConnectedAdapter, type Source } from './adapters';
import type { TopicOrigin } from './topic-origin';
import type { CodexTransport } from './codex-rpc';
import type { Scope } from './discovery';
import type { Journal } from './journal';
import type { runDesktop } from './desktop';
import { MediaRelay } from './media-relay';
import { removeClaudeHooks } from './claude/hooks';
import { chamberOrigin } from './origin';
import { openDevice, type DeviceConfig } from './pairing';

export interface RunOptions {
  stateDir?: string;
  /** auto 只查已有 CLI。只有安装明确授权的 discover 和 desktop 模式能托管桌面。 */
  codex?: CodexTransport | 'desktop' | 'auto' | 'discover';
  singleLaunch?: boolean;
  /** 仅供后台在同一事件循环同步判断是否允许退出，禁止缓存判定结果。 */
  onIdleProbe?: (probe: () => boolean) => void;
  /** 安装版只连接独立桥。前台 desktop / singleLaunch 保留原有进程所有权。 */
  desktopClient?: typeof runDesktop;
  /** 交接时桌面可能尚未连接，此时日志还没有 WS 绑定。仍须先询问现有桥能否让位。 */
  resumeDesktop?: boolean;
  signal: AbortSignal;
  log?: (info: { event: string; endpointId: string }) => void;
}

type Exit = 'retry' | 'revoked' | 'unauthorized' | 'closed';
type Log = (event: string) => void;

function deviceUrl(origin: string) {
  const url = new URL('/ws/remote', chamberOrigin(origin));
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url;
}

/** 专用于旧版严格解码器。保留消息和序号，只移除本次协商引入的展示字段。 */
function projectUpdate(
  update: SessionUpdate,
  collaboration = false,
  directory = false,
  sessionTools = false,
): SessionUpdate {
  const hideNative = !sessionTools && !!update.session.capabilities.native;
  const hideDirectory = !directory && !!update.session.directory;
  const hideActivity =
    !collaboration && (update.session.activity || update.messages.some((row) => row.activityKind));
  if (!hideDirectory && !hideActivity && !hideNative) return update;
  const session = { ...update.session };
  if (hideNative) {
    session.capabilities = { ...session.capabilities };
    delete session.capabilities.native;
  }
  if (hideDirectory) delete session.directory;
  if (hideActivity) delete session.activity;
  const messages = !hideActivity
    ? update.messages
    : update.messages.map((row) => {
        if (!row.activityKind) return row;
        const message = { ...row };
        delete message.activityKind;
        return message;
      });
  return { ...update, session, messages };
}

/** 一次 WebSocket 租约只接收本连接的 ACK，避免旧连接清理新消息或执行过期命令。 */
export class Lease {
  private discovery?: DiscoveryPolicy;
  private catalog = new Map<string, RemoteWorkspace>();
  private catalogFrames = 0;
  private presenceEnabled = false;
  private collaborationEnabled = false;
  private directoryEnabled = false;
  private sessionToolsEnabled = false;
  private offlineEnabled = false;
  private originsInFlight = 0;
  private ready = false;
  private ended = false;
  private sent = 0;
  private confirmed = 0;
  private pending = new Set<number>();
  // 服务端同一队列容纳 4 个最大帧、128 条。预留一个帧给回执和心跳。
  private receiptsInFlight = 0;
  private awaitingPong = false;
  private receipts = new Map<string, { seq: number; receipt: DeviceReceipt }>();
  private socket!: WebSocket;
  private lastReply = Date.now();
  private lastCommand = Date.now();

  /** 只在原站连接健康、最近命令已沉淀且所有本地交付都排空时允许换代。 */
  canRestart() {
    return (
      this.current() &&
      Date.now() - this.lastCommand >= 30000 &&
      !this.commands.size &&
      !this.pending.size &&
      !this.receipts.size &&
      !this.catalog.size &&
      !this.awaitingPong &&
      !this.originsInFlight &&
      !this.receiptsInFlight &&
      !this.catalogFrames &&
      !this.socket.bufferedAmount &&
      this.media.idle &&
      !this.journal.next(this.confirmed)
    );
  }

  constructor(
    private readonly adapter: ConnectedAdapter,
    private readonly journal: Journal,
    private readonly signal: AbortSignal,
    private readonly log: Log,
    private readonly fail: () => void,
    private readonly commands: Map<string, Promise<void>>,
    private readonly media: MediaRelay,
  ) {}

  private current = () =>
    this.ready &&
    !this.ended &&
    !this.signal.aborted &&
    this.socket.readyState === WebSocket.OPEN &&
    Date.now() - this.lastReply < 45000;

  private send(frame: DeviceFrame) {
    this.socket.send(JSON.stringify(deviceFrameSchema.parse(frame)));
  }

  private allowed = (scope: Scope) =>
    this.adapter.canShare?.(scope) ??
    this.adapter.workspaces.some(
      (w) => w.installationId === scope.installationId && w.workspaceId === scope.workspaceId,
    );

  /** v1 升级前的旧回执没有归属。范围受限时不能靠猜测其来源补发。 */
  private replayable(receipt: DeviceReceipt) {
    const scope = this.journal.commandScope(receipt.commandId) ?? receipt.created;
    if (scope) return this.allowed(scope);
    return (
      !this.discovery ||
      (this.adapter.workspaces.length > 0 &&
        !this.discovery.excludedHarnesses.length &&
        !this.discovery.excludedProjects.length &&
        this.adapter.workspaces.every(this.allowed))
    );
  }

  private register = (view: RemoteWorkspace) => {
    if (this.ended || this.discovery?.mode !== 'all') return;
    this.catalog.set(view.workspaceId, view);
    // Kimi 项目可以尚无会话；即使没有 update 也要报目录，供网页新建使用。
    if (this.current() && this.catalog.size === 1)
      queueMicrotask(() => {
        try {
          this.pump();
        } catch {
          this.socket.terminate();
        }
      });
  };

  /** 来源证明只在产生时尝试一次。无租约、未发完先前状态或连接背压时直接放弃。 */
  origin(frame: TopicOrigin) {
    if (
      !this.collaborationEnabled ||
      !this.current() ||
      this.catalog.size ||
      !this.allowed(frame.target) ||
      this.journal.full ||
      this.sent !== this.journal.highWater ||
      this.originsInFlight >= 8
    )
      return;
    try {
      this.send(frame);
      if (++this.originsInFlight >= 8) this.ping();
    } catch {
      // 不因云端通道失效而切断本机的原生订阅。
      this.socket.terminate();
    }
  }

  /** 协商前产生的投影仍以兼容的 v1 结构进入持久队列。 */
  projection(update: SessionUpdate) {
    const projected = projectUpdate(
      update,
      this.collaborationEnabled,
      this.directoryEnabled,
      this.sessionToolsEnabled,
    );
    const { session } = projected;
    // Legacy Claude histories permit a manual resume but do not promise a pinned second send.
    if (
      this.offlineEnabled &&
      canResumeClaude(session) &&
      !session.activity &&
      !projected.turnOutcomes?.length
    )
      return {
        ...projected,
        session: {
          ...session,
          capabilities: { ...session.capabilities, offline: 'history' as const },
        },
      };
    return projected;
  }

  // v1 没有回执 ACK。服务端串行消费，pong 证明此前的回执已离开接收队列。
  // 同一时刻最多一个 ping，防止普通心跳的 pong 错误放行下一批。
  private ping() {
    if (this.awaitingPong) return;
    this.awaitingPong = true;
    const through = this.journal.highWater;
    // WS is ordered. Never vouch for a sample while earlier facts are waiting to be sent.
    const presence =
      this.presenceEnabled &&
      !this.catalog.size &&
      through > 0 &&
      through === this.sent &&
      !this.journal.full
        ? {
            streamId: this.journal.streamId,
            through,
            observations: this.adapter.presence().filter(this.allowed),
          }
        : undefined;
    this.send({ type: 'ping', ...(presence && { presence }) });
  }

  /** 按序发送，限制在途数量。补传高水位之前的事实已确认后才发送对应回执。 */
  pump() {
    if (!this.current()) return;
    // 目录与事实共用有序通道，无目录 ACK。每两批先等 pong，避免压满网关接收队列。
    while (this.catalog.size) {
      if (this.catalogFrames >= 2) {
        this.ping();
        return;
      }
      const workspaces = [];
      for (const [id, view] of this.catalog) {
        this.catalog.delete(id);
        if (this.allowed(view)) workspaces.push(view);
        if (workspaces.length === 128) break;
      }
      if (workspaces.length) {
        this.socket.send(JSON.stringify(deviceFrameSchema.parse({ type: 'catalog', workspaces })));
        this.catalogFrames++;
      }
    }
    while (this.pending.size < 3) {
      const next = this.journal.next(this.sent);
      if (!next) break;
      if (this.sent === 0) this.confirmed = next.seq - 1;
      this.sent = next.seq;
      this.pending.add(next.seq);
      // 当前授权必须先于任何历史重传生效；skip 只携带序号，仍等原流 ACK 才释放。
      const queued = JSON.parse(next.text) as Extract<DeviceFrame, { type: 'update' }>;
      const { session } = queued.update;
      // A queued local snapshot cannot be replayed as a live native session to an older server.
      if (this.allowed(session) && (this.offlineEnabled || !session.capabilities?.offline)) {
        // A retry may cross a downgrade. Check each extension against this lease.
        const update = projectUpdate(
          queued.update,
          this.collaborationEnabled,
          this.directoryEnabled,
          this.sessionToolsEnabled,
        );
        this.socket.send(
          update === queued.update ? next.text : JSON.stringify({ ...queued, update }),
        );
      } else if (this.discovery) {
        this.send({ type: 'skip', streamId: this.journal.streamId, seq: next.seq });
      } else {
        // 老网关不认识 skip，暂停且保留未确认记录。
        this.log('workspace_changed');
        this.socket.terminate();
        return;
      }
    }
    if (!this.sent) this.confirmed = this.journal.highWater;
    if (this.awaitingPong) return;
    for (const [id, { seq, receipt }] of this.receipts) {
      if (this.confirmed < seq) continue;
      this.receipts.delete(id);
      if (!this.replayable(receipt)) continue;
      const { resumedRuntimeId, ...legacy } = receipt;
      this.send({
        type: 'receipt',
        receipt: resumedRuntimeId && !this.offlineEnabled ? legacy : receipt,
      });
      // 32 条最大合法回执（含 JSON 转义）和心跳仍小于一个更新帧。
      if (++this.receiptsInFlight >= 32) {
        this.ping();
        break;
      }
    }
  }

  receipt(receipt: DeviceReceipt, afterUpdate = false) {
    this.receipts.set(receipt.commandId, {
      seq: receipt.created || afterUpdate ? this.journal.highWater : 0,
      receipt,
    });
    this.pump();
  }

  private async command(
    command: DeviceCommand,
    deliver: (receipt: DeviceReceipt, afterUpdate?: boolean) => void,
  ) {
    const { commandId } = command;
    const scope = command.action.kind === 'create' ? command.action : command.target;
    const known = this.journal.claim(commandId, scope ?? undefined);
    if (!scope || !this.allowed(scope)) {
      // Do not turn a rejected request into a new execution if the user later restores access.
      const receipt: DeviceReceipt = { commandId, state: 'rejected', reason: 'workspace' };
      if (!known) this.journal.finish(receipt);
      if (this.current()) this.send({ type: 'receipt', receipt });
      return;
    }
    // 打开、翻页或设置生效的回执到达时，网页应能回读已提交的快照。
    const nativeWrite = command.action.kind === 'rename' || command.action.kind === 'goal';
    const waitForSnapshot =
      nativeWrite || command.action.kind === 'open' || command.action.kind === 'settings';
    if (known) {
      deliver(known, waitForSnapshot && known.state === 'applied');
      return;
    }
    const result: DeviceReceipt =
      (command.notification && !this.collaborationEnabled) ||
      (nativeWrite && !this.sessionToolsEnabled)
        ? { commandId, state: 'rejected', reason: 'unsupported' }
        : this.journal.full
          ? { commandId, state: 'rejected', reason: 'outbox_full' }
          : await this.adapter.execute(command, this.current);
    this.journal.finish(result);
    deliver(result, waitForSnapshot && result.state === 'applied');
  }

  connect(
    config: DeviceConfig,
    ready: () => void,
    deliver: (receipt: DeviceReceipt, afterUpdate?: boolean) => void,
  ): Promise<Exit> {
    if (this.signal.aborted) return Promise.resolve('closed');
    this.socket = new WebSocket(deviceUrl(config.server), {
      headers: {
        Authorization: 'Bearer ' + config.token,
        'X-Chamber-Presence': '1',
        'X-Chamber-Collaboration': '1',
        'X-Chamber-Directory': '1',
        'X-Chamber-Session-Tools': '1',
        'X-Chamber-Creation': '1',
        'X-Chamber-Discovery': '1',
        'X-Chamber-DSH': '1',
        'X-Chamber-Claude': '1',
        'X-Chamber-Offline': '1',
      },
      handshakeTimeout: 10000,
      perMessageDeflate: false,
      maxPayload: MAX_FRAME_BYTES,
    });
    const socket = this.socket;
    return new Promise((resolve) => {
      const end = (status: Exit) => {
        if (this.ended) return;
        this.ended = true;
        this.media.offline();
        this.signal.removeEventListener('abort', abort);
        clearInterval(heartbeat);
        socket.terminate();
        resolve(status);
      };
      const abort = () => end('closed');
      const heartbeat = setInterval(() => {
        if (!this.current()) return end('retry');
        this.ping();
      }, 15000);
      this.signal.addEventListener('abort', abort, { once: true });
      socket.on('unexpected-response', (_request, response) => {
        response.resume();
        end(response.statusCode === 401 || response.statusCode === 403 ? 'unauthorized' : 'retry');
      });
      socket.on('error', () => end('retry'));
      socket.on('close', (code) => end(code === 4401 ? 'revoked' : 'retry'));
      socket.once('open', () => {
        if (!this.ended)
          this.send({
            type: 'hello',
            version: PROTOCOL_VERSION,
            workspaces: [...this.adapter.workspaces],
          });
      });
      socket.on('message', (data, binary) => {
        if (this.ended || this.signal.aborted || socket.readyState !== WebSocket.OPEN) return;
        try {
          if (binary) return end('retry');
          const frame = serverFrameSchema.parse(JSON.parse(data.toString()));
          if (frame.type === 'revoked') return end('revoked');
          if (frame.type === 'ready' && !this.ready) {
            if (!frame.discovery && !this.adapter.workspaces.length) return end('retry');
            this.discovery = frame.discovery;
            this.directoryEnabled = frame.directory === true;
            this.sessionToolsEnabled = frame.sessionTools === true;
            this.offlineEnabled = frame.offline === true;
            this.adapter.configure?.(
              this.discovery,
              this.register,
              frame.dsh,
              frame.claude,
              frame.offline,
            );
            this.presenceEnabled = frame.presence === true;
            this.collaborationEnabled = frame.collaboration === true;
            this.ready = true;
            this.media.online(this.allowed);
            this.lastReply = Date.now();
            if (!this.journal.full) this.adapter.announce();
            for (const item of this.journal.recent()) {
              this.receipts.set(item.commandId, { seq: this.journal.highWater, receipt: item });
            }
            this.pump();
            this.log('ready');
            ready();
            return;
          }
          if (!this.current()) return end('retry');
          this.lastReply = Date.now();
          if (frame.type === 'ack') {
            if (frame.streamId !== this.journal.streamId || frame.seq > this.sent)
              return end('retry');
            if (frame.seq <= this.confirmed) return;
            this.confirmed = frame.seq;
            this.journal.ack(frame.seq);
            this.media.acknowledged(frame.seq);
            for (const seq of this.pending) if (seq <= frame.seq) this.pending.delete(seq);
            this.pump();
            ready();
          } else if (frame.type === 'command') {
            this.lastCommand = Date.now();
            const key = frame.command.commandId;
            // 同时收到的重复帧共用正在执行的请求，避免以 unknown 抢先覆盖真实回执。
            if (this.commands.has(key)) return;
            const job = this.command(frame.command, deliver).catch(this.fail);
            this.commands.set(key, job);
            void job.finally(() => this.commands.delete(key));
          } else if (frame.type === 'pong' && this.awaitingPong) {
            this.awaitingPong = false;
            this.catalogFrames = 0;
            this.receiptsInFlight = 0;
            this.originsInFlight = 0;
            this.pump();
          } else if (frame.type !== 'pong') {
            end('retry');
          }
        } catch {
          end('retry');
        }
      });
    });
  }
}

async function backoff(signal: AbortSignal, attempt: number) {
  if (!signal.aborted)
    await sleep(Math.min(30000, 500 * 2 ** Math.min(6, attempt)), undefined, { signal }).catch(
      (error) => {
        if (!signal.aborted) throw error;
      },
    );
}

/** 云端掉线不切断本机原生订阅，后台只积累已授权事实。原生掉线时更换运行实例并重新对账。 */
export async function runConnector(options: RunOptions): Promise<void> {
  const device = openDevice(options.stateDir);
  let started = false;
  try {
    await withTransports(
      device.config.grants,
      options,
      (signal, source) => {
        started = true;
        return runDevice(device, { ...options, signal }, source);
      },
      undefined,
      device.journal,
    );
  } finally {
    // 桌面启动失败或用户在接入前取消，也要释放独占锁。
    if (!started) device.close(false);
  }
}

/** 远控在本机桌面自然排空前结束，撤权时及时清除本次设备凭据。 */
async function runDevice(
  device: ReturnType<typeof openDevice>,
  options: RunOptions,
  source: Source,
) {
  const { config, journal } = device;
  const log = (event: string) => {
    // 正常交接时撤销本代订阅，不把这次本地主动断开报告为 Harness 故障。
    if (options.signal.aborted && event.endsWith('_unavailable')) return;
    options.log?.({ event, endpointId: config.endpointId });
  };
  let revoked = false;
  let attempts = 0;
  try {
    while (!options.signal.aborted) {
      const native = new AbortController();
      const signal = AbortSignal.any([options.signal, native.signal]);
      const fail = () => native.abort();
      const media = new MediaRelay(config, journal);
      let lease: Lease | undefined;
      const adapter = registeredAdapter(
        config.grants,
        source,
        journal,
        media,
        (frame) => lease?.origin(frame),
        fail,
        log,
        config.discovery?.kimiHome,
      );
      const commands = new Map<string, Promise<void>>();
      let discovered = false;
      options.onIdleProbe?.(
        () =>
          discovered && !signal.aborted && !adapter.handoverBlocked?.() && !!lease?.canRestart(),
      );
      const publish = async (update: SessionUpdate) => {
        if (signal.aborted) return;
        try {
          journal.enqueue(lease?.projection(update) ?? projectUpdate(update));
          media.committed(update, journal.highWater);
          lease?.pump();
        } catch {
          log(journal.full ? 'outbox_full' : 'journal_error');
          fail();
        }
      };
      try {
        await adapter.start(publish);
        while (!signal.aborted) {
          lease = new Lease(adapter, journal, signal, log, fail, commands, media);
          const outcome = await lease.connect(
            config,
            () => {
              attempts = 0;
              if (!journal.full && !signal.aborted)
                void adapter
                  .discover()
                  .then(() => {
                    discovered = true;
                  })
                  .catch(fail);
            },
            (receipt, afterUpdate) => lease?.receipt(receipt, afterUpdate),
          );
          lease = undefined;
          if (outcome === 'revoked' || outcome === 'unauthorized') {
            revoked = outcome === 'revoked';
            log(outcome);
            return;
          }
          if (!signal.aborted) log('disconnected');
          await backoff(signal, attempts++);
        }
      } catch {
        if (!options.signal.aborted) log('codex_unavailable');
      } finally {
        fail();
        await adapter.close();
        await Promise.allSettled(commands.values());
      }
      await backoff(options.signal, attempts++);
    }
  } finally {
    if (revoked) {
      try {
        removeClaudeHooks(journal.streamId);
      } catch {
        log('claude_cleanup_pending');
      }
    }
    device.close(revoked);
  }
}
