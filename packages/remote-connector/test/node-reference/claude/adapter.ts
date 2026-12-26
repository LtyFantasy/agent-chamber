/**
 * AGENT-CODE-HOOK | Remote Harness §4、§6.2、§9、§12.25、§12.29
 * Subscribe to the native CLI's own hooks. The CLI is the sole executor.
 * Never attach a TUI, change a provider, approve workspace trust or retry input.
 */
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as yieldIO, setTimeout as delay } from 'node:timers/promises';
import { planSend, type HarnessAdapter } from '@agent-chamber/harness-core';
import {
  OBSERVATION_LIMIT,
  canResumeClaude,
  creationModes,
  needsAccessConfirmation,
  supportsCreation,
  supportsNative,
  topicReminder,
  type DeviceCommand,
  type DeviceReceipt,
  type RemoteObservation,
} from '@agent-chamber/remote-protocol';
import { allows, directory, type WorkspaceGrant } from '../pairing';
import type { ResolveProject } from '../discovery';
import { listenHooks, type Call } from './wire';
import { configureHooks, defaultClaudeHome, dropTicket, hooksCurrent } from './hooks';
import {
  candidates,
  identifier,
  object,
  summarize,
  transcriptPath,
  type Transcript,
} from './history';
import {
  agents,
  background,
  cliPath,
  post,
  runtimes,
  sameDirectory,
  type Instance,
} from './native';
import { verifyTitle } from './title';
import { ClaudeSession, type ClaudeStore } from './session';
import type { TopicOrigin } from '../topic-origin';

export class ClaudeAdapter implements HarnessAdapter {
  private closed = false;
  private scanning = false;
  private bin?: string;
  private bridge?: Awaited<ReturnType<typeof listenHooks>>;
  private folder?: string;
  private timer?: NodeJS.Timeout;
  private settle?: NodeJS.Timeout;
  private watcher?: FSWatcher;
  private catalogAt = 0;
  private catalog = new Map<string, string>();
  private busy = new Set<string>();
  private entries = new Map<string, ClaudeSession>();
  private publish!: Parameters<HarnessAdapter['start']>[0];

  constructor(
    private grants: WorkspaceGrant[],
    private store: ClaudeStore,
    private lost: () => void,
    private resolve?: ResolveProject,
    private log?: (event: string) => void,
    private home = defaultClaudeHome(),
    private readonly reportOrigin?: (origin: TopicOrigin) => void,
  ) {}

  get workspaces() {
    return this.grants.filter((g) => allows(g, g.cwd)).map((g) => g.view);
  }
  async start(publish: Parameters<HarnessAdapter['start']>[0]) {
    this.publish = publish;
  }
  handoverBlocked() {
    return this.busy.size > 0 || [...this.entries.values()].some((e) => e.blocked);
  }

  private allowed(e: ClaudeSession) {
    return !this.closed && this.entries.get(e.sid) === e && allows(e.grant, e.grant.cwd);
  }

  private register(
    sid: string,
    cwd: string,
    title: string | undefined,
    updated: number,
    path?: string,
  ) {
    const old = this.entries.get(sid);
    if (old) {
      if (
        !this.allowed(old) ||
        !allows(old.grant, cwd) ||
        (path && old.file && !sameDirectory(path, old.file))
      )
        return;
      if (path) old.file = path;
      if (title) old.title = title;
      old.updated = Math.max(old.updated, updated);
      return old;
    }
    const grant = this.resolve ? this.resolve(cwd) : this.grants.find((g) => allows(g, cwd));
    if (!grant || !allows(grant, cwd)) return;
    const entry: ClaudeSession = new ClaudeSession(
      sid,
      grant,
      title,
      updated,
      this.store,
      (update) => {
        if (this.allowed(entry)) void this.publish(update).catch(this.lost);
      },
      (origin) => {
        if (this.allowed(entry)) this.reportOrigin?.(origin);
      },
    );
    entry.file = path;
    this.entries.set(sid, entry);
    return entry;
  }
  private watchInstances() {
    const folder = join(this.home, 'sessions');
    if (this.watcher || !existsSync(folder)) return;
    directory(folder);
    try {
      this.watcher = watch(folder, () => {
        if (this.closed || this.settle) return;
        this.settle = setTimeout(() => {
          this.settle = undefined;
          try {
            if (!this.closed) this.reconcile();
          } catch {
            this.log?.('claude_waiting');
          }
        }, 180);
      });
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      /* The periodic scan still detects launches and exits. */
    }
  }

  private get listening() {
    return (
      !!this.bridge &&
      !!this.folder &&
      hooksCurrent(this.home, this.bridge.ticket, this.store.streamId)
    );
  }
  private reconcile() {
    const all = runtimes(this.home);
    const enabled = this.listening;
    for (const row of all.values()) {
      if (row) this.register(row.id, row.cwd, undefined, row.start);
    }
    for (const entry of this.entries.values()) {
      if (!this.allowed(entry)) continue;
      const next = all.get(entry.sid);
      if (!next && !entry.active && next === entry.active) continue;
      try {
        entry.observe(next && !allows(entry.grant, next.cwd) ? null : next, enabled);
        entry.refresh();
      } catch {
        this.invalidate(entry);
      }
    }
    const bindings = [...this.entries.values()].flatMap((e) =>
      enabled && e.binding && e.token && this.allowed(e) ? [e.binding] : [],
    );
    this.store.pruneClaudeLinks(bindings);
    return all.size;
  }

  private invalidate(entry: ClaudeSession) {
    if (!this.allowed(entry)) return;
    entry.observe(null, false);
    entry.close();
    const session = entry.state;
    void this.publish({ session, messages: [] }).catch(this.lost);
  }

  /** The registry is only an occupancy hint until a hook attests to the same
   * profile, ID, project and pipe. Never read a peer token out of a PID file. */
  private receive(input: unknown, call: Call) {
    let held = false;
    try {
      const event = object(input),
        sid = identifier(event.sid);
      if (!sid || this.closed || !this.listening || typeof event.cwd !== 'string') return;
      if (event.name === 'SessionEnd') {
        this.watchInstances();
        return;
      }
      const active = runtimes(this.home).get(sid);
      if (
        !active?.supported ||
        active.address !== event.address ||
        !sameDirectory(event.cwd, active.cwd)
      )
        return;
      const path = transcriptPath(this.home, event.path, sid);
      if (!path) return;
      const e = this.register(sid, active.cwd, undefined, active.start, path);
      if (!e) return;
      e.observe(active, true);
      held = e.hook(event, call);
      this.watchInstances();
    } catch {
      this.log?.('claude_hook_skipped');
    } finally {
      if (!held) call.reply();
    }
  }

  private async history() {
    const seen = new Map<string, string>();
    let n = 0;
    for (const file of candidates(this.home)) {
      if (++n % 16 === 0) await yieldIO();
      if (this.closed) return;
      const stamp = file.size + ':' + file.updated;
      seen.set(file.path, stamp);
      if (this.catalog.get(file.path) === stamp) continue;
      let row: Transcript | undefined;
      try {
        row = summarize(file);
      } catch {
        continue;
      }
      if (!row) continue;
      const e = this.register(row.sid, row.cwd, row.title, row.updated, row.path);
      if (!e) continue;
      e.catalogue(row);
      try {
        e.refresh();
        if (e.opened && !this.busy.has(e.sid)) {
          await verifyTitle(this.home, e);
          if (this.allowed(e)) e.refresh();
        }
      } catch {
        this.invalidate(e);
      }
    }
    this.catalog = seen;
  }

  /** Session files change on native state transitions. No CLI polling while
   * idle. A low-frequency reconciliation is the fallback for missed watches. */
  async discover() {
    if (this.closed || this.scanning) return;
    this.scanning = true;
    clearTimeout(this.timer);
    let interval = 60000;
    try {
      const bin = cliPath();
      if (!bin || !existsSync(this.home)) {
        if (this.bin) this.lost();
        return;
      }
      directory(this.home);
      this.bin = bin;
      if (!this.bridge) {
        const bridge = await listenHooks((input, call) => this.receive(input, call));
        if (this.closed) {
          bridge.close();
          return;
        }
        this.bridge = bridge;
        try {
          this.folder = configureHooks(this.home, bridge.ticket, this.store.streamId);
        } catch {
          this.log?.('claude_hooks_unavailable');
        }
        if (!this.folder) {
          bridge.close();
          this.bridge = undefined;
        } else this.log?.('claude_ready');
      }
      this.watchInstances();
      if (this.reconcile()) interval = 10000;
      if (Date.now() - this.catalogAt > 60000) {
        this.catalogAt = Date.now();
        await this.history();
      }
    } catch {
      if (!this.closed) this.log?.('claude_waiting');
    } finally {
      this.scanning = false;
      if (!this.closed) this.timer = setTimeout(() => void this.discover(), interval);
    }
  }
  announce() {
    for (const e of this.entries.values())
      if (this.allowed(e)) {
        try {
          e.refresh(true);
        } catch {
          this.invalidate(e);
        }
      }
  }
  presence() {
    const result: RemoteObservation[] = [];
    for (const e of this.entries.values()) {
      if (
        !e.opened ||
        !e.token ||
        this.busy.has(e.sid) ||
        !this.allowed(e) ||
        Date.now() - e.observed > 20000
      )
        continue;
      const s = e.state;
      if (
        s.capabilities.claude !== 'live' ||
        s.phase === 'unknown' ||
        s.phase !==
          (e.active?.status === 'idle'
            ? 'idle'
            : e.active?.status === 'busy'
              ? 'active'
              : s.approvals.length
                ? 'approval'
                : 'input')
      )
        continue;
      const { installationId, workspaceId, runtimeId, nativeId, phase, turnId } = s;
      result.push({
        installationId,
        workspaceId,
        runtimeId,
        nativeId,
        phase,
        turnId,
        observedAt: new Date(e.observed).toISOString(),
      });
      if (result.length >= OBSERVATION_LIMIT) break;
    }
    return result;
  }

  /** Verify the official catalog again before creating or resuming. A changed
   * owner is a conflict, never an instruction to launch a replacement. */
  private async launch(
    command: DeviceCommand,
    valid: () => boolean,
    e?: ClaudeSession,
  ): Promise<DeviceReceipt> {
    const { commandId, action } = command;
    const reject = (reason: string): DeviceReceipt => ({ commandId, state: 'rejected', reason });
    const unknown: DeviceReceipt = { commandId, state: 'unknown' };
    const bin = this.bin;
    if (!bin || !this.listening || command.notification) return reject('unavailable');
    const grant =
      action.kind === 'create'
        ? this.grants.find(
            (g) =>
              g.view.installationId === action.installationId &&
              g.view.workspaceId === action.workspaceId,
          )
        : e?.grant;
    if (!grant || !allows(grant, grant.cwd)) return reject('workspace');
    if (action.kind === 'create') {
      if (
        command.target ||
        !supportsCreation(
          { ...grant.view, createAccessModes: creationModes('claude-code') },
          action.access,
        )
      )
        return reject('unsupported');
    } else if (
      action.kind !== 'open' ||
      !action.resume ||
      action.historyPage ||
      !e ||
      e.blocked ||
      !canResumeClaude(e.state) ||
      !e.file ||
      !existsSync(e.file)
    )
      return reject('unavailable');
    const before = await agents(bin, grant.cwd);
    if (e) {
      e.refresh();
      if (
        before.some((a) => a.sessionId === e.sid) ||
        runtimes(this.home).has(e.sid) ||
        !canResumeClaude(e.state) ||
        e.runtimeId !== command.target?.runtimeId
      )
        return reject('occupied');
    }
    if (!valid() || !allows(grant, grant.cwd) || !this.listening) return reject('expired');
    const result = await background(bin, grant.cwd, {
      resume: e?.sid,
      mode: action.kind === 'create' ? action.access : undefined,
    });
    if (result.untrusted) return reject('claude_untrusted');
    if (!result.job) return unknown;
    for (let i = 0; i < 12 && valid(); i++) {
      const list = await agents(bin, grant.cwd);
      const matches = list.filter((row) => row.id === result.job && row.kind === 'background');
      const row = matches[0];
      if (matches.length > 1) return unknown;
      if (row) {
        if (
          !valid() ||
          !allows(grant, row.cwd) ||
          (e && e.sid !== row.sessionId) ||
          (!e && before.some((b) => b.sessionId === row.sessionId))
        )
          return unknown;
        this.reconcile();
        const item = this.entries.get(row.sessionId);
        // The job is listed before its process starts. A missing PID on both
        // sides is not an identity match. Wait for the native hook handshake.
        if (
          item?.active &&
          Number.isSafeInteger(row.pid) &&
          item.active.pid === row.pid &&
          item.token &&
          item.grant === grant &&
          this.allowed(item)
        ) {
          if (!item.open() || !valid()) return unknown;
          const { installationId, workspaceId, nativeId, runtimeId } = item.state;
          if (
            e &&
            (runtimeId === command.target?.runtimeId || item.state.capabilities.claude !== 'live')
          )
            return unknown;
          return {
            commandId,
            state: 'applied',
            ...(e
              ? { resumedRuntimeId: runtimeId }
              : { created: { installationId, workspaceId, nativeId, runtimeId } }),
          };
        }
      }
      await delay(200);
    }
    return unknown;
  }

  private same(e: ClaudeSession, runtimeId: string, instance?: Instance | null) {
    return (
      this.allowed(e) &&
      runtimeId === e.runtimeId &&
      !!e.active?.supported &&
      e.active.identity === instance?.identity &&
      e.active.address === instance.address &&
      !!e.token &&
      this.listening &&
      allows(e.grant, instance.cwd)
    );
  }

  async execute(command: DeviceCommand, current = () => true): Promise<DeviceReceipt> {
    const { action, target, commandId, notification } = command;
    const reject = (reason: string): DeviceReceipt => ({ commandId, state: 'rejected', reason });
    const unknown: DeviceReceipt = { commandId, state: 'unknown' };
    const valid = () => !this.closed && current() && Date.parse(command.expiresAt) > Date.now();
    if (!valid() || !this.bin) return reject('unavailable');
    const id = target?.nativeId ?? 'create';
    if (this.busy.has(id)) return reject('busy');
    this.busy.add(id);
    try {
      if (action.kind === 'create') return await this.launch(command, valid);
      const e = this.entries.get(id);
      if (
        !target ||
        !e ||
        !this.allowed(e) ||
        e.grant.view.workspaceId !== target.workspaceId ||
        e.grant.view.installationId !== target.installationId ||
        e.runtimeId !== target.runtimeId
      )
        return reject('stale_turn');
      const latest = () => runtimes(this.home).get(id);
      const running = latest();
      e.observe(running && !allows(e.grant, running.cwd) ? null : running, this.listening);
      if (e.runtimeId !== target.runtimeId) {
        e.refresh();
        return reject('stale_turn');
      }
      if (action.kind === 'open' && !notification) {
        if (action.resume) return await this.launch(command, valid, e);
        if (!e.open(action.historyPage)) return reject('history_unavailable');
        if (!action.historyPage) {
          await verifyTitle(this.home, e);
          if (this.allowed(e)) e.refresh();
        }
        return { commandId, state: 'applied' };
      }
      if (action.kind === 'rename' && !notification) {
        const fresh = () => {
          const instance = latest();
          return (
            valid() &&
            this.allowed(e) &&
            e.runtimeId === target.runtimeId &&
            !e.blocked &&
            (running === undefined
              ? instance === undefined
              : this.same(e, target.runtimeId, instance) &&
                ['idle', 'busy'].includes(instance!.status))
          );
        };
        if (!fresh() || !supportsNative(e.state, action)) return reject('unavailable');
        const before = await verifyTitle(this.home, e);
        if (!before || !fresh() || !supportsNative(e.state, action)) {
          if (this.allowed(e)) e.refresh();
          return reject('stale_target');
        }
        await before.sdk.renameSession(id, action.title, { dir: before.dir });
        if (!fresh()) return unknown;
        const after = await verifyTitle(this.home, e);
        if (
          !after ||
          !fresh() ||
          after.identity !== before.identity ||
          after.title !== action.title
        )
          return unknown;
        e.refresh(true);
        return { commandId, state: 'applied' };
      }
      if (action.kind !== 'send' && action.kind !== 'approve') return reject('unsupported');
      e.refresh();
      const s = e.state;
      const fresh = () =>
        valid() &&
        this.same(e, target.runtimeId, latest()) &&
        e.state.turnId === action.expectedTurnId;
      if (!fresh() || !e.opened || !running?.address) return reject('stale_turn');
      if (action.kind === 'approve') {
        if (notification || !s.capabilities.approve || running.status !== 'waiting')
          return reject('unavailable');
        const ask = e.approval(action.requestId);
        if (
          !ask ||
          !ask.item.decisions.includes(action.decision) ||
          ask.item.turnId !== action.expectedTurnId
        )
          return reject('stale_turn');
        const read = e.receipts();
        ask.call.reply(action.decision === 'accept' ? 'allow' : 'deny');
        for (let i = 0; i < 38 && valid(); i++) {
          await delay(85);
          if (!valid() || !this.same(e, target.runtimeId, latest())) return unknown;
          e.refresh();
          const receipt = read()?.decisions.find((d) => d.toolId === ask.tool);
          if (receipt)
            return receipt.source === 'hook' &&
              receipt.choice === (action.decision === 'accept' ? 'accept' : 'reject')
              ? { commandId, state: 'applied' }
              : reject('stale_turn');
        }
        return unknown;
      }
      if (
        notification &&
        (action.text !== topicReminder(notification) ||
          needsAccessConfirmation(s.capabilities.access) ||
          action.confirmUnknownAccess)
      )
        return reject('unsupported');
      if (!action.text.trim() || action.attachments || action.text.trim() === '/compact')
        return reject('unsupported');
      const plan = planSend(s, action);
      if ('error' in plan) return reject(plan.error);
      if (needsAccessConfirmation(s.capabilities.access) && !action.confirmUnknownAccess)
        return reject('access_confirmation_required');
      const mode = s.capabilities.access?.claudeMode;
      const status = s.phase === 'idle' ? 'idle' : 'busy';
      if (running.status !== status) return reject('stale_turn');
      let read: ReturnType<ClaudeSession['receipts']> | undefined;
      const written = await post(running.address, e.token!, action.text, () => {
        if (
          !fresh() ||
          latest()?.status !== status ||
          !e.state.capabilities.send ||
          e.state.capabilities.access?.claudeMode !== mode
        )
          return false;
        read = e.receipts();
        return true;
      });
      if (written === 'stale') return reject('stale_turn');
      for (let i = 0; i < 30 && valid(); i++) {
        if (!this.same(e, target.runtimeId, latest())) return unknown;
        e.refresh();
        if (read?.()?.enqueued.includes(action.text))
          return { commandId, state: 'accepted', delivery: 'native' };
        await delay(80);
      }
      return unknown;
    } catch {
      return unknown;
    } finally {
      this.busy.delete(id);
    }
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.settle);
    this.watcher?.close();
    for (const entry of this.entries.values()) entry.close();
    if (this.bridge) {
      dropTicket(this.home, this.bridge.ticket);
      this.bridge.close();
    }
  }
}
