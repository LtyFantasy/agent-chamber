/**
 * AGENT-CODE-HOOK | Remote Harness §3、§6.2、§9.2、§12.25
 * One projection per native ID. Only the matching process may supply its inbox.
 * Opening a catalog entry never resumes a background task.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type {
  DeviceSession,
  RemoteApproval,
  RemoteMessage,
  RemoteAccess,
  RemoteTurnOutcome,
  SessionUpdate,
} from '@agent-chamber/remote-protocol';
import type { WorkspaceGrant } from '../pairing';
import type { Journal } from '../journal';
import {
  readSlice,
  receiptReader,
  Timeline,
  identifier,
  label,
  permission,
  type Transcript,
} from './history';
import { chamberPostTool, liveOrigin, type TopicOrigin } from '../topic-origin';
import { markActivity, sessionDirectory } from '../session-directory';
import { type Instance } from './native';
import type { Call } from './wire';

type Hook = Record<string, unknown>;
type Tool = { name: string; prompt: string; detail: string };
type Pending = { item: RemoteApproval; tool: string; call: Call };
type Messages = SessionUpdate['messages'];
export type ClaudeStore = Pick<
  Journal,
  'streamId' | 'remember' | 'wasOpened' | 'claudeLink' | 'pruneClaudeLinks'
>;
type Emit = (update: SessionUpdate) => void;

function proof(input: Hook) {
  const name = label(input.tool),
    prompt = identifier(input.prompt);
  if (
    !prompt ||
    !name ||
    !['Write', 'Edit', 'Read', 'Bash', 'PowerShell', 'NotebookEdit'].includes(name)
  )
    return;
  if (!input.input || typeof input.input !== 'object' || Array.isArray(input.input)) return;
  const detail = JSON.stringify(input.input, null, 2);
  // Exclude truncated arguments and recognizable credential fields. Other
  // tool details are private to the authorized viewer, as in the native CLI.
  if (
    detail.length > 8192 ||
    /[\u202a-\u202e\u2066-\u2069]|(?:authorization|api[_-]?key|(?:access|auth|refresh)?[_-]?token|password|client[_-]?secret)["']?\s*(?:[:=]|\s+\S)|bearer\s+\S+|BEGIN [A-Z ]*PRIVATE KEY/i.test(
      detail.replaceAll('\\"', '"'),
    )
  )
    return;
  return { prompt, name, detail };
}

/** PermissionRequest has no tool_use_id. Require exactly one matching
 * PreToolUse in this prompt. Both UIs race under the native permission gate. */
class Approvals {
  private tools = new Map<string, Tool>();
  pending = new Map<string, Pending>();
  constructor(private changed: () => void) {}
  before(event: Hook) {
    const tool = proof(event);
    const id = label(event.toolId);
    if (tool && id && this.tools.size < 64) this.tools.set(id, tool);
  }
  offer(event: Hook, call: Call, turnId: string) {
    const candidate = proof(event);
    if (!candidate || candidate.prompt !== turnId || call.signal.aborted || this.pending.size >= 16)
      return false;
    const matching = [...this.tools].filter(
      ([, t]) =>
        t.prompt === candidate.prompt && t.name === candidate.name && t.detail === candidate.detail,
    );
    if (matching.length !== 1 || this.pending.has(matching[0][0])) return false;
    const tool = matching[0][0];
    const item: RemoteApproval = {
      requestId: randomUUID(),
      turnId,
      title: 'Claude Code · ' + candidate.name,
      detail: candidate.detail,
      decisions: ['accept', 'decline'],
    };
    this.pending.set(tool, { tool, item, call });
    call.signal.addEventListener(
      'abort',
      () => {
        if (this.pending.get(tool)?.call !== call) return;
        this.pending.delete(tool);
        this.changed();
      },
      { once: true },
    );
    return true;
  }
  finish(id: unknown) {
    if (typeof id !== 'string') return;
    this.tools.delete(id);
    const old = this.pending.get(id);
    this.pending.delete(id);
    old?.call.reply();
  }
  clear() {
    for (const key of this.pending.keys()) this.finish(key);
    this.tools.clear();
  }
}

function phaseFor(instance?: Instance | null): DeviceSession['phase'] {
  if (instance === null) return 'unknown';
  if (!instance) return 'unloaded';
  switch (instance.status) {
    case 'idle':
      return 'idle';
    case 'busy':
      return 'active';
    case 'waiting':
      return 'input';
    default:
      return 'unknown';
  }
}

export class ClaudeSession {
  runtimeId: string = randomUUID();
  active?: Instance | null;
  token?: string;
  opened: boolean;
  file?: string;
  title: string;
  updated: number;
  observed = 0;
  private mode?: RemoteAccess['claudeMode'];
  private selection?: { model: string; effort?: string; limit?: number };
  private timeline = new Timeline();
  private fileIdentity?: string;
  private titled?: string;
  private children = new Map<string, boolean>();
  private rename = false;

  /** Expose rename only after an SDK lookup bound to this exact transcript. */
  authorizeRename(identity: string, title?: string) {
    this.rename = !!identity && this.fileIdentity === identity;
    if (this.rename && title) this.title = this.titled = title;
  }
  get transcriptIdentity() {
    return this.fileIdentity;
  }
  private cursor = 0;
  private history?: { id: string; before: number };
  private gap = false;
  private turn: string | null = null;
  // Stop and MessageDisplay use separate hook processes. A final display
  // can arrive after Stop or even after the next prompt starts.
  private ended = new Set<string>();
  private eventPhase?: DeviceSession['phase'];
  private directory: DeviceSession['directory'];
  private readonly posts = new Map<string, string>();
  private lastSnapshot = '';
  private approvals = new Approvals(() => this.flush());
  private get memoryKey() {
    return 'claude:' + this.grant.view.installationId + ':' + this.sid;
  }
  get binding() {
    if (this.active?.address)
      return [
        this.memoryKey,
        this.grant.view.workspaceId,
        this.grant.identity,
        this.active.identity,
        this.active.address,
      ].join('|');
  }

  constructor(
    readonly sid: string,
    readonly grant: WorkspaceGrant,
    title: string | undefined,
    updated: number,
    private store: ClaudeStore,
    private publish: Emit,
    private readonly reportOrigin?: (origin: TopicOrigin) => void,
  ) {
    this.title = title ?? 'Claude Code · ' + sid.slice(0, 8);
    this.directory = sessionDirectory(grant, {});
    this.updated = updated;
    this.opened = store.wasOpened(this.memoryKey, grant.view.workspaceId);
  }

  /** File mtime and PID birth are not conversation timestamps. */
  catalogue(row: Transcript) {
    this.directory = markActivity(this.directory, row.lastActivityAt);
  }

  observe(next: Instance | null | undefined, enabled: boolean) {
    if (
      this.active?.identity !== next?.identity ||
      this.active?.address !== next?.address ||
      (next === null) !== (this.active === null)
    ) {
      const prior = this.binding;
      if (prior) this.store.claudeLink(prior, null);
      const partial = this.timeline.interrupt();
      this.approvals.clear();
      this.children.clear();
      this.ended.clear();
      this.posts.clear();
      this.turn = null;
      this.eventPhase = undefined;
      this.mode = undefined;
      this.selection = undefined;
      this.token = undefined;
      this.runtimeId = randomUUID();
      this.active = next;
      if (partial.length) this.flush(partial);
    } else if (next?.status !== this.active?.status) {
      this.eventPhase = undefined;
    }
    this.active = next;
    if (next) {
      this.observed = Date.now();
      this.title = this.titled ?? label(next.title, 512) ?? this.title;
      this.updated = Math.max(next.start, this.updated);
      if (!next.supported || !enabled) {
        this.children.clear();
        this.posts.clear();
        if (this.token && this.binding) this.store.claudeLink(this.binding, null);
        this.token = undefined;
        this.approvals.clear();
      } else if (!this.token && this.binding) this.token = this.store.claudeLink(this.binding);
    }
  }

  get state(): DeviceSession {
    const { installationId, workspaceId } = this.grant.view;
    const live = !!(this.opened && this.active?.supported && this.token);
    const claude = !this.opened
      ? 'catalog'
      : this.active === undefined
        ? 'history'
        : live
          ? 'live'
          : 'waiting';
    const approvals = live ? [...this.approvals.pending.values()].map((v) => v.item) : [];
    const phase = approvals.length ? 'approval' : (this.eventPhase ?? phaseFor(this.active));
    const turnId = ['active', 'approval', 'input'].includes(phase) ? this.turn : null;
    const send = live && (phase === 'idle' || (phase === 'active' && !!turnId));
    const controls = { ...this.timeline.controls };
    const rename = this.rename && (claude === 'history' || live);
    const subagents =
      live && turnId && this.children.size
        ? {
            dispatched: this.children.size,
            running: [...this.children.values()].filter(Boolean).length,
          }
        : undefined;
    if (this.selection) {
      const { model, effort, limit } = this.selection;
      if (controls.model !== model) delete controls.usage;
      controls.model = model;
      controls.source = 'current';
      if (effort) controls.effort = effort;
      if (limit)
        controls.usage = {
          ...controls.usage,
          at: controls.usage?.at ?? new Date(this.updated).toISOString(),
          limit,
        };
    }
    const mode = this.active === undefined ? this.timeline.mode : this.mode;
    return {
      installationId,
      workspaceId,
      nativeId: this.sid,
      runtimeId: this.runtimeId,
      phase,
      turnId,
      title: this.title,
      ...(this.directory && { directory: { ...this.directory, origin: live } }),
      updatedAt: new Date(this.updated).toISOString(),
      approvals,
      incomplete:
        !this.opened ||
        this.timeline.incomplete ||
        this.gap ||
        !!this.history ||
        claude === 'waiting' ||
        (phase === 'active' && !this.turn),
      capabilities: {
        claude,
        ...((rename || subagents) && {
          native: {
            ...(rename && { rename: true as const }),
            ...(subagents && { subagents }),
          },
        }),
        send,
        busySend: send ? 'native' : 'none',
        stop: false,
        approve: approvals.length > 0,
        resume: claude === 'history' && !!this.file && !!this.fileIdentity,
        ...(this.opened && {
          controls,
          access: { sandbox: 'unknown', approval: 'unknown', ...(mode && { claudeMode: mode }) },
          ...(this.history && { historyPage: this.history.id }),
        }),
      },
    };
  }
  get blocked() {
    return this.approvals.pending.size > 0;
  }
  receipts() {
    if (!this.file) throw Error('No native receipt source');
    return receiptReader(this.file, this.sid, this.grant.cwd);
  }
  approval(id: string) {
    return [...this.approvals.pending.values()].find(
      (p) => p.item.requestId === id && !p.call.signal.aborted,
    );
  }

  /** Initial and earlier pages do not change execution ownership. Earlier
   * controls/permissions never overwrite a current native observation. */
  private page(earlier = false) {
    if (!this.file || !existsSync(this.file)) {
      if (this.fileIdentity) throw Error('Missing transcript');
      return [];
    }
    const part = readSlice(this.file, this.sid, earlier ? { before: this.history!.before } : {});
    if (this.fileIdentity && this.fileIdentity !== part.identity)
      throw Error('Replaced transcript');
    const projection = earlier ? new Timeline() : this.timeline;
    const rows = projection.consume(part.rows, this.grant.cwd);
    this.gap ||= part.gap;
    if (!earlier) {
      this.fileIdentity = part.identity;
      this.cursor = part.next;
      if (
        this.active &&
        this.active.status !== 'idle' &&
        projection.prompt &&
        !this.ended.has(projection.prompt)
      )
        this.turn ??= projection.prompt;
    }
    this.history = part.start ? { before: part.start, id: randomUUID() } : undefined;
    return rows.messages;
  }

  ingest() {
    if (!this.file || !existsSync(this.file)) {
      if (this.fileIdentity) throw Error('Missing transcript');
      return [];
    }
    if (!this.fileIdentity) return this.page();
    const part = readSlice(this.file, this.sid, { from: this.cursor });
    if (part.identity !== this.fileIdentity) throw Error('Replaced transcript');
    this.cursor = part.next;
    this.gap ||= part.gap;
    const { messages } = this.timeline.consume(part.rows, this.grant.cwd);
    return messages;
  }

  open(historyPage?: string) {
    if (historyPage) {
      if (!this.opened || historyPage !== this.history?.id) return false;
      this.flush(this.page(true), [], true);
      return true;
    }
    const messages = this.opened && this.fileIdentity ? this.ingest() : this.page();
    this.opened = true;
    this.store.remember(this.memoryKey, this.grant.view.workspaceId);
    const partial = this.timeline.current();
    if (partial && !messages.some((m) => m.messageId === partial.messageId)) messages.push(partial);
    this.flush(messages, [], true);
    return true;
  }

  /** Returns true only for a still-open native permission dialog. */
  hook(event: Hook, call: Call) {
    if (
      !this.active?.supported ||
      event.address !== this.active.address ||
      typeof event.token !== 'string' ||
      !event.token ||
      event.token.length > 512 ||
      !this.binding
    )
      return false;
    const name = event.name;
    if (name === 'SubagentStart' || name === 'SubagentStop') {
      // Only an existing parent hook can establish or replace the inbox. A
      // delayed child event cannot rebind it, reopen a turn, or grant an approval.
      if (this.token !== event.token) return false;
      const child = label(event.child, 128);
      if (!this.turn || event.prompt !== this.turn || !child || !this.opened) return false;
      if (!this.children.has(child) && this.children.size >= 256) return false;
      if (this.children.get(child) !== false) this.children.set(child, name === 'SubagentStart');
      this.flush();
      return false;
    }
    if (this.token !== event.token) {
      this.children.clear();
      this.posts.clear();
      this.store.claudeLink(this.binding, event.token);
      this.token = event.token;
    }
    const now = Date.now();
    const outcomes: RemoteTurnOutcome[] = [];
    if (name !== 'Notification' && name !== 'SessionStart') this.updated = now;
    const messages: Messages =
      this.opened || name === 'MessageDisplay' || name === 'PermissionRequest' ? this.ingest() : [];
    const prompt = identifier(event.prompt);
    if (prompt && this.ended.has(prompt)) {
      // Keep the just-committed transcript even when this callback is late.
      // Never attach it to a completed turn and resurrect its approval UI.
      this.flush(messages);
      return false;
    }
    if (prompt && name === 'UserPromptSubmit' && this.turn && this.turn !== prompt) {
      this.approvals.clear();
      this.rememberEnd(this.turn);
      this.turn = null;
    }
    if (prompt && !this.turn && name !== 'Notification' && name !== 'SessionStart') {
      this.turn = prompt;
    }
    if (prompt && this.turn && prompt !== this.turn) {
      this.flush(messages);
      return false;
    }
    if (prompt && name !== 'Notification' && name !== 'SessionStart')
      this.directory = markActivity(this.directory, now);
    const toolId = label(event.toolId);
    if (
      name === 'PreToolUse' &&
      toolId &&
      prompt &&
      this.opened &&
      event.tool === chamberPostTool &&
      this.posts.size < 64
    )
      this.posts.set(toolId, prompt);
    const completed =
      toolId && (name === 'PostToolUse' || name === 'PostToolUseFailure')
        ? this.posts.get(toolId)
        : undefined;
    if (completed && toolId) this.posts.delete(toolId);
    if (event.mode !== undefined) this.mode = permission(event.mode);
    const model = label(event.model);
    if (model) {
      const effort = label(event.effort);
      const limit =
        typeof event.limit === 'number' && Number.isSafeInteger(event.limit) && event.limit > 0
          ? event.limit
          : undefined;
      this.selection = { model, effort, limit };
    }
    let held = false;
    if (name === 'UserPromptSubmit' || name === 'PreToolUse' || name === 'MessageDisplay') {
      this.eventPhase = 'active';
      if (name === 'PreToolUse' && prompt === this.turn) this.approvals.before(event);
      if (name === 'MessageDisplay') {
        const row = this.timeline.display(event, new Date(now).toISOString());
        if (row) messages.push(row);
      }
    }
    if (name === 'PermissionRequest' && this.turn && prompt) {
      held = this.approvals.offer(event, call, this.turn);
    }
    if (name === 'PostToolUse' || name === 'PostToolUseFailure')
      this.approvals.finish(event.toolId);
    if (name === 'Interrupt' || name === 'Stop' || name === 'StopFailure') {
      this.approvals.clear();
      if (this.turn) {
        this.rememberEnd(this.turn);
        outcomes.push({
          turnId: this.turn,
          status: name === 'Stop' ? 'completed' : name === 'Interrupt' ? 'interrupted' : 'failed',
        });
      }
      this.turn = null;
      this.eventPhase = 'idle';
      if (name !== 'Stop') messages.push(...this.timeline.interrupt());
    }
    this.flush(messages, outcomes);
    // A PostToolUse alone cannot create a return address. The paired
    // PreToolUse must still belong to this native prompt, token and process.
    if (
      completed &&
      completed === prompt &&
      prompt === this.turn &&
      name === 'PostToolUse' &&
      event.tool === chamberPostTool &&
      !call.signal.aborted
    ) {
      const origin = liveOrigin(this.state, event.receipt);
      if (origin) this.reportOrigin?.(origin);
    }
    return held;
  }

  private rememberEnd(prompt: string) {
    this.children.clear();
    this.posts.clear();
    this.ended.add(prompt);
    if (this.ended.size > 64) this.ended.delete(this.ended.values().next().value!);
  }

  refresh(force = false) {
    const messages = this.opened ? this.ingest() : [];
    this.flush(messages, [], force);
  }
  /** Frame limits are in UTF-8 bytes, including JSON escaping. Keep adjacent
   * stream and commit updates on one message ID even during catch-up. */
  private flush(rows: Messages = [], outcomes: RemoteTurnOutcome[] = [], force = false) {
    const session = this.state;
    const fingerprint = JSON.stringify(session);
    const messages = this.opened ? [...new Map(rows.map((m) => [m.messageId, m])).values()] : [];
    if (!force && this.lastSnapshot === fingerprint && !messages.length && !outcomes.length) return;
    this.lastSnapshot = fingerprint;
    let batch: RemoteMessage[] = [],
      bytes = 0;
    for (const row of messages) {
      const size = Buffer.byteLength(JSON.stringify(row));
      if (batch.length && (batch.length >= 140 || bytes + size > 240 * 1024)) {
        this.publish({ session, messages: batch });
        batch = [];
        bytes = 0;
      }
      batch.push(row);
      bytes += size;
    }
    this.publish({ session, messages: batch, ...(outcomes.length && { turnOutcomes: outcomes }) });
  }
  close() {
    this.children.clear();
    this.rename = false;
    this.approvals.clear();
    this.token = undefined;
  }
}
