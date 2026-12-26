/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness · Codex 线程设置与压缩
 * [代码职责] 从原生协议投影当前配置、上下文和命令关联的压缩状态。
 * [权威文档] Agent Chamber plans/remote-harness-sessions-prototype.md §3.5、§9.3、§10.3.5
 * [关键不变量] 空响应只证实受理。压缩必须看到同一轮的原生压缩项与明确终态。
 * [修改检查]
 *   □ 已读权威文档并核对协议和两版 Windows 客户端
 *   □ 核对迟到事件、旧设备和重连期间的不变量
 *   □ 合同、行为或归属变化时同步文档侧 AGENT-DOC-HOOK
 *   □ 核实失败原因并回归 controls.test.cjs
 * =============================================================================
 */
import type {
  RemoteCapabilities,
  RemoteControls as Controls,
  RemoteSettingChange as Change,
} from '@agent-chamber/remote-protocol';
import type { Journal } from './journal';
import type { NativeSettings, Thread, Turn } from './codex-session';

type Model = NonNullable<Controls['models']>[number];
type Compaction = NonNullable<Controls['compaction']>;
type Usage = NonNullable<Controls['usage']>;

function label(value: unknown, max = 128): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    !/[\x00-\x1f]/.test(value)
    ? value
    : undefined;
}

function count(value: unknown) {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
}

/** 只复制原生声明的可选模型和等级。不传播模型说明、自定义服务器地址等。 */
export function modelOption(row: {
  id?: string;
  model?: string;
  hidden?: boolean;
  supportedReasoningEfforts?: { reasoningEffort?: string }[];
}): Model | undefined {
  const id = label(row.model ?? row.id);
  if (!id || row.hidden) return;
  const efforts = new Set<string>();
  for (const option of row.supportedReasoningEfforts ?? []) {
    const value = label(option.reasoningEffort, 32);
    if (value) efforts.add(value);
  }
  return { id, efforts: Array.from(efforts).slice(0, 16) };
}

/** 仅 settings 命令可改变权限。普通发言不携带覆盖值。 */
export function settingsParams(threadId: string, change: Change) {
  if (change.type === 'model') return { threadId, model: change.value, effort: change.effort };
  if (change.type === 'effort') return { threadId, effort: change.value };
  const type = change.value;
  if (type === 'dangerFullAccess')
    return { threadId, sandboxPolicy: { type }, approvalPolicy: 'never' };
  const sandboxPolicy =
    type === 'readOnly'
      ? { type, networkAccess: false }
      : {
          type,
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        };
  return { threadId, sandboxPolicy, approvalPolicy: 'on-request' };
}

/** 仅供同一原生订阅使用。镜像值都以替换方式更新，不能改写已入日志的快照。 */
export class CodexControls {
  private config: Pick<Controls, 'model' | 'effort' | 'source'> = {};
  private usage?: Usage;
  private lastTurn?: string;
  // 用量通知只有轮次 ID，没有模型。切换模型后不能将旧帧记到新模型的窗口或缓存。
  private invalidatedTurn?: string;
  private completedTurn?: string;
  private measuredTurn?: string;
  private compact?: Compaction;
  private candidate?: string;
  private sawItem = false;
  private timer?: NodeJS.Timeout;
  private onSettings?: () => void;

  constructor(
    private readonly supported: boolean,
    private readonly models: Model[],
    private readonly announce: () => void,
    private readonly cache?: ReturnType<Journal['usageCache']>,
  ) {}

  snapshot(attached: boolean): Controls {
    return {
      ...this.config,
      ...(attached && this.supported
        ? {
            compact: true,
            accessModes: ['readOnly', 'workspaceWrite', 'dangerFullAccess'],
            ...(this.models.length ? { models: this.models } : {}),
          }
        : {}),
      ...(this.usage ? { usage: this.usage } : {}),
      ...(this.compact ? { compaction: this.compact } : {}),
    };
  }

  history(thread: Thread) {
    const model = label(thread.model);
    const effort = label(thread.reasoningEffort, 32);
    this.config = model || effort ? { model, effort, source: 'last' } : {};
    const last = thread.turns.at(-1);
    this.usage = undefined;
    this.invalidatedTurn = undefined;
    this.lastTurn = last?.id;
    this.completedTurn = last?.status === 'completed' ? last.id : undefined;
    this.measuredTurn = undefined;
  }

  settings(settings: NativeSettings) {
    const model = label(settings.model);
    const effort = label(settings.reasoningEffort, 32);
    if (model !== this.config.model) {
      this.usage = undefined;
      if (this.config.model) this.invalidatedTurn = this.lastTurn ?? this.measuredTurn;
      this.measuredTurn = undefined;
    }
    this.config = model || effort ? { model, effort, source: 'current' } : {};
    this.onSettings?.();
  }

  /** §12.10 仅复用已结束、原生模型一致的最后一轮，保持原始采样时间。 */
  restoreUsage() {
    const model = this.config.model;
    if (this.completedTurn && model && this.config.source === 'current' && !this.usage)
      this.usage = this.cache?.read(this.completedTurn, model);
  }

  private persistUsage() {
    const model = this.config.model;
    if (
      this.usage &&
      model &&
      this.config.source === 'current' &&
      this.completedTurn &&
      this.completedTurn === this.measuredTurn
    )
      this.cache?.write(this.completedTurn, model, this.usage);
  }

  /** 注册必须早于 RPC，原生通知可能先于空的成功响应到达。 */
  watchSettings() {
    let signalled = false;
    let wake: (() => void) | undefined;
    const notify = () => {
      signalled = true;
      wake?.();
    };
    this.onSettings = notify;
    return {
      wait: async () => {
        if (!signalled)
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1500);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        return signalled;
      },
      stop: () => {
        if (this.onSettings === notify) this.onSettings = undefined;
      },
    };
  }

  matches(change: Change, access: RemoteCapabilities['access']) {
    if (change.type === 'access')
      return (
        access?.sandbox === change.value &&
        access.approval === (change.value === 'dangerFullAccess' ? 'never' : 'on-request')
      );
    if (change.type === 'effort') return this.config.effort === change.value;
    return (
      this.config.model === change.value && (!change.effort || change.effort === this.config.effort)
    );
  }

  tokens(turnId: unknown, raw: unknown) {
    if (
      typeof turnId !== 'string' ||
      turnId === this.invalidatedTurn ||
      (this.lastTurn && turnId !== this.lastTurn)
    )
      return false;
    const value = raw as {
      last?: { totalTokens?: unknown };
      total?: { totalTokens?: unknown };
      modelContextWindow?: unknown;
    };
    const used = count(value?.last?.totalTokens);
    const limit = count(value?.modelContextWindow) || undefined;
    const total = count(value?.total?.totalTokens);
    if (used === undefined && limit === undefined && total === undefined) return false;
    this.usage = { used, limit, total, at: new Date().toISOString() };
    this.measuredTurn = turnId;
    this.persistUsage();
    return true;
  }

  get running() {
    return this.compact?.status === 'running';
  }

  start(commandId: string) {
    this.candidate = undefined;
    this.sawItem = false;
    this.compact = { commandId, status: 'running' };
    this.timer = setTimeout(() => this.end('unknown'), 120000);
    this.timer.unref();
    this.announce();
  }

  end(status: Compaction['status']) {
    if (!this.running || !this.compact) return;
    clearTimeout(this.timer);
    this.compact = { commandId: this.compact.commandId, status };
    this.announce();
  }

  turnStarted(id: string) {
    if (id !== this.invalidatedTurn) this.invalidatedTurn = undefined;
    this.lastTurn = id;
    this.completedTurn = undefined;
    this.measuredTurn = undefined;
    if (!this.running) return;
    if (this.candidate && id !== this.candidate) return this.end('unknown');
    this.candidate = id;
  }

  compactItem(id: string, completed: boolean) {
    if (id !== this.lastTurn) return;
    // 压缩期间旧用量不再有意义。若完成后无新通知，保持待同步。
    if (!completed) this.usage = undefined;
    if (this.running && id === this.candidate && completed) this.sawItem = true;
  }

  turnCompleted(turn: Turn) {
    if (turn.id === this.lastTurn && turn.status === 'completed') {
      this.completedTurn = turn.id;
      this.persistUsage();
    }
    if (!this.running || this.candidate !== turn.id) return;
    if (turn.status !== 'completed') return this.end('failed');
    this.end(
      this.sawItem || turn.items?.some((item) => item.type === 'contextCompaction')
        ? 'completed'
        : 'unknown',
    );
  }

  close() {
    clearTimeout(this.timer);
    if (this.running && this.compact) this.compact = { ...this.compact, status: 'unknown' };
    if (this.config.model || this.config.effort) this.config = { ...this.config, source: 'last' };
    this.usage = undefined;
    this.lastTurn = undefined;
    this.invalidatedTurn = undefined;
    this.measuredTurn = this.completedTurn = undefined;
    this.onSettings = undefined;
  }
}
