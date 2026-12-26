/**
 * AGENT-CODE-HOOK | Remote Harness · Kimi Desktop KAP 2.10.1
 * Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §4.2、§10.4、§12.17
 * 单次订阅的主代理投影。重连须新建实例。turn 终态不证明 idle，队列不证明输入已执行。
 * 仅收件箱与当前工具匹配时开放单次审批。工具回执、推理及文件正文不入日志，仅投影附件描述。
 * 修改时复核 remote-protocol、remote-views.service.ts、kimi-projection.test.cjs 和文档侧钩子。
 */
import { toUSVString } from 'node:util';
import {
  MAX_FRAME_BYTES,
  type DeviceSession,
  type RemoteApproval,
  type RemoteControls,
  type RemoteMessage,
  type RemoteTurnOutcome,
  type SessionUpdate,
} from '@agent-chamber/remote-protocol';

import type { KimiMedia } from './kimi-media';
import { KimiNative } from './kimi-native';
import { markActivity } from './session-directory';

type Row = Record<string, unknown>;
type Steps = NonNullable<DeviceSession['activity']>['steps'];
interface Item {
  message: RemoteMessage;
  /** REST 可能已经读到下一个 WS 分片。按 WS 累计长度消除重叠，保留合法重复词。 */
  streamed?: number;
  /** 后续 REST 快照可能先于 WebSocket 的 item.started 到达。 */
  awaitingStart?: boolean;
  tool?: string;
  pending?: string;
}
const HISTORY = 256;
const TEXT_LIMIT = 32768;
const hidden = '[已隐藏]';
const privateText = [
  /(?<![a-z0-9])ask_|ask_[a-z0-9_-]{32}|rh1_|\bsk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[A-Z0-9]|eyJ[\w-]{0,256}\./i,
  /authorization|bearer\s|api[-_ ]?key|(?:access|refresh|id)[-_ ]?token|password|passwd|secret|cookie|private key|密钥|口令|密码|令牌/i,
  /(?:token|credential|signature|sig|pwd)["'\s]*[:=]|-----BEGIN |ssh-(?:rsa|ed25519)/i,
  /data:[^,\s]+;base64|<\s*\/?\s*(?:think|thinking|reasoning|analysis|tool_result|tool_call)\b/i,
];

function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
}

export function key(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length <= 256 &&
    /^[^\u0000-\u001f]+$/.test(value) &&
    !privateText.some((pattern) => pattern.test(value))
    ? value
    : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function time(value: unknown): string | undefined {
  if (
    typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT/.test(value) &&
    Number.isFinite(Date.parse(value))
  )
    return new Date(value).toISOString();
}

export function visible(text: string, limit = TEXT_LIMIT) {
  const clean = toUSVString(text.replaceAll('\0', ''));
  if (privateText.some((pattern) => pattern.test(clean)) || /[a-z0-9+/_=-]{48}/i.test(clean))
    return { text: hidden };
  if (clean.length <= limit) return { text: clean };
  return { text: clean.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ''), truncated: true };
}

/** 只分享确定的工具类别，未知工具不冒充 MCP。 */
function category(name?: string) {
  if (name === 'Shell' || name === 'Bash') return 'Command';
  if (name === 'Write' || name === 'Edit' || name === 'StrReplaceFile') return 'File change';
  if (name && /^mcp[_:]/i.test(name)) return 'MCP tool';
  return 'Tool';
}

function toolText(name: string | undefined, status: RemoteMessage['status']) {
  return category(name) + ' · ' + (status === 'streaming' ? 'inProgress' : status);
}

function steps(items: unknown): Steps {
  if (!Array.isArray(items)) return;
  const result: Steps = [];
  for (const value of items.slice(0, 20)) {
    const { title, status } = row(value);
    if (typeof title !== 'string' || !title.trim()) continue;
    if (status !== 'done' && status !== 'in_progress' && status !== 'pending') continue;
    result.push({
      step: visible(title, 256).text,
      status: status === 'done' ? 'completed' : status === 'in_progress' ? 'inProgress' : 'pending',
    });
  }
  return result;
}

/** 消息表首次插入后保留排序键。并发工具时间逆序时依照原生列表重排，保留展示时间。 */
function ordered(messages: SessionUpdate['messages']): SessionUpdate['messages'] {
  const result: SessionUpdate['messages'] = [...messages];
  let next = Infinity;
  for (let i = result.length - 1; i >= 0; i--) {
    const at = Date.parse(result[i].at);
    next = Math.min(at, next - 1);
    if (at !== next) result[i] = { ...result[i], historyOrderAt: new Date(next).toISOString() };
  }
  return result;
}

/** 每条消息 ≤ 32768 码元，固定审批文案和有界计划给最坏 JSON 转义保留足够空间。 */
export function frames(
  session: DeviceSession,
  messages: SessionUpdate['messages'],
  outcomes: RemoteTurnOutcome[],
) {
  const result: SessionUpdate[] = [];
  const base = Buffer.byteLength(JSON.stringify(session)) + 512;
  let size = base;
  let frame: SessionUpdate = { session, messages: [] };
  const append = (entry: RemoteMessage | RemoteTurnOutcome) => {
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (
      size + bytes > MAX_FRAME_BYTES ||
      frame.messages.length === 200 ||
      frame.turnOutcomes?.length === 200
    ) {
      result.push(frame);
      frame = { session, messages: [] };
      size = base;
    }
    if ('messageId' in entry) frame.messages.push(entry);
    else (frame.turnOutcomes ??= []).push(entry);
    size += bytes;
  };
  ordered(messages).forEach(append);
  outcomes.forEach(append);
  result.push(frame);
  return result;
}

export class KimiProjection {
  readonly native = new KimiNative();
  private title?: string;
  private initialized = false;
  private incomplete = false;
  private ordinal = -1;
  private current?: { id: string; at: string };
  private readonly items = new Map<string, Item>();
  private readonly ended = new Set<string>();
  private agent?: 'running' | 'idle';
  private compacting = true;
  private queued = false;
  private invalidSnapshot = false;
  private profile = -1;
  private mode?: 'manual' | 'auto' | 'yolo';
  private controls: RemoteControls = {};
  private modelChangedAt?: string;
  private plan?: Steps;
  private confirmed: DeviceSession['phase'] = 'unknown';
  private approvals: RemoteApproval[] = [];
  state: DeviceSession;

  constructor(
    initial: DeviceSession,
    private readonly media?: KimiMedia,
  ) {
    this.state = {
      ...initial,
      phase: 'unknown',
      turnId: null,
      approvals: [],
      capabilities: { send: false, busySend: 'none', stop: false, approve: false, resume: true },
    };
    delete this.state.activity;
    delete this.state.incomplete;
  }

  get ready() {
    return this.initialized;
  }

  /** Publish control changes through the same sequenced session stream as chat. */
  configure(change: Pick<RemoteControls, 'models' | 'compaction'>) {
    this.controls = { ...this.controls, ...change };
    if (change.compaction?.status === 'completed') this.controls.usage = undefined;
    return this.publish(this.state.updatedAt, [], []);
  }

  ingest(value: unknown): SessionUpdate[] {
    const f = row(value);
    if (
      (f.agent_id !== undefined && f.agent_id !== 'main') ||
      (f.session_id !== undefined && f.session_id !== this.state.nativeId)
    )
      return [];
    const messages: RemoteMessage[] = [];
    const outcomes: RemoteTurnOutcome[] = [];
    const at = time(f.event_created_at) ?? this.state.updatedAt;
    switch (f.type) {
      case 'agent': {
        this.agent = f.status === 'running' || f.status === 'idle' ? f.status : undefined;
        this.compacting = f.compacting !== false || !!f.pending_compaction;
        if (this.compacting || this.agent !== 'idle') this.invalidateIdle();
        const rev = count(f.profile_revision);
        if (rev === undefined || rev >= this.profile) {
          this.native.agent(f);
          this.profile = rev ?? -1;
          const mode = f.permission_mode;
          this.mode = mode === 'auto' || mode === 'yolo' || mode === 'manual' ? mode : undefined;
          const model = key(f.model);
          const changed = model !== this.controls.model;
          if (changed) this.modelChangedAt = time(f.event_created_at);
          this.controls = {
            ...this.controls,
            model,
            effort: key(f.thinking),
            usage: changed ? undefined : this.controls.usage,
            source: 'current',
          };
        }
        break;
      }
      case 'goal':
      case 'task':
      case 'task.list':
        if (f.agent_id !== 'main' || f.session_id !== this.state.nativeId) return [];
        if (f.type === 'goal') this.native.goalFrame(f.goal);
        else this.native.taskFrame(f);
        break;
      case 'context':
        // KAP 的用量事件没有模型名。切换后必须等新窗口的样本，迟到的旧值不能回填。
        if (
          (this.modelChangedAt && (!time(f.event_created_at) || at < this.modelChangedAt)) ||
          (this.controls.usage && at < this.controls.usage.at)
        )
          return [];
        this.controls = {
          ...this.controls,
          usage: { used: count(f.context_tokens), limit: count(f.max_context_tokens), at },
        };
        break;
      case 'queue':
        this.queued = !Array.isArray(f.inputs) || !!f.inputs.length;
        if (this.queued) this.invalidateIdle();
        break;
      case 'todo':
        // 订阅首批的 todo 在 turns 前到达。禁止把空闲时留存的计划带进下一轮。
        if (!this.ready || this.current) this.plan = steps(f.items);
        break;
      case 'turns': {
        if (!Array.isArray(f.turns)) {
          this.invalidSnapshot = true;
          this.confirmed = 'unknown';
          this.approvals = [];
          break;
        }
        const list = f.turns
          .slice(-200)
          .map(row)
          .sort((a, b) => (count(a.ordinal) ?? -1) - (count(b.ordinal) ?? -1));
        this.invalidSnapshot = list.some(
          (t) =>
            !key(t.turn_id) ||
            !time(t.started_at) ||
            count(t.ordinal) === undefined ||
            !Array.isArray(t.items) ||
            (t.kind !== 'agent' && t.kind !== 'system') ||
            (t.status !== 'ended' && (t.status !== 'running' || t.kind === 'system')),
        );
        if (this.invalidSnapshot) {
          this.confirmed = 'unknown';
          this.approvals = [];
          break;
        }
        let remaining = HISTORY;
        // 先从尾部选取，再正序发布。不遍历或保存深层工具内容。
        const selected = new Map<Row, unknown[]>();
        for (let i = list.length - 1; i >= 0; i--) {
          const t = list[i];
          if (t.kind !== 'agent' || !Array.isArray(t.items)) continue;
          const take = Math.min(remaining, t.items.length);
          selected.set(t, t.items.slice(t.items.length - take));
          remaining -= take;
          if (take !== t.items.length) this.incomplete = true;
        }
        if (f.has_more || f.turns.length > list.length) this.incomplete = true;
        for (const t of list) {
          this.turn(t, outcomes);
          const id = key(t.turn_id);
          if (!id) continue;
          for (const item of selected.get(t) ?? []) {
            const message = this.item(id, row(item), time(t.started_at) ?? at, this.ready);
            if (message) messages.push(message);
          }
        }
        if (!this.current) this.plan = undefined;
        this.initialized = true;
        break;
      }
      case 'turn.started':
      case 'turn.ended':
        this.turn(row(f.turn), outcomes);
        break;
      case 'turn.updated':
        // 仅含 step/retry，一步完成不等于整轮结束。
        return [];
      case 'item.started':
      case 'item.ended':
      case 'item.updated':
      case 'item.delta': {
        if (!this.current || f.turn_id !== this.current.id) return [];
        const message =
          f.type === 'item.updated' || f.type === 'item.delta'
            ? this.patch(this.current.id, f)
            : this.item(this.current.id, row(f.item), at, false);
        if (message) messages.push(message);
        break;
      }
      default:
        return [];
    }
    // Snapshot, profile, queue and heartbeat clocks describe the subscription.
    // Only the live main turn and its items carry actual activity timestamps.
    const activeEvent = typeof f.type === 'string' && /^(?:turn|item)\./.test(f.type);
    return this.publish(at, messages, outcomes, activeEvent ? f.event_created_at : undefined);
  }

  /** REST 只作交叉确认，轮次身份来自 turns/turn 事件。缺项、空档和后台活动一律不推断为空闲。 */
  reconcile(detail: unknown, interactions: unknown): SessionUpdate[] {
    const session = row(detail);
    const inbox = row(interactions).items;
    this.approvals = [];
    this.confirmed = 'unknown';
    if (
      !this.invalidSnapshot &&
      session.id === this.state.nativeId &&
      session.archived !== true &&
      Array.isArray(inbox)
    ) {
      this.title = this.native.profile(session);
      const pending = session.pending_interaction;
      if (
        session.activity === 'idle' &&
        pending === 'none' &&
        inbox.length === 0 &&
        this.ready &&
        this.agent === 'idle' &&
        !this.current &&
        !this.compacting &&
        !this.queued
      ) {
        this.confirmed = 'idle';
      }
      if (session.activity === 'turn' && this.current) {
        if (pending === 'question') this.confirmed = 'input';
        if (pending === 'approval') {
          this.confirmed = 'approval';
          for (const raw of inbox) {
            const entry = row(raw);
            const request = row(entry.request);
            const requestId = key(entry.interaction_id);
            const tool = key(entry.tool_call_id);
            if (
              !requestId ||
              !tool ||
              entry.kind !== 'approval' ||
              entry.session_id !== session.id ||
              entry.agent_id !== 'main' ||
              (entry.status !== undefined && entry.status !== 'pending')
            )
              continue;
            if (
              request.expires_at != null &&
              !(Date.parse(time(request.expires_at) ?? '') > Date.now())
            )
              continue;
            const turnId = this.current.id;
            const item = this.items.get(turnId + ':' + tool);
            if (
              item?.pending !== requestId ||
              item.message.status !== 'streaming' ||
              !item.tool ||
              item.tool !== request.tool_name ||
              this.approvals.some((a) => a.requestId === requestId)
            )
              continue;
            this.approvals.push({
              requestId,
              turnId,
              decisions: ['accept', 'decline'],
              title: 'Kimi · ' + category(item.tool),
              detail: '仅批准本次操作。请先在原 Kimi 会话核对具体内容。',
            });
            if (this.approvals.length === 16) break;
          }
        }
        if (pending === 'none' && inbox.length === 0) this.confirmed = 'active';
      }
    }
    const updated = time(session.updated_at);
    return this.publish(
      updated ?? this.state.updatedAt,
      [],
      [],
      session.id === this.state.nativeId && session.archived !== true
        ? session.updated_at
        : undefined,
    );
  }

  private invalidateIdle() {
    if (this.confirmed === 'idle') this.confirmed = 'unknown';
  }

  private turn(t: Row, outcomes: RemoteTurnOutcome[]) {
    const id = key(t.turn_id);
    const ordinal = count(t.ordinal);
    const at = time(t.started_at);
    if (!id || ordinal === undefined || !at || t.kind !== 'agent' || this.ended.has(id)) return;
    if (t.status === 'ended') {
      const status = t.outcome;
      if (status === 'completed' || status === 'failed' || status === 'interrupted')
        outcomes.push({ turnId: id, status });
      this.ended.add(id);
      if (this.ended.size > HISTORY) this.ended.delete(this.ended.values().next().value!);
    } else if (t.status !== 'running') return;
    if (ordinal < this.ordinal || (ordinal === this.ordinal && this.current?.id !== id)) return;
    if (this.current?.id === id && t.status === 'running') return;
    this.ordinal = ordinal;
    this.current = t.status === 'running' ? { id, at } : undefined;
    this.confirmed = 'unknown';
    this.approvals = [];
    if (this.ready) this.plan = undefined;
  }

  private item(turnId: string, raw: Row, fallback: string, snapshot: boolean) {
    const id = key(raw.item_id);
    if (!id || turnId.length + id.length >= 256) return;
    const messageId = turnId + ':' + id;
    const old = this.items.get(messageId);
    const role =
      raw.type === 'user_message' && row(raw.origin).kind === 'user'
        ? 'user'
        : raw.type === 'assistant_message'
          ? 'assistant'
          : raw.type === 'tool_call'
            ? 'tool'
            : undefined;
    if (!role || (old && (old.message.status !== 'streaming' || old.message.role !== role))) return;
    const status =
      raw.status === 'running' ? 'streaming' : raw.status === 'ended' ? raw.outcome : undefined;
    if (
      status !== 'completed' &&
      status !== 'failed' &&
      status !== 'interrupted' &&
      status !== 'streaming'
    )
      return;
    if (status === 'streaming' && this.ended.has(turnId)) return;
    const at = time(raw.created_at) ?? old?.message.at ?? fallback;
    const tool = role === 'tool' ? key(raw.name) : undefined;
    if (role !== 'tool' && typeof raw.text !== 'string') return;
    const body = role === 'tool' ? { text: toolText(tool, status) } : visible(raw.text as string);
    const message: RemoteMessage = { messageId, turnId, role, status, at, ...body };
    if (
      old?.awaitingStart &&
      !snapshot &&
      status === 'streaming' &&
      old.message.text.startsWith(message.text)
    ) {
      old.streamed = message.text.length;
      old.awaitingStart = false;
      return;
    }
    if (
      old &&
      status === 'streaming' &&
      role !== 'tool' &&
      message.text !== hidden &&
      (old.message.truncated || !message.text.startsWith(old.message.text))
    )
      return;
    const item: Item = { message: this.media?.project(message, raw) ?? message, tool };
    if (role === 'assistant' && status === 'streaming') {
      item.streamed = snapshot && old ? old.streamed : message.text.length;
      item.awaitingStart = snapshot && (!old || old.awaitingStart);
    }
    if (tool && status === 'streaming' && raw.stage === 'awaiting_approval')
      item.pending = key(raw.interaction_id);
    return this.record(item);
  }

  private patch(turnId: string, frame: Row) {
    const id = key(frame.item_id);
    if (!id) return;
    const old = this.items.get(turnId + ':' + id);
    if (!old || old.message.status !== 'streaming') return;
    const message = old.message;
    if (frame.type === 'item.delta') {
      if (
        message.role !== 'assistant' ||
        frame.field !== 'text' ||
        typeof frame.delta !== 'string' ||
        message.truncated ||
        message.text === hidden
      )
        return;
      const start = old.streamed ?? message.text.length;
      const streamed = start + frame.delta.length;
      const suffix = frame.delta.slice(Math.max(0, message.text.length - start));
      return this.record({ streamed, message: { ...message, ...visible(message.text + suffix) } });
    }
    const set = row(frame.set);
    const item = { ...old, message: { ...message } };
    if (
      set.status === 'ended' &&
      (set.outcome === 'completed' || set.outcome === 'interrupted' || set.outcome === 'failed')
    ) {
      item.message.status = set.outcome;
      item.pending = undefined;
    }
    if (message.role === 'tool') {
      if (set.name !== undefined) item.tool = key(set.name);
      if (item.message.status === 'streaming' && set.stage !== undefined)
        item.pending = set.stage === 'awaiting_approval' ? key(set.interaction_id) : undefined;
      item.message.text = toolText(item.tool, item.message.status);
    }
    if (this.media) item.message = this.media.project(item.message, set);
    return this.record(item);
  }

  private record(item: Item) {
    const id = item.message.messageId;
    const prev = this.items.get(id);
    this.items.set(id, item);
    if (this.items.size > HISTORY) {
      const first = this.items.keys().next().value!;
      const pending = this.items.get(first)?.pending;
      this.items.delete(first);
      if (pending) this.approvals = this.approvals.filter((a) => a.requestId !== pending);
    }
    if (item.pending && prev?.pending !== item.pending && this.confirmed === 'active')
      this.confirmed = 'approval';
    if (prev?.pending && (prev.pending !== item.pending || prev.tool !== item.tool)) {
      this.approvals = this.approvals.filter((a) => a.requestId !== prev.pending);
    }
    if (JSON.stringify(prev?.message) !== JSON.stringify(item.message)) return item.message;
  }

  private publish(
    at: string,
    messages: RemoteMessage[],
    outcomes: RemoteTurnOutcome[],
    activityAt?: unknown,
  ): SessionUpdate[] {
    const turn = this.current;
    let phase: DeviceSession['phase'] = 'unknown';
    if (this.ready && !this.compacting && !this.invalidSnapshot) {
      if (!turn && this.confirmed === 'idle' && !this.queued && this.agent === 'idle')
        phase = 'idle';
      if (turn && this.agent === 'running') {
        if (this.confirmed === 'input') phase = 'input';
        else if (
          this.confirmed === 'approval' ||
          (this.confirmed === 'unknown' &&
            [...this.items.values()].some((i) => i.message.turnId === turn.id && i.pending))
        )
          phase = 'approval';
        else if (this.confirmed === 'active') phase = 'active';
      }
    }
    const approvals = phase === 'approval' ? this.approvals : [];
    const send =
      (phase === 'active' || phase === 'idle') && this.controls.compaction?.status !== 'running';
    const native = this.ready && !this.invalidSnapshot ? this.native.tools(send) : undefined;
    const session: DeviceSession = {
      ...this.state,
      title: this.title ?? this.state.title,
      ...(this.state.directory && {
        directory: {
          ...markActivity(this.state.directory, activityAt)!,
          origin: this.ready && !this.invalidSnapshot,
        },
      }),
      phase,
      turnId: turn?.id ?? null,
      approvals,
      ...(this.incomplete && { incomplete: true }),
      capabilities: {
        send,
        ...(native && { native }),
        busySend: send ? 'native' : 'none',
        resume: true,
        stop: !!turn && phase !== 'unknown',
        approve: !!approvals.length,
        access: {
          sandbox: 'unknown',
          approval: 'unknown',
          ...(this.mode && { nativeMode: this.mode }),
        },
        ...(this.media && { media: this.media.capabilities }),
        controls: {
          ...this.controls,
          ...(this.ready && { accessModes: ['manual', 'auto', 'yolo'], compact: true }),
        },
      },
    };
    if (turn) session.activity = { turnId: turn.id, startedAt: turn.at, steps: this.plan };
    else delete session.activity;
    if (
      !messages.length &&
      !outcomes.length &&
      JSON.stringify(this.state) === JSON.stringify(session)
    )
      return [];
    if (Date.parse(at) > Date.parse(session.updatedAt)) session.updatedAt = at;
    this.state = session;
    return frames(session, messages, outcomes);
  }
}
