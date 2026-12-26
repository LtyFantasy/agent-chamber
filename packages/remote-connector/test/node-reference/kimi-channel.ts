/**
 * AGENT-CODE-HOOK | Remote Harness §4、§9.2、§12.17、§12.24
 * 仅附着主 Agent，不加载另一个执行实例。快照只用于阅读，不能证明谁发了帖子。
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import {
  nativeTitleSchema,
  supportsNative,
  type DeviceSession,
  type RemoteAction,
  type SessionUpdate,
} from '@agent-chamber/remote-protocol';
import { chamberOriginProof, chamberPostTool, type TopicOrigin } from './topic-origin';
import { KapHost, record, type KapRecord } from './kimi-kap';
import { KimiProjection } from './kimi-projection';
import { freshKimiGoal } from './kimi-native';
import { KimiCompaction, kimiModels, profileMatches, profilePatch } from './kimi-controls';
import { KimiMedia } from './kimi-media';
import type { WorkspaceGrant } from './pairing';
import type { MediaRelay } from './media-relay';
import type { RemoteSettingChange } from '@agent-chamber/remote-protocol';

type Publish = (update: SessionUpdate) => Promise<void>;

/** The exact native MCP event supplies the envelope. No text, display, arguments or historical receipt. */
export function kimiOrigin(state: DeviceSession, event: KapRecord): TopicOrigin | undefined {
  if (
    event.type !== 'item.ended' ||
    event.agent_id !== 'main' ||
    event.session_id !== state.nativeId ||
    state.phase !== 'active' ||
    !state.turnId ||
    event.turn_id !== state.turnId
  )
    return;
  const item = record(event.item);
  if (
    item.type !== 'tool_call' ||
    item.status !== 'ended' ||
    item.outcome !== 'completed' ||
    item.error != null ||
    item.name !== chamberPostTool ||
    typeof item.output !== 'string' ||
    item.output.length > 256 * 1024
  )
    return;
  return chamberOriginProof(state, { content: [{ type: 'text', text: item.output }] });
}

/** A single subscription has a bounded lifetime and belongs to exactly one host and thread. */
export class KimiChannel {
  private readonly projection: KimiProjection;
  readonly media?: KimiMedia;
  private compaction?: KimiCompaction;
  private modelsAt = 0;
  private readonly socket: WebSocket;
  private confirmed = 0;
  private version = 0;
  private closed = false;
  private refreshing?: Promise<void>;
  private refresher?: NodeJS.Timeout;
  private readonly accepted = new Map<string, string>();
  private readonly pending = new Set<string>();
  private readonly requestId = randomUUID();
  private subscribed = false;
  private lastPong = Date.now();
  private flushTimer?: NodeJS.Timeout;
  private partial?: SessionUpdate;

  constructor(
    private readonly host: KapHost,
    initial: DeviceSession,
    private readonly publish: Publish,
    private readonly inScope: (detail?: KapRecord) => boolean,
    private readonly lost: () => void,
    private readonly report?: (origin: TopicOrigin) => void,
    files?: { grant: WorkspaceGrant; relay: MediaRelay },
  ) {
    if (files)
      this.media = new KimiMedia(
        files.grant,
        initial,
        host,
        files.relay,
        (message) => this.emit([{ session: this.state, messages: [message] }]),
        () => this.alive(),
      );
    this.projection = new KimiProjection(initial, this.media);
    this.socket = host.subscribe();
    this.socket.on('error', () => this.fail());
    this.socket.on('close', () => this.fail());
    this.socket.on('pong', () => {
      this.lastPong = Date.now();
    });
    this.socket.on('open', () => {
      if (!this.alive()) return this.fail();
      this.socket.send(
        JSON.stringify({
          type: 'subscribe',
          request_id: this.requestId,
          session_id: initial.nativeId,
          agent_ids: ['main'],
        }),
      );
    });
    this.socket.on('message', (data) => {
      try {
        this.consume(record(JSON.parse(data.toString())));
      } catch {
        this.fail();
      }
    });
  }
  get state() {
    return this.projection.state;
  }
  /** pending 流先于界面快照到达，不能只检查已经渲染的审批。 */
  get handoverBlocked() {
    return (
      !this.closed &&
      (!!this.compaction ||
        this.pending.size > 0 ||
        this.state.phase === 'approval' ||
        this.state.phase === 'input' ||
        this.state.approvals.length > 0)
    );
  }
  get ready() {
    return this.projection.ready && this.alive() && this.socket.readyState === WebSocket.OPEN;
  }
  get observedAt() {
    return this.confirmed;
  }
  get route() {
    return 'sessions/' + this.state.nativeId;
  }
  private alive() {
    return !this.closed && this.inScope();
  }

  async waitForSnapshot() {
    const deadline = Date.now() + 6000;
    while (!this.ready && this.alive() && Date.now() < deadline) await delay(25);
    if (!this.ready) throw new Error('No KAP snapshot');
    await Promise.all([this.refresh(), this.reloadModels()]);
    if (!this.ready) throw new Error('KAP detached');
  }

  /** Offer only the configured options. A model-list failure must not prevent reading a thread. */
  async reloadModels() {
    this.modelsAt = Date.now();
    const models = await kimiModels(this.host).catch(() => []);
    if (this.ready) this.emit(this.projection.configure({ models }));
  }

  /** Profile revisions order the HTTP result and WS updates even if the latter arrive first. */
  async configure(change: RemoteSettingChange) {
    const result = await this.host.api(this.route + '/profile', {
      agent_config: profilePatch(change),
    });
    // Desktop 2.10.1 returns a compact session (no client_kind) on profile writes.
    // Re-read the full identity from the same host before acknowledging the new settings.
    const changed = record(result.session);
    if (!this.ready || changed.id !== this.state.nativeId || changed.archived !== false)
      throw new Error('Unexpected profile target');
    const detail = await this.host.api(this.route);
    if (
      !this.ready ||
      !this.inScope(detail) ||
      changed.workspace_id !== detail.workspace_id ||
      changed.cwd !== detail.cwd ||
      changed.workspace_root !== detail.workspace_root
    )
      throw new Error('Unverified session');
    const agent = record(result.agent);
    if (!Number.isSafeInteger(agent.profile_revision)) throw new Error('Missing profile revision');
    this.emit(
      this.projection.ingest({
        ...agent,
        type: 'agent',
        agent_id: 'main',
        session_id: this.state.nativeId,
      }),
    );
    return profileMatches(this.state, change);
  }

  async compact(commandId: string) {
    const pending = new KimiCompaction(commandId, (progress) => {
      if (this.compaction !== pending || !this.ready) return;
      this.emit(this.projection.configure({ compaction: progress }));
      if (progress.status !== 'running') this.compaction = undefined;
    });
    this.compaction = pending;
    try {
      const ack = await this.host.api(this.route + ':compact', { prompt_id: commandId });
      if (!this.ready || ack.prompt_id !== commandId || ack.accepted_as !== 'compact')
        throw new Error('Unconfirmed compaction');
      pending.admit();
    } catch (err) {
      pending.close();
      this.compaction = undefined;
      throw err;
    }
  }

  /** The HTTP acknowledgement identifies the session but carries no goal state. Only a
   * matching main-agent frame (or an explicit clear) proves the requested transition. */
  async changeNative(
    action: Extract<RemoteAction, { kind: 'rename' | 'goal' }>,
    live: () => boolean,
    submitted: () => void,
  ) {
    const writable = () =>
      live() &&
      this.ready &&
      !this.handoverBlocked &&
      !!this.confirmed &&
      supportsNative(this.state, action);
    if (!writable()) return false;
    if (action.kind === 'rename' && !nativeTitleSchema.safeParse(action.title).success)
      return false;
    const native = this.projection.native;
    const turn = this.state.turnId;
    const [head, fresh] = await Promise.all([
      this.checkTurn(turn),
      action.kind === 'goal' ? freshKimiGoal(this.host, this.state.nativeId) : undefined,
    ]);
    if (!head || !writable() || this.state.turnId !== turn || (fresh && !native.matches(fresh)))
      return false;
    submitted();
    const result = await this.host.api(
      this.route + '/profile',
      action.kind === 'rename'
        ? { title: action.title }
        : { agent_config: { goal_control: action.operation } },
    );
    const changed = record(result.session);
    if (!live() || !this.ready || !this.inScope(changed)) throw Error('Unexpected profile target');
    const confirmed = () =>
      action.kind === 'rename'
        ? changed.title === action.title && this.state.title === action.title
        : !!fresh && native.applied(fresh, action.operation);
    // A queued WS update may arrive just before or after the HTTP response.
    const until = Date.now() + 2500;
    do {
      if (!this.ready || !live()) break;
      await this.refresh().catch(() => {
        throw Error('Unconfirmed Kimi profile');
      });
      if (this.ready && live() && this.confirmed && confirmed()) {
        this.flush();
        await this.publish({ session: this.state, messages: [] });
        if (this.ready && live() && confirmed()) return true;
        break;
      }
      await delay(75);
    } while (Date.now() < until);
    throw Error('Unconfirmed Kimi update');
  }

  /** Only known opener IDs prove a send started a specific new turn. */
  async opener(prompt: string) {
    const deadline = Date.now() + 1200;
    while (!this.accepted.has(prompt) && this.ready && Date.now() < deadline) await delay(25);
    return this.accepted.get(prompt);
  }

  private consume(event: KapRecord) {
    if (this.closed) return;
    // KAP 2.10.2 also sends an application heartbeat every 10 seconds.
    // This response keeps the subscription open. Only a WebSocket pong can
    // satisfy the local transport watchdog, never an untrusted JSON frame.
    if (event.type === 'ping') {
      this.socket.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    if (event.type === 'response' && event.request_id === this.requestId) {
      if (event.code !== 0) return this.fail();
      this.subscribed = true;
      return;
    }
    if (!this.subscribed) return;
    if (event.type === 'session') {
      const detail = record(event.session);
      if (detail.id !== this.state.nativeId) return;
      if (!this.inScope(detail)) return this.fail();
      // Only the ordered live host record plus its pending-interaction stream can clear
      // an approval before the following tool completion. No synthetic source observations.
      if (
        this.ready &&
        detail.pending_interaction === 'none' &&
        this.pending.size === 0 &&
        detail.activity === 'turn'
      ) {
        this.emit(this.projection.reconcile(detail, { items: [] }));
      }
      this.changed();
      return;
    }
    if (event.session_id !== this.state.nativeId || event.agent_id !== 'main') return;
    if (event.type === 'turns.failed') return this.fail();
    if (event.type === 'interaction' && typeof event.interaction_id === 'string') {
      if (event.status === 'pending') this.pending.add(event.interaction_id);
      if (event.status === 'ended') this.pending.delete(event.interaction_id);
    }
    const live = this.ready;
    if (live) this.compaction?.event(event);
    this.emit(this.projection.ingest(event), event.type === 'item.delta');
    if (event.type === 'item.ended' && live && event.turn_id === this.state.turnId) {
      const item = record(event.item);
      if (
        item.type === 'user_message' &&
        item.placement === 'opener' &&
        typeof event.turn_id === 'string' &&
        item.outcome === 'completed' &&
        record(item.origin).kind === 'user' &&
        Array.isArray(item.prompt_ids)
      ) {
        for (const id of item.prompt_ids)
          if (typeof id === 'string' && id.length < 100) {
            this.accepted.set(id, event.turn_id);
            if (this.accepted.size > 64) this.accepted.delete(this.accepted.keys().next().value!);
          }
      }
      const proof = kimiOrigin(this.state, event);
      if (proof && this.alive()) this.report?.(proof);
    }
    if (
      ['turns', 'turn.started', 'turn.ended', 'agent', 'interaction', 'queue'].includes(
        String(event.type),
      )
    )
      this.changed();
  }

  /** Merge only adjacent deltas for the same native item. Publish final state before any receipt. */
  private emit(updates: SessionUpdate[], partial = false) {
    for (const update of updates) {
      if (partial && update.messages.length === 1) {
        if (this.partial?.messages[0].messageId !== update.messages[0].messageId) this.flush();
        this.partial = update;
        this.flushTimer ??= setTimeout(() => this.flush(), 80);
      } else {
        this.flush();
        this.forward(update);
      }
    }
  }
  private flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const update = this.partial;
    this.partial = undefined;
    if (update) this.forward(update);
  }
  private forward(update: SessionUpdate) {
    if (!this.alive()) return this.fail();
    void this.publish(update).catch(() => this.fail());
  }
  private changed() {
    this.version++;
    this.confirmed = 0;
    if (!this.ready || this.refresher) return;
    this.refresher = setTimeout(() => {
      this.refresher = undefined;
      void this.refresh().catch(() => this.fail());
    }, 80);
  }

  /** A new state event fences the in-flight HTTP read. Never let the stale pair report idle. */
  async refresh() {
    if (!this.ready) return;
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.sync().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }
  private async sync() {
    if (Date.now() - this.lastPong > 24000) throw new Error('KAP heartbeat expired');
    this.socket.ping();
    if (this.modelsAt && Date.now() - this.modelsAt > 60000) void this.reloadModels();
    const version = this.version;
    const [detail, inbox] = await Promise.all([
      this.host.api(this.route),
      this.host.api(this.route + '/interactions'),
    ]);
    if (!this.ready || !this.inScope(detail)) throw new Error('KAP session moved');
    if (version !== this.version) {
      this.changed();
      return;
    }
    this.emit(this.projection.reconcile(detail, inbox));
    this.confirmed = Date.now();
  }
  /** KAP cancel has no atomic target-turn parameter. Re-read the native head immediately before writes. */
  async checkTurn(expected: string | null) {
    const version = this.version;
    const data = await this.host.api(this.route + '/agents/main/turns?page_size=1');
    if (
      !this.ready ||
      version !== this.version ||
      !this.confirmed ||
      this.state.turnId !== expected ||
      !Array.isArray(data.turns)
    )
      return false;
    const head = data.turns.length === 0 ? undefined : record(data.turns.at(-1));
    return expected
      ? head?.status === 'running' && head.turn_id === expected
      : !head || head.status === 'ended';
  }
  private fail() {
    if (!this.closed) {
      this.close();
      this.lost();
    }
  }
  close() {
    this.closed = true;
    this.confirmed = 0;
    clearTimeout(this.refresher);
    clearTimeout(this.flushTimer);
    this.compaction?.close();
    this.media?.clear();
    this.socket.terminate();
  }
}
