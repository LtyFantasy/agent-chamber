/**
 * AGENT-CODE-HOOK | Remote Harness §3.5、§9.2、§12.23
 * Durable DSH turns have a sequence number. Volatile deltas share a key with
 * the committed step. Only a live turn/end may resolve an outstanding turn.
 */
import { randomUUID } from 'node:crypto';
import {
  nativeSessionToolsSchema,
  type DeviceSession,
  type RemoteMessage,
  type RemoteAccess,
  type SessionUpdate,
  type RemoteTurnOutcome,
} from '@agent-chamber/remote-protocol';
import type { DshFrame, EventView, Info, LiveState } from './dsh-pipe';
import { markActivity, nativeTime } from './session-directory';

function access(sandbox?: string, approval?: string): RemoteAccess {
  return {
    sandbox:
      sandbox === 'workspace-write'
        ? 'workspaceWrite'
        : sandbox === 'read-only'
          ? 'readOnly'
          : sandbox === 'danger-full-access'
            ? 'dangerFullAccess'
            : 'unknown',
    approval: approval === 'ask' ? 'on-request' : approval === 'never' ? 'never' : 'unknown',
  };
}
function key(value?: string) {
  if (typeof value === 'string' && value.length <= 256 && value && !/[\x00-\x1f]/.test(value))
    return value;
}
function message(
  messageId: string,
  turn: number | null,
  text: string,
  at: string,
  status: RemoteMessage['status'],
  role: RemoteMessage['role'] = 'assistant',
): RemoteMessage {
  return {
    messageId,
    turnId: turn == null ? null : String(turn),
    text: text.slice(0, 32768).replaceAll('\0', ''),
    at,
    role,
    status,
    ...(text.length > 32768 && { truncated: true }),
  };
}
function outcome(reason?: string): RemoteTurnOutcome['status'] {
  if (reason === 'completed') return 'completed';
  return reason === 'aborted' ? 'interrupted' : 'failed';
}

export class DshProjection {
  private current: DeviceSession;
  private partial?: { id: string; message: RemoteMessage };
  private timer?: NodeJS.Timeout;
  private pending?: string | null;
  private previous?: string;
  turn: number | null = null;
  revision?: number;
  sandbox?: string;
  approval?: string;
  observedAt = 0;
  ready = false;

  constructor(
    catalog: DeviceSession,
    private readonly emit: (u: SessionUpdate) => void,
  ) {
    this.current = {
      ...catalog,
      capabilities: { send: true, busySend: 'native', stop: true, approve: false, resume: false },
    };
  }
  get state(): DeviceSession {
    const phase =
      this.pending === 'approval'
        ? 'approval'
        : this.pending
          ? 'input'
          : this.turn === null
            ? 'idle'
            : 'active';
    const native = this.current.capabilities.native;
    return {
      ...this.current,
      phase,
      turnId: this.turn === null ? null : String(this.turn),
      capabilities: {
        ...this.current.capabilities,
        ...(native &&
          this.pending && {
            native: {
              ...(native.goal && { goal: { ...native.goal, operations: [] } }),
              ...(native.subagents && { subagents: native.subagents }),
            },
          }),
        send: !this.pending,
        access: access(this.sandbox, this.approval),
        ...(this.previous && { historyPage: this.previous }),
      },
    };
  }

  refresh(live: LiveState) {
    if (
      !this.ready ||
      !live.synced ||
      live.turn !== this.turn ||
      live.running !== (this.turn !== null)
    )
      return false;
    this.observedAt = Date.now();
    const changed = this.native(live.native);
    if (changed || (this.pending ?? null) !== live.pending) {
      this.pending = live.pending;
      this.emit({ session: this.state, messages: [] });
    }
    return true;
  }

  private native(raw: Info['native']) {
    if (raw === undefined) return false;
    const parsed = nativeSessionToolsSchema.safeParse(raw);
    const native = parsed.success ? parsed.data : undefined;
    if (JSON.stringify(this.current.capabilities.native) === JSON.stringify(native)) return false;
    if (native) this.current.capabilities.native = native;
    else delete this.current.capabilities.native;
    return true;
  }

  private info(i: Info) {
    this.native(i.native);
    if (i.revision !== undefined) {
      if (this.revision !== undefined && i.revision < this.revision) return;
      this.revision = i.revision;
    }
    if (Object.keys(i).length === 1 && i.native !== undefined) return;
    const previous = this.current.capabilities.controls;
    // Reset to the model default must clear any previous explicit level.
    const model = i.revision !== undefined ? key(i.model) : (key(i.model) ?? previous?.model);
    const effort =
      key(i.effort) ??
      (i.revision === undefined && model === previous?.model ? previous?.effort : undefined);
    const models = i.models ?? previous?.models;
    const used = i.used,
      limit = i.limit;
    if (i.sandbox) this.sandbox = i.sandbox;
    if (i.approval) this.approval = i.approval;
    const usage =
      Number.isSafeInteger(used) && used! >= 0 && Number.isSafeInteger(limit) && limit! > 0
        ? { used, limit, at: this.current.updatedAt }
        : model === previous?.model
          ? previous?.usage
          : undefined;
    this.current.capabilities.controls = { model, effort, source: 'current', usage, models };
  }
  private event(e: EventView, output: RemoteMessage[]) {
    const at = new Date(e.time).toISOString();
    if (at > this.current.updatedAt) this.current.updatedAt = at;
    if (
      /^(?:turn\/|user\/message|assistant\/|tool\/(?:call|result)|approval\/(?:asked|decided))/.test(
        e.type,
      )
    )
      this.current.directory = markActivity(this.current.directory, e.time);
    switch (e.type) {
      case 'turn/start':
        this.turn = e.turn;
        this.pending = null;
        break;
      case 'turn/end': {
        const status = outcome(e.reason);
        if (this.partial) {
          output.push({ ...this.partial.message, status });
          this.clear();
        }
        this.pending = null;
        this.turn = null;
        if (e.turn != null) return { turnId: String(e.turn), status };
        break;
      }
      case 'sandbox/mode':
        this.sandbox = e.sandbox;
        break;
      case 'approval/policy':
        this.approval = e.approval;
        break;
      case 'approval/asked':
        this.pending = 'approval';
        break;
      case 'approval/decided':
        this.pending = null;
        break;
      case 'request/context':
      case 'request/header':
      case 'model/selection':
        this.info(e);
        break;
      case 'session/title':
        if (typeof e.title === 'string')
          this.current.title = e.title.replaceAll('\0', '').slice(0, 512);
        break;
      case 'user/message':
        if (e.text) output.push(message('user:' + e.seq, e.turn, e.text, at, 'completed', 'user'));
        break;
      case 'assistant/attempt':
      case 'assistant/message': {
        const id = 'assistant:' + e.turn + ':' + e.step;
        const partial = this.partial?.message.messageId === id ? this.partial.message : undefined;
        if (e.text || partial?.text)
          output.push(
            message(
              id,
              e.turn,
              e.text || partial!.text,
              at,
              e.type === 'assistant/attempt' ? 'interrupted' : 'completed',
            ),
          );
        if (partial) this.clear();
        break;
      }
    }
  }
  /** Read older messages against a separate projection. Never replay live outcomes. */
  history(events: EventView[], more: boolean) {
    this.previous = more ? randomUUID() : undefined;
    this.current.incomplete = more;
    const page = new DshProjection(this.current, (update) =>
      this.emit({ session: this.state, messages: update.messages }),
    );
    page.apply({ kind: 'snapshot', events, more: false, info: {}, turn: null });
  }
  apply(f: Exclude<DshFrame, { kind: 'ended' | 'origin' }>) {
    const messages: RemoteMessage[] = [];
    let result: RemoteTurnOutcome | undefined;
    this.observedAt = Date.now();
    if (f.kind === 'snapshot') {
      this.clear();
      if (this.current.directory)
        this.current.directory = {
          ...this.current.directory,
          createdAt: nativeTime(f.createdAt) ?? this.current.directory.createdAt,
          origin: f.origin === true,
        };
      for (const e of f.events) this.event(e, messages);
      this.turn = f.turn;
      this.info(f.info);
      this.current.incomplete = f.more;
      this.previous = f.more ? randomUUID() : undefined;
      this.ready = true;
      if (f.partial) this.apply({ kind: 'start', ...f.partial });
      if (this.partial?.message.text) messages.push(this.partial.message);
    } else if (f.kind === 'event') {
      if (
        f.event.type === 'model/selection' &&
        f.event.revision !== undefined &&
        this.revision !== undefined &&
        f.event.revision <= this.revision
      )
        return;
      result = this.event(f.event, messages);
    } else if (f.kind === 'info') {
      this.info(f.info);
    } else if (f.kind === 'start') {
      this.clear();
      this.partial = {
        id: f.id,
        message: message(
          'assistant:' + f.turn + ':' + f.step,
          f.turn,
          f.text ?? '',
          new Date().toISOString(),
          'streaming',
        ),
      };
      return;
    } else {
      if (f.id !== this.partial?.id) return;
      const m = this.partial.message;
      if (f.kind === 'text') {
        if (m.truncated) return;
        this.partial.message = message(m.messageId, this.turn, m.text + f.text, m.at, 'streaming');
        this.timer ??= setTimeout(() => {
          this.timer = undefined;
          if (this.partial) this.emit({ session: this.state, messages: [this.partial.message] });
        }, 120);
        return;
      }
      messages.push({ ...m, status: 'interrupted' });
      this.clear();
    }
    // A maximum-length message can expand to 196 KiB after JSON escaping.
    let batch: RemoteMessage[] = [],
      bytes = 0;
    for (const m of messages) {
      const size = Buffer.byteLength(JSON.stringify(m)) + 1;
      if (batch.length >= 180 || bytes + size > 440000) {
        this.emit({ session: this.state, messages: batch });
        batch = [];
        bytes = 0;
      }
      batch.push(m);
      bytes += size;
    }
    this.emit({ session: this.state, messages: batch, ...(result && { turnOutcomes: [result] }) });
  }
  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.partial = undefined;
  }
}
