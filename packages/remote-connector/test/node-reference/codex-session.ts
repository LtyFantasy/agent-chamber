/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Remote Harness · Codex 原生会话投影
 * [代码职责]
 *   - 合并原生快照与订阅事件，分批上报消息、权限、审批和轮次终态。
 * [权威文档]
 *   - Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §3.2–4、§6、§8.2、§12.4–5
 * [关键不变量]
 *   - 权限只取自本次订阅。idle 或停止受理不能证明中断，旧轮完成不得清除新轮或其审批。
 *   - 设置、压缩与附件的合同见同一文档 §3.5–3.6、§9.3、§10.3.5。
 *   - 计划只对应当前轮。来源凭据只从实时工具成功回执提取，绝不写入消息或补传日志。
 * [修改检查]
 *   □ 核对 codex.ts、codex-rpc.ts 和协议，回归 session.test.cjs、connector.test.cjs
 *   □ 行为或合同变化时同步文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */
import {
  accessSchema,
  MAX_FRAME_BYTES,
  turnOutcomeSchema,
  type DeviceSession,
  type NativeGoal,
  type RemoteAccess,
  type RemoteApproval,
  type RemoteControls,
  type RemoteMessage,
  type RemoteTurnOutcome,
  type SessionUpdate,
} from '@agent-chamber/remote-protocol';
import { allows, type WorkspaceGrant } from './pairing';
import type { HistoryBatch, HistoryPosition } from './codex-history';
import type { CodexRpc, NativeRequest } from './codex-rpc';
import { CodexChildren, nativeGoal } from './codex-native';
import { CodexControls } from './codex-controls';
import { topicOrigin } from './codex-collaboration';
import { markActivity, sessionDirectory } from './session-directory';
import { SessionMedia, type MediaRelay, type MediaItem } from './codex-media';

/** 仅投影已识别的原生字段，忽略工具输出、隐藏推理及其余 RPC 数据。 */
interface Item extends MediaItem {
  id: string;
  type: string;
  startedAtMs?: number;
  completedAtMs?: number | null;
  text?: string;
  status?: string;
}
export interface Turn {
  id: string;
  startedAt?: number;
  completedAt?: number;
  status: string;
  items: Item[];
  itemsView?: string;
}
interface ThreadStatus {
  type: string;
  activeFlags?: string[];
}
export interface Thread {
  id: string;
  cwd: string;
  ephemeral?: boolean;
  archived?: boolean;
  parentThreadId?: string;
  source?: unknown;
  name?: string;
  preview?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  createdAt?: number;
  updatedAt: number;
  status: ThreadStatus;
  turns: Turn[];
}
export type Publish = (update: SessionUpdate) => Promise<void>;
type RequestId = string | number;

/** start/resume 返回根级 sandbox，设置通知则使用 threadSettings.sandboxPolicy。 */
export interface NativeSettings {
  sandbox?: { type?: unknown };
  approvalPolicy?: unknown;
  model?: string;
  reasoningEffort?: string | null;
}

/** 原生配置可能含本机路径和自定义档案。只向云端投影已知类别，缺失项不沿用旧值。 */
function nativeAccess({ sandbox, approvalPolicy }: NativeSettings = {}): RemoteAccess {
  const mode = accessSchema.shape.sandbox.safeParse(sandbox?.type);
  const granular = (approvalPolicy as { granular?: Record<string, unknown> })?.granular;
  const isGranular =
    granular &&
    ['sandbox_approval', 'rules', 'mcp_elicitations'].every(
      (key) => typeof granular[key] === 'boolean',
    );
  const approval = accessSchema.shape.approval.safeParse(
    isGranular ? 'granular' : approvalPolicy === 'granular' ? 'unknown' : approvalPolicy,
  );
  return {
    sandbox: mode.success ? mode.data : 'unknown',
    approval: approval.success ? approval.data : 'unknown',
  };
}

function timestamp(ms?: number): string {
  return new Date(ms && Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

export function phase(status: ThreadStatus, pending = false): DeviceSession['phase'] {
  if (status.type === 'active') {
    if (status.activeFlags?.includes('waitingOnUserInput')) return 'input';
    if (pending || status.activeFlags?.includes('waitingOnApproval')) return 'approval';
    return 'active';
  }
  if (status.type === 'notLoaded') return 'unloaded';
  if (status.type === 'idle') return 'idle';
  return status.type === 'systemError' ? 'error' : 'unknown';
}

/** PostgreSQL text 与 jsonb 不接受 NUL 或孤立代理字符。只投影展示文字，不修改原生标识。 */
export function bounded(text: string, limit = 32768): { text: string; truncated?: boolean } {
  const clean = text.replace(/[\u0000\ud800-\udfff]/gu, '\uFFFD');
  if (clean.length <= limit) return { text: clean };
  return { text: clean.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ''), truncated: true };
}

/** Codex 轮次时间是秒。缺失时不把附着、补页或收到事件的时间当作启动时间。 */
function turnActivity(turn: Turn): NonNullable<DeviceSession['activity']> {
  const seconds = turn.startedAt;
  const startedAt =
    typeof seconds === 'number' && seconds > 0 && seconds < 253402300800
      ? new Date(seconds * 1000).toISOString()
      : undefined;
  return { turnId: turn.id, ...(startedAt && { startedAt }) };
}

/** 只投影明确的计划步骤，原生 explanation、调用参数和私有推理不进入活动摘要。 */
function planSteps(raw: unknown) {
  const steps: NonNullable<NonNullable<DeviceSession['activity']>['steps']> = [];
  if (!Array.isArray(raw)) return steps;
  for (const entry of raw.slice(0, 20)) {
    if (!entry || typeof entry.step !== 'string' || !entry.step.trim()) continue;
    const { status } = entry;
    if (status !== 'pending' && status !== 'inProgress' && status !== 'completed') continue;
    steps.push({ step: bounded(entry.step.trim(), 256).text, status });
  }
  return steps;
}

function message(
  item: Item,
  turnId: string,
  ms: number,
  streaming = false,
): RemoteMessage | undefined {
  if (!item?.id || typeof item.id !== 'string') return;
  let text: string, role: RemoteMessage['role'];
  switch (item.type) {
    case 'userMessage':
      role = 'user';
      text = (item.content ?? [])
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
      break;
    case 'agentMessage':
      role = 'assistant';
      text = item.text ?? '';
      break;
    case 'imageGeneration':
      role = 'assistant';
      text = '';
      break;
    case 'plan':
      role = 'system';
      text = item.text ?? '';
      break;
    case 'commandExecution':
    case 'fileChange':
    case 'mcpToolCall': {
      role = 'tool';
      const label =
        item.type === 'commandExecution'
          ? 'Command'
          : item.type === 'fileChange'
            ? 'File change'
            : 'MCP tool';
      // 保留人类工作台的类别与状态格式，不透传工具名、命令、路径、返回值或自由文本。
      const status = item.status;
      text =
        label +
        ' · ' +
        (status && ['inProgress', 'completed', 'failed', 'declined', 'interrupted'].includes(status)
          ? status
          : 'unknown');
      break;
    }
    default:
      return;
  }
  if (
    !text &&
    !streaming &&
    item.type !== 'imageGeneration' &&
    !item.content?.some((part) => part.type === 'image' || part.type === 'localImage')
  )
    return;
  const failed = item.status === 'declined' || item.status === 'failed';
  return {
    messageId: item.id,
    turnId,
    role,
    ...(item.type === 'plan' && { activityKind: 'plan' as const }),
    at: timestamp(item.startedAtMs ?? ms),
    status: streaming ? 'streaming' : failed ? 'failed' : 'completed',
    ...bounded(text),
  };
}

function approval(
  id: string,
  p: Record<string, unknown>,
  method: string,
  workspace: WorkspaceGrant,
): RemoteApproval | undefined {
  if (typeof p.turnId !== 'string' || !p.itemId) return;
  const command = method === 'item/commandExecution/requestApproval';
  if (!command && method !== 'item/fileChange/requestApproval') return;
  if (command && ((p.kind && p.kind !== 'command') || !allows(workspace, p.cwd))) return;
  const detail = [p.reason, command ? p.command : p.grantRoot]
    .filter((x) => typeof x === 'string')
    .join('\n');
  // 仅允许对看得清范围的单次操作授予权限，不接受扩权或持久策略。
  const full =
    bounded(detail, 8192).text === detail && Buffer.byteLength(JSON.stringify(detail)) <= 24576;
  const canAccept =
    command &&
    typeof p.command === 'string' &&
    p.command.length > 0 &&
    !p.networkApprovalContext &&
    // 订阅实验通知后，原生命令还可能附带未在网页上展示的文件或网络权限。
    p.additionalPermissions == null &&
    full;
  const decisions: RemoteApproval['decisions'] = canAccept ? ['accept', 'decline'] : ['decline'];
  const offered = p.availableDecisions;
  // Some native prompts only offer cancel, which also stops the turn. Never
  // synthesize it for older clients or translate a decline into a cancel.
  if (Array.isArray(offered) && offered.includes('cancel')) decisions.push('cancel');
  const allowed =
    offered == null
      ? decisions
      : decisions.filter((decision) => Array.isArray(offered) && offered.includes(decision));
  if (!allowed.length) return;
  return {
    requestId: id,
    turnId: p.turnId,
    title: command ? 'Codex · Command' : 'Codex · File change',
    detail: full ? detail : bounded(detail, 4000).text + '…',
    decisions: allowed,
  };
}

function requestKey(id: RequestId): string {
  return typeof id === 'number' ? 'n:' + id : 's:' + id;
}

/** 老版本的 item-N 只在所属轮次内唯一，旧轮可能晚于下一轮结束。 */
function streamKey(turnId: string, itemId: string) {
  return turnId + '\0' + itemId;
}

/** 增量以原生 itemId 覆盖；未确认完整历史时保留 incomplete，绝不猜测中断时遗漏的字。 */
export class CodexSession {
  readonly state: DeviceSession;
  readonly controls: CodexControls;
  readonly media?: SessionMedia;
  attached = false;
  /** 原生阶段的本地身份。idle → active → idle 不得复用之前的采样或正在校验的空闲提醒。 */
  private phaseSnapshot?: Pick<DeviceSession, 'phase' | 'turnId'>;
  get phaseIdentity() {
    return this.phaseSnapshot;
  }
  /** 只保留本次附着的本地续点。实时事件先于翻页到达时，历史不能覆盖新正文。 */
  history?: HistoryPosition;
  private readonly observed = new Set<string>();
  private historyBefore = Infinity;
  private access = nativeAccess();
  private children = new CodexChildren();
  private goal?: NativeGoal;
  private goalSequence = 0;
  private rename = false;
  private goalsEnabled = false;

  /** Never overwrite a newer native notification with an in-flight read. */
  async readGoal(rpc: CodexRpc, reconcile = true): Promise<boolean> {
    const sequence = this.goalSequence;
    const threadId = this.state.nativeId;
    try {
      const value = await rpc.read<{ goal: unknown }>('thread/goal/get', { threadId });
      if (!this.attached) return false;
      // A notification can be delivered between a mutation response and its readback.
      // Compare a fresh read once. Never repeat the mutation.
      if (sequence !== this.goalSequence) return reconcile && this.readGoal(rpc, false);
      this.goal = nativeGoal(threadId, value?.goal);
      this.announce();
      return value?.goal === null || !!this.goal;
    } catch {
      if (this.attached && this.goal && sequence === this.goalSequence) {
        this.goal = undefined;
        this.announce();
      }
      return false;
    }
  }

  async nativeTools(rpc: CodexRpc) {
    if (!this.attached || !rpc.sessionNative) return;
    this.rename = true;
    this.goalsEnabled = true;
    if (!(await this.readGoal(rpc)) && this.attached) this.announce();
  }

  childTurn(id: string, turnId: string, running: boolean) {
    if (
      this.attached &&
      this.state.turnId &&
      allows(this.grant, this.grant.cwd) &&
      this.children.lifecycle(id, turnId, running)
    )
      this.announce();
  }

  disableRename() {
    this.rename = false;
    this.announce();
  }
  // 同一原生订阅内，快照与实时通知可能携带相同终态。只记录已证实的 ID。
  private readonly completed = new Set<string>();
  private pending = new Map<string, { id: RequestId; approval: RemoteApproval }>();
  private streams = new Map<string, RemoteMessage>();
  private dirty = new Set<string>();
  private timer?: NodeJS.Timeout;
  private buffered?: NativeRequest[];
  private ordinals = new Map<string, Map<string, number>>();

  constructor(
    readonly grant: WorkspaceGrant,
    runtimeId: string,
    thread: Thread,
    private readonly publish: Publish,
    private readonly failed: () => void,
    private readonly legacyItemIds = false,
    supported = false,
    models: NonNullable<RemoteControls['models']> = [],
    relay?: MediaRelay,
    reader?: Pick<CodexRpc, 'read'>,
    usageCache?: ConstructorParameters<typeof CodexControls>[3],
  ) {
    this.state = {
      installationId: grant.view.installationId,
      workspaceId: grant.view.workspaceId,
      nativeId: thread.id,
      runtimeId,
      title: '',
      phase: 'unknown',
      turnId: null,
      updatedAt: timestamp(),
      approvals: [],
      capabilities: {
        access: this.access,
        send: false,
        busySend: 'none',
        stop: false,
        approve: false,
        resume: true,
      },
    };
    this.controls = new CodexControls(supported, models, () => this.announce(), usageCache);
    if (relay) {
      this.media = new SessionMedia(
        grant,
        {
          nativeId: thread.id,
          workspaceId: grant.view.workspaceId,
          installationId: grant.view.installationId,
          runtimeId,
        },
        relay,
        (item) => this.send([item], [], true),
        reader,
      );
    }
    this.refresh(thread);
  }

  refresh(thread: Thread) {
    const s = this.state;
    if (!this.attached) this.controls.history(thread);
    s.title = bounded(thread.name || thread.preview || 'Codex', 512).text;
    const previous = s.directory;
    s.directory = sessionDirectory(this.grant, {
      createdAt: thread.createdAt ? thread.createdAt * 1000 : previous?.createdAt,
      lastActivityAt: thread.updatedAt * 1000,
    });
    s.directory = markActivity(s.directory, previous?.lastActivityAt);
    s.updatedAt = timestamp(thread.updatedAt * 1000);
    s.phase = phase(thread.status, this.pending.size > 0);
    const last = thread.turns.at(-1);
    s.turnId =
      thread.status.type === 'active' &&
      last?.status === 'inProgress' &&
      !this.completed.has(last.id)
        ? last.id
        : null;
    if (!s.turnId) this.pending.clear();
    if (this.attached && last && last.id === s.turnId) s.activity = turnActivity(last);
    this.updateActions();
  }

  private updateActions() {
    const s = this.state;
    if (s.directory && s.directory.origin !== this.attached)
      s.directory = { ...s.directory, origin: this.attached };
    if (this.phaseSnapshot?.phase !== s.phase || this.phaseSnapshot.turnId !== s.turnId)
      this.phaseSnapshot = { phase: s.phase, turnId: s.turnId };
    this.children.reset(this.attached ? s.turnId : null);
    if (s.activity && (!this.attached || s.activity.turnId !== s.turnId)) delete s.activity;
    for (const [key, request] of this.pending) {
      if (request.approval.turnId !== s.turnId) this.pending.delete(key);
    }
    s.approvals = [...this.pending.values()].slice(0, 16).map((r) => r.approval);
    const send =
      this.attached &&
      !this.controls.running &&
      (s.phase === 'idle' || (s.phase === 'active' && !!s.turnId));
    const subagents = this.children.snapshot();
    s.capabilities = {
      ...(this.attached &&
        (this.rename || this.goal || subagents) && {
          native: {
            ...(this.rename && { rename: true as const }),
            ...(this.goal && { goal: this.goal }),
            ...(subagents && { subagents }),
          },
        }),
      access: this.access,
      controls: this.controls.snapshot(this.attached),
      ...(this.attached && this.media ? { media: { images: true, files: true, fetch: true } } : {}),
      send,
      busySend: send ? 'steer' : 'none',
      ...(this.attached && this.history && { historyPage: this.history.token }),
      stop: this.attached && !!s.turnId,
      approve: this.attached && s.approvals.length > 0,
      resume: true,
    };
  }

  /** 0.159.2 历史使用 item-N，实时却是 UUID。用同轮同角色出现次序统一二者。 */
  private normalize(item: RemoteMessage, kind?: string) {
    if (!this.legacyItemIds || !item.turnId) return item;
    // 新增的 MCP 类别不能挤占旧版 command/file 工具序号，避免补页覆盖历史消息。
    const prefix = item.turnId + ':' + (kind === 'mcpToolCall' ? 'mcp' : item.role);
    let keys = this.ordinals.get(prefix);
    if (!keys) {
      keys = new Map<string, number>();
      this.ordinals.set(prefix, keys);
    }
    if (!keys.has(item.messageId)) keys.set(item.messageId, keys.size + 1);
    return { ...item, messageId: prefix + ':' + keys.get(item.messageId) };
  }

  private send(messages: RemoteMessage[], outcomes: RemoteTurnOutcome[] = [], normalized = false) {
    this.updateActions();
    const session = { ...this.state };
    // 预留 WSS 信封、数组字段和分隔符。正文与轮次终态各自限 200，共用同一字节预算。
    const base = Buffer.byteLength(JSON.stringify(session)) + 512;
    let update: SessionUpdate = { session, messages: [] };
    let bytes = base;
    const flush = () => {
      void this.publish(update).catch(this.failed);
      update = { session, messages: [] };
      bytes = base;
    };
    for (const source of messages) {
      let item = normalized ? source : this.normalize(source);
      let size = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (base + size > MAX_FRAME_BYTES) {
        // 同时挂起多条审批时，单个控制字符经 JSON 转义可占 6 字节。
        const overhead =
          Buffer.byteLength(JSON.stringify({ ...item, text: '', truncated: true })) + 1;
        const limit = Math.max(0, Math.floor((MAX_FRAME_BYTES - base - overhead) / 6));
        item = { ...item, ...bounded(item.text, limit) };
        size = Buffer.byteLength(JSON.stringify(item)) + 1;
      }
      if (bytes + size > MAX_FRAME_BYTES || update.messages.length >= 200) flush();
      update.messages.push(item);
      bytes += size;
    }
    for (const outcome of outcomes) {
      const size = Buffer.byteLength(JSON.stringify(outcome)) + 1;
      if (bytes + size > MAX_FRAME_BYTES || update.turnOutcomes?.length === 200) flush();
      (update.turnOutcomes ??= []).push(outcome);
      bytes += size;
    }
    flush();
  }

  private outcome(turn: Turn): RemoteTurnOutcome | undefined {
    if (this.completed.has(turn.id)) return;
    const parsed = turnOutcomeSchema.safeParse({ turnId: turn.id, status: turn.status });
    if (!parsed.success) return;
    this.completed.add(turn.id);
    return parsed.data;
  }

  announce() {
    this.send([]);
  }

  beginAttach() {
    this.buffered = [];
  }

  /** 订阅建立到快照返回之间的原生请求不能丢失，特别是晚加入时重发的审批。 */
  attach(thread: Thread, settings?: NativeSettings, page?: HistoryBatch) {
    this.history = page?.next;
    this.historyBefore = Infinity;
    this.observed.clear();
    // 条目页和通知没有公共增量偏移。快照中已包含的活动正文优先，终态仍由 completed 覆盖。
    const buffered = new Set<string>();
    if (page)
      for (const { method, params } of this.buffered ?? []) {
        if (method === 'item/agentMessage/delta' && typeof params.itemId === 'string')
          buffered.add(params.itemId);
      }
    this.attached = true;
    this.access = nativeAccess(settings);
    this.controls.history(thread);
    if (settings?.model || settings?.reasoningEffort) this.controls.settings(settings);
    if (page && thread.status.type === 'idle') this.controls.restoreUsage();
    this.refresh(thread);
    const latest = thread.turns.at(-1);
    if (latest && latest.id === this.state.turnId)
      for (const item of latest.items) this.children.record(thread.id, item, true);
    const history: RemoteMessage[] = [];
    const outcomes: RemoteTurnOutcome[] = [];
    for (const turn of thread.turns) {
      const outcome = this.outcome(turn);
      if (outcome) outcomes.push(outcome);
      // 原生中断后可能只保留用户消息。云端继续保留此前收到的增量。
      if ((turn.itemsView && turn.itemsView !== 'full') || turn.status === 'interrupted')
        this.state.incomplete = true;
      for (const item of turn.items) {
        const streaming =
          turn.status === 'inProgress' &&
          item.type === 'agentMessage' &&
          (item.completedAtMs === null ||
            (item.completedAtMs === undefined && item === turn.items.at(-1)));
        const runningTool =
          turn.id === this.state.turnId &&
          item.status === 'inProgress' &&
          ['commandExecution', 'fileChange', 'mcpToolCall'].includes(item.type);
        const m = message(
          item,
          turn.id,
          (turn.startedAt ?? thread.updatedAt) * 1000,
          streaming || runningTool,
        );
        if (m && streaming && buffered.has(item.id)) {
          // 快照与增量可能重叠，不猜文本边界。以缓冲增量及随后到达的完整正文为准。
          this.state.incomplete = true;
          continue;
        }
        if (m && streaming) this.streams.set(streamKey(turn.id, item.id), m);
        if (m) history.push(this.project(m, item));
      }
    }
    if (this.state.turnId && !this.streams.size) this.state.incomplete = true;
    this.send(page ? this.orderedHistory(history) : history, outcomes, true);
    for (const key of this.ordinals.keys()) {
      if (!this.state.turnId || !key.startsWith(this.state.turnId + ':')) this.ordinals.delete(key);
    }
    this.finishAttach();
  }

  /** 历史的先后取原生列表顺序。工具可并发或缺少时间，不能让补页落到云端游标之后。
   * 仅在必要时给入库帧附加排序键。实时增量、媒体收据和用户可见的 at 都不覆盖。 */
  private orderedHistory(messages: RemoteMessage[]): SessionUpdate['messages'] {
    const rows: SessionUpdate['messages'] = [...messages];
    for (let i = rows.length - 1; i >= 0; i--) {
      const time = Date.parse(rows[i].at);
      this.historyBefore = Math.min(time, this.historyBefore - 1);
      if (time !== this.historyBefore)
        rows[i] = { ...rows[i], historyOrderAt: new Date(this.historyBefore).toISOString() };
    }
    return rows;
  }

  /** 旧页不得重设当前轮次、模型、权限、审批或流式缓冲。用最新状态一起提交。 */
  prepend(page: HistoryBatch) {
    const messages: RemoteMessage[] = [];
    const outcomes: RemoteTurnOutcome[] = [];
    for (const turn of page.turns) {
      const outcome = this.outcome(turn);
      if (outcome) outcomes.push(outcome);
      for (const item of turn.items) {
        if (this.observed.has(item.id)) continue;
        const m = message(item, turn.id, (turn.startedAt ?? 0) * 1000);
        if (m) messages.push(this.project(m, item));
      }
    }
    this.history = page.next;
    if (!this.history) this.observed.clear();
    this.send(this.orderedHistory(messages), outcomes, true);
  }

  finishAttach() {
    const events = this.buffered ?? [];
    this.buffered = undefined;
    for (const event of events) this.event(event);
  }

  /** 先统一旧 CLI 的 item ID，再派生跨重连稳定的媒体标识。 */
  private project(source: RemoteMessage, item: Item) {
    if (this.history) this.observed.add(source.messageId);
    const normalized = this.normalize(source, item.type);
    return this.media?.project(normalized, item) ?? normalized;
  }

  decide(key: string, decision: RemoteApproval['decisions'][number]): RequestId | undefined {
    const request = this.pending.get(key);
    if (!request || !request.approval.decisions.includes(decision)) return;
    this.pending.delete(key);
    this.announce();
    return request.id;
  }

  private flushStreams() {
    if (!this.dirty.size) return;
    const messages = [...this.dirty].map((key) => this.streams.get(key)!);
    this.dirty.clear();
    this.send(messages);
  }

  private finishStreams({ turnId, status }: RemoteTurnOutcome) {
    const messages: RemoteMessage[] = [];
    for (const [key, m] of this.streams) {
      if (m.turnId !== turnId) continue;
      messages.push({ ...m, status });
      this.dirty.delete(key);
      this.streams.delete(key);
    }
    return messages;
  }

  event(event: NativeRequest) {
    if (this.buffered) {
      this.buffered.push(event);
      return;
    }
    if (!this.attached) return;
    const { id, method, params: p } = event;
    const s = this.state;
    if (!allows(this.grant, this.grant.cwd)) {
      this.close();
      return;
    }
    if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
      if (!this.goalsEnabled) return;
      if (p.threadId !== s.nativeId) return;
      this.goalSequence++;
      this.goal = method === 'thread/goal/updated' ? nativeGoal(s.nativeId, p.goal) : undefined;
    } else if (method === 'thread/settings/updated') {
      const settings = p.threadSettings as {
        cwd?: string;
        sandboxPolicy?: NativeSettings['sandbox'];
        approvalPolicy?: unknown;
        model?: string;
        effort?: string | null;
      };
      if (!allows(this.grant, settings?.cwd)) {
        this.close();
      } else {
        this.access = nativeAccess({
          sandbox: settings.sandboxPolicy,
          approvalPolicy: settings.approvalPolicy,
        });
        this.controls.settings({ model: settings.model, reasoningEffort: settings.effort });
      }
    } else if (method === 'thread/tokenUsage/updated') {
      if (!this.controls.tokens(p.turnId, p.tokenUsage)) return;
    } else if (method === 'thread/status/changed') {
      const status = p.status as ThreadStatus;
      s.phase = phase(status, this.pending.size > 0);
      if (status.type !== 'active') {
        s.turnId = null;
        this.pending.clear();
      }
      if (status.type === 'notLoaded') this.close();
    } else if (method === 'turn/started') {
      const turn = p.turn as Turn;
      if (this.completed.has(turn.id) || turn.id === s.turnId) return;
      s.turnId = turn.id;
      s.directory = markActivity(s.directory, turn.startedAt && turn.startedAt * 1000);
      s.activity = turnActivity(turn);
      s.phase = 'active';
      this.controls.turnStarted(turn.id);
    } else if (method === 'turn/completed') {
      const turn = p.turn as Turn;
      const outcome = this.outcome(turn);
      if (!outcome) return;
      s.directory = markActivity(s.directory, turn.completedAt && turn.completedAt * 1000);
      // idle、下一轮或 item/completed 都可能先到。只结束本轮，独立发送终态证据。
      if (s.turnId === outcome.turnId) {
        s.phase = 'idle';
        s.turnId = null;
        this.pending.clear();
      }
      s.updatedAt = timestamp();
      this.send(this.finishStreams(outcome), [outcome]);
      this.controls.turnCompleted(p.turn as Turn);
      for (const key of this.ordinals.keys()) {
        if (key.slice(0, key.lastIndexOf(':')) === outcome.turnId) this.ordinals.delete(key);
      }
      return;
    } else if (method === 'serverRequest/resolved') {
      if (!this.pending.delete(requestKey(p.requestId as RequestId))) return;
    } else if (method === 'thread/name/updated') {
      if (typeof p.threadName !== 'string') return;
      s.title = bounded(p.threadName, 512).text;
    } else if (
      method === 'thread/closed' ||
      method === 'thread/archived' ||
      method === 'thread/deleted'
    ) {
      this.close();
    } else {
      if (!s.turnId || p.turnId !== s.turnId) return;
      if (id !== undefined) {
        const key = requestKey(id);
        const request = approval(key, p, method, this.grant);
        if (!request || key.length > 256) return;
        this.pending.set(key, { id, approval: request });
        s.phase = 'approval';
      } else if (method === 'turn/plan/updated') {
        const steps = planSteps(p.plan);
        s.activity = {
          turnId: s.turnId,
          ...(s.activity?.startedAt && { startedAt: s.activity.startedAt }),
          ...(steps.length && { steps }),
        };
      } else if (
        method === 'item/agentMessage/delta' &&
        typeof p.itemId === 'string' &&
        typeof p.delta === 'string'
      ) {
        if (this.history) this.observed.add(p.itemId);
        const key = streamKey(s.turnId, p.itemId);
        const old = this.streams.get(key);
        if (old?.truncated) return;
        this.streams.set(key, {
          messageId: p.itemId,
          turnId: s.turnId,
          role: 'assistant',
          at: old?.at ?? timestamp(),
          status: 'streaming',
          ...bounded((old?.text ?? '') + p.delta),
        });
        this.dirty.add(key);
        if (!this.timer)
          this.timer = setTimeout(() => {
            this.timer = undefined;
            this.flushStreams();
          }, 100);
        return;
      } else if (method === 'item/started' || method === 'item/completed') {
        const item = p.item as Item;
        s.directory = markActivity(s.directory, item.completedAtMs ?? item.startedAtMs);
        if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
          this.children.record(s.nativeId, item);
          this.announce();
          return;
        }
        if (item.type === 'contextCompaction') {
          this.controls.compactItem(s.turnId, method === 'item/completed');
          this.announce();
          return;
        }
        const m = message(item, s.turnId, Date.now(), method === 'item/started');
        if (!m) return;
        const key = streamKey(s.turnId, item.id);
        const old = this.streams.get(key);
        if (old) {
          m.at = old.at;
          if (method === 'item/started' && !m.text) return;
        }
        if (item.type === 'agentMessage' && method === 'item/started') this.streams.set(key, m);
        if (method === 'item/completed') {
          this.dirty.delete(key);
          this.streams.delete(key);
        }
        s.updatedAt = timestamp();
        this.send([this.project(m, item)], [], true);
        // finishAttach 不消费返回值。历史和附着期间缓存的事件不能证明本次调用。
        if (method === 'item/completed' && item.type === 'mcpToolCall' && p.threadId === s.nativeId)
          return topicOrigin(s, p.item);
        return;
      } else return;
    }
    s.updatedAt = timestamp();
    this.announce();
  }

  close() {
    this.attached = false;
    this.history = undefined;
    this.observed.clear();
    this.goalSequence++;
    this.goal = undefined;
    this.rename = false;
    this.goalsEnabled = false;
    this.controls.close();
    this.media?.clear();
    this.access = nativeAccess();
    this.state.phase = 'unloaded';
    this.state.turnId = null;
    this.buffered = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.streams.clear();
    this.ordinals.clear();
    this.dirty.clear();
    this.updateActions();
  }
}
