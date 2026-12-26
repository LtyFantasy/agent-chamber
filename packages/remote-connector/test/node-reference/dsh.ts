/**
 * AGENT-CODE-HOOK | Remote Harness §4、§9.2、§10.4、§12.23、§12.29
 * One standard profile, one authenticated Host, many independent subscriptions.
 * Only a verified human resume may start Desktop or Web. Never replay a write.
 */
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { planSend, type HarnessAdapter } from '@agent-chamber/harness-core';
import {
  OBSERVATION_LIMIT,
  canResumeNative,
  needsAccessConfirmation,
  supportsCreation,
  supportsControl,
  supportsNative,
  topicReminder,
  type DeviceCommand,
  type DeviceReceipt,
  type DeviceSession,
  type RemoteObservation,
  type SessionUpdate,
} from '@agent-chamber/remote-protocol';
import type { Journal } from './journal';
import type { ResolveProject } from './discovery';
import { allows, directory, type WorkspaceGrant } from './pairing';
import { dshPage, DshIndex, dshSessionId, type DshLog } from './dsh-history';
import { dshLauncher, launchDsh, type DshLauncher } from './dsh-launch';
import { descriptor, prepareDesktop } from './dsh-desktop';
import {
  DshPipe,
  HostRejection,
  type Summary,
  type EventView,
  type LiveState,
  type Info,
} from './dsh-pipe';
import { DshProjection } from './dsh-projection';
import { sessionDirectory } from './session-directory';
import { liveOrigin, type TopicOrigin } from './topic-origin';

interface Entry {
  grant: WorkspaceGrant;
  catalog: DeviceSession;
  cwd: string;
  local?: {
    log: DshLog;
    before?: number;
    launcher?: DshLauncher;
    profile?: string;
  };
  sub?: {
    stream: string;
    view: DshProjection;
    ready: Promise<void>;
    finish: (ok: boolean) => void;
  };
}

const passive = {
  send: false,
  busySend: 'none',
  stop: false,
  approve: false,
  resume: true,
} as const;
function key(entry: Entry) {
  return 'dsh:' + entry.catalog.installationId + ':' + entry.catalog.nativeId;
}
function address(e: Entry) {
  return { cwd: e.cwd, sessionId: e.catalog.nativeId, stream: e.sub?.stream };
}

export class DshAdapter implements HarnessAdapter {
  private closed = false;
  private timer?: NodeJS.Timeout;
  private file?: string;
  private pipe?: DshPipe;
  private publish!: Parameters<HarnessAdapter['start']>[0];
  private entries = new Map<string, Entry>();
  private busy = new Set<string>();
  private scanning = false;
  private resuming = false;
  private readonly index?: DshIndex;
  private status?: string;
  constructor(
    private readonly grants: WorkspaceGrant[],
    private readonly journal: Pick<Journal, 'remember' | 'wasOpened'>,
    private readonly lost: () => void,
    private readonly resolve?: ResolveProject,
    private readonly log?: (event: string) => void,
    private readonly home?: string,
    offlineEnabled = false,
    private readonly reportOrigin?: (origin: TopicOrigin) => void,
  ) {
    if (offlineEnabled) this.index = new DshIndex(home);
  }
  get workspaces() {
    return this.grants.filter((g) => allows(g, g.cwd)).map((g) => g.view);
  }
  async start(publish: Parameters<HarnessAdapter['start']>[0]) {
    this.publish = publish;
  }
  private report(status: string) {
    if (this.status !== status) {
      this.status = status;
      this.log?.(status);
    }
  }
  private valid(e: Entry) {
    return !this.closed && this.entries.get(e.catalog.nativeId) === e && allows(e.grant, e.cwd);
  }
  private emit(e: Entry, update: SessionUpdate) {
    if (this.valid(e)) void this.publish(update).catch(this.lost);
  }

  announce() {
    for (const e of this.entries.values())
      this.emit(e, { session: e.sub?.view.ready ? e.sub.view.state : e.catalog, messages: [] });
  }
  presence() {
    const observations: RemoteObservation[] = [];
    for (const e of this.entries.values()) {
      const view = e.sub?.view;
      if (
        !view?.ready ||
        Date.now() - view.observedAt > 20000 ||
        this.busy.has(e.catalog.nativeId) ||
        !this.valid(e)
      )
        continue;
      const { installationId, workspaceId, nativeId, runtimeId, phase, turnId } = view.state;
      observations.push({
        installationId,
        workspaceId,
        nativeId,
        runtimeId,
        phase,
        turnId,
        observedAt: new Date(view.observedAt).toISOString(),
      });
      if (observations.length >= OBSERVATION_LIMIT) break;
    }
    return observations;
  }

  /** A stale connection.json can survive a crash. Never promote a descriptor
   * to the live pipe before its authenticated native list has arrived. */
  private async online(connection: NonNullable<ReturnType<typeof descriptor>>) {
    const pipe: DshPipe =
      this.pipe ??
      new DshPipe(
        connection.host,
        connection.key,
        (id, stream, data) => {
          const e = this.entries.get(id);
          const sub = e?.sub;
          if (!e || !sub || stream !== sub.stream) return;
          if (!this.valid(e) || data.kind === 'ended') {
            this.detach(e);
            return;
          }
          if (data.kind === 'origin') {
            const state = sub.view.state;
            if (sub.view.ready && state.directory?.origin && data.turn === sub.view.turn) {
              const origin = liveOrigin(state, data.receipt);
              if (origin) this.reportOrigin?.(origin);
            }
            return;
          }
          sub.view.apply(data);
          if (data.kind === 'snapshot') sub.finish(true);
        },
        () => {
          if (!this.closed && this.pipe === pipe) this.lost();
        },
      );
    try {
      const rows = await pipe.call<Summary[]>('list');
      if (this.closed || !this.file || descriptor(this.file)?.host !== connection.host)
        throw Error('Changed DSH host');
      this.pipe = pipe;
      return rows;
    } catch (err) {
      pipe.close();
      if (this.pipe || pipe.authenticated || !this.index) throw err;
    }
  }

  /** Idle discovery never invokes a native command or follows disk records. */
  async discover() {
    if (this.closed || this.scanning || this.resuming) return;
    this.scanning = true;
    clearTimeout(this.timer);
    let interval = 60000;
    try {
      this.file ??= prepareDesktop(this.home);
      if (!this.file && !this.index) return;
      if (this.file) interval = 5000;
      let connection;
      try {
        connection = this.file ? descriptor(this.file) : undefined;
      } catch (err) {
        // A corrupt descriptor can only be ignored for read-only discovery.
        if (this.pipe || !this.index) throw err;
      }
      if (this.pipe && this.pipe.host !== connection?.host) return this.lost();
      const live = connection && (await this.online(connection));
      const summaries = live ?? (await this.index?.scan(() => !this.closed));
      if (this.closed) return;
      this.report(live ? 'dsh_connected' : 'dsh_waiting_for_desktop');
      if (!summaries) return;
      const before = new Set(this.entries.values());
      const ids = new Set<string>();
      for (const row of summaries) {
        if (ids.has(row.sessionId)) throw Error('Duplicate session');
        ids.add(row.sessionId);
        const previous = this.entries.get(row.sessionId);
        const history =
          previous?.catalog.capabilities.offline === 'history' ? previous.local?.log : undefined;
        const e = this.register(row, live ? undefined : (row as DshLog));
        if (!e) continue;
        before.delete(e);
        if (e.local) continue;
        if (e.sub?.view.ready) {
          void this.refresh(e).catch(() => this.detach(e));
        } else if (!e.sub && (history || this.journal.wasOpened(key(e), e.catalog.workspaceId))) {
          void this.open(e, history && { createdAt: history.createdAt }).catch(() => {
            /* Retry only after the next verified catalog. */
          });
        }
      }
      for (const e of before) {
        this.detach(e, true);
        this.entries.delete(e.catalog.nativeId);
      }
    } catch {
      if (this.pipe || (!this.index && this.file)) this.lost();
      else this.report('dsh_profile_unavailable');
    } finally {
      this.scanning = false;
      if (!this.closed) this.timer = setTimeout(() => void this.discover(), interval);
    }
  }
  private register(row: Summary, log?: DshLog) {
    const { sessionId: nativeId, cwd, updatedAt } = row;
    if (
      !dshSessionId.test(nativeId) ||
      row.parentSessionId ||
      row.formatStatus === 'migration-required' ||
      !cwd ||
      (row.directory && row.directory !== cwd) ||
      !Number.isFinite(new Date(updatedAt).getTime())
    )
      return;
    const grant = this.resolve ? this.resolve(cwd) : this.grants.find((g) => allows(g, cwd));
    const prev = this.entries.get(nativeId);
    if (!grant || (prev && (prev.grant !== grant || prev.cwd !== cwd))) return;
    // Preserve the opened page and its local cursor only for that exact file.
    if (log && prev?.local?.log.revision === log.revision && prev.local.log.path === log.path)
      return prev;
    const changed = !!prev?.local || !!log;
    const { installationId, workspaceId } = grant.view;
    const catalog: DeviceSession = {
      nativeId,
      installationId,
      workspaceId,
      runtimeId: changed ? randomUUID() : (prev?.catalog.runtimeId ?? randomUUID()),
      phase: 'unloaded',
      turnId: null,
      approvals: [],
      capabilities: log ? { ...passive, offline: 'catalog' } : passive,
      updatedAt: new Date(updatedAt).toISOString(),
      // Disk updatedAt can fall back to mtime. Only a native prompt or an
      // actual chronological event may advance lastActivityAt.
      directory: sessionDirectory(grant, {
        createdAt: row.createdAt,
        lastActivityAt: row.lastPromptAt,
      }),
      title: typeof row.title === 'string' ? row.title.replaceAll('\0', '').slice(0, 512) : '',
    };
    const e: Entry = prev ?? { catalog, grant, cwd };
    e.local = log ? { log } : undefined;
    this.entries.set(nativeId, e);
    if (
      !prev ||
      changed ||
      prev.catalog.title !== catalog.title ||
      prev.catalog.updatedAt !== catalog.updatedAt ||
      JSON.stringify(prev.catalog.directory) !== JSON.stringify(catalog.directory)
    ) {
      e.catalog = catalog;
      if (!e.sub) this.emit(e, { session: catalog, messages: [] });
    }
    return e;
  }

  private detach(e: Entry, removed = false) {
    const sub = e.sub;
    if (!sub && !removed) return;
    if (sub) {
      const args = address(e);
      e.sub = undefined;
      sub.finish(false);
      sub.view.clear();
      if (!this.closed) void this.pipe?.call('close', args).catch(() => {});
    }
    e.catalog = { ...e.catalog, runtimeId: randomUUID() };
    const session: DeviceSession = removed
      ? {
          ...e.catalog,
          phase: 'unknown',
          incomplete: true,
          capabilities: { ...passive, resume: false },
        }
      : e.catalog;
    this.emit(e, { session, messages: [] });
  }

  private async open(e: Entry, expected?: { createdAt: number; deadline?: number }) {
    if (e.sub) return e.sub.ready;
    const stream = randomUUID();
    let finish!: (ok: boolean) => void;
    const snap = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(false), 15000);
      finish = (ok) => {
        clearTimeout(timer);
        if (ok) resolve();
        else reject(Error('No Desktop snapshot'));
      };
    });
    const view = new DshProjection(e.catalog, (update) => {
      if (e.sub?.stream === stream) this.emit(e, update);
    });
    const args = { ...address(e), stream, origin: !!this.reportOrigin, native: 1, ...expected };
    const ready = Promise.all([
      snap,
      this.pipe!.call(expected?.deadline ? 'resume' : 'follow', args),
    ])
      .then(() => {})
      .catch((err) => {
        if (e.sub?.stream === stream) this.detach(e);
        throw err;
      });
    e.sub = { stream, view, ready, finish };
    return ready;
  }
  private async refresh(e: Entry) {
    const sub = e.sub;
    if (!sub?.view.ready || !this.pipe) return false;
    const state = await this.pipe.call<LiveState>('state', address(e));
    return e.sub === sub && this.valid(e) && sub.view.refresh(state);
  }

  private profile() {
    if (!this.file) return;
    return directory(dirname(dirname(this.file))).identity;
  }

  private async read(e: Entry, page: string | undefined, active: () => boolean) {
    const local = e.local;
    if (
      !local ||
      !this.index ||
      !this.index.current(local.log) ||
      (page !== undefined && (!local.before || page !== e.catalog.capabilities.historyPage))
    )
      return false;
    const prior = () => active() && this.valid(e) && e.local === local;
    const { events, before, title } = await dshPage(
      local.log,
      page ? local.before : undefined,
      prior,
    );
    const profile = this.profile();
    const launcher = profile ? (local.launcher ?? (await dshLauncher(this.home))) : undefined;
    if (!prior() || !this.index.current(local.log)) return false;
    e.local = { ...local, launcher, profile, before };
    e.catalog = {
      ...e.catalog,
      title: title?.replaceAll('\0', '').slice(0, 512) ?? e.catalog.title,
      incomplete: before !== undefined,
      capabilities: {
        ...passive,
        offline: 'history',
        resume: !!launcher,
        ...(before !== undefined && { historyPage: randomUUID() }),
      },
    };
    // Use the exact Host message IDs, clipping and frame budgets. Discard all
    // live state and turn outcomes produced by a historical snapshot.
    const batches: SessionUpdate['messages'][] = [];
    const view = new DshProjection(e.catalog, (u) => batches.push(u.messages));
    view.apply({ kind: 'snapshot', events, more: false, turn: null, info: {} });
    const catalog = e.catalog;
    for (const messages of batches) {
      if (!active() || !this.valid(e) || catalog !== e.catalog) return false;
      await this.publish({ session: catalog, messages });
    }
    return active() && this.valid(e) && catalog === e.catalog;
  }

  /** Serialize launch per installation. Probe an already-running Host before
   * spawning, then require a fresh, matching list, writer and snapshot. The
   * resume command never carries text and is never retried. */
  private async resume(
    e: Entry,
    command: DeviceCommand,
    active: () => boolean,
  ): Promise<DeviceReceipt> {
    const { commandId, target } = command;
    const reject = (reason: string): DeviceReceipt => ({ commandId, state: 'rejected', reason });
    const unknown: DeviceReceipt = { commandId, state: 'unknown' };
    const local = e.local;
    if (!this.index || !this.file || !local?.launcher || !canResumeNative(e.catalog))
      return reject('unavailable');
    if (this.scanning || this.resuming) return reject('busy');
    this.resuming = true;
    clearTimeout(this.timer);
    const file = this.file;
    const valid = () =>
      active() &&
      this.valid(e) &&
      e.local === local &&
      e.catalog.runtimeId === target?.runtimeId &&
      this.profile() === local.profile;
    const current = () => valid() && this.index!.current(local.log);
    let attempted = false;
    try {
      if (!current() || prepareDesktop(this.home) !== file) return reject('stale_target');
      const prior = descriptor(file);
      if (this.pipe && this.pipe.host !== prior?.host) return reject('unavailable');
      let rows = prior && (await this.online(prior));
      if (!rows) {
        if (!current()) return reject('stale_target');
        // An existing instance may be starting up. Do not race a new descriptor.
        const absent = () => current() && descriptor(file)?.host === prior?.host;
        attempted = await launchDsh(local.launcher, absent);
        if (!attempted && absent()) return reject('unavailable');
        while (valid()) {
          const connection = descriptor(file);
          if (connection && connection.host !== prior?.host) {
            rows = await this.online(connection);
            break;
          }
          await delay(150);
        }
      }
      if (!rows || !this.pipe || !current()) return attempted ? unknown : reject('unavailable');
      const matches = rows.filter((row) => row.sessionId === e.catalog.nativeId);
      if (matches.length !== 1 || matches[0].cwd !== e.cwd || this.register(matches[0]) !== e)
        return reject('stale_target');
      attempted = true;
      const runtime = e.catalog.runtimeId;
      await this.open(e, {
        createdAt: local.log.createdAt,
        deadline: Date.parse(command.expiresAt),
      });
      if (!active() || !this.valid(e) || !(await this.refresh(e))) return unknown;
      const ready = () =>
        active() &&
        this.valid(e) &&
        e.sub?.view.ready &&
        e.sub.view.state.capabilities.send &&
        e.catalog.runtimeId === runtime &&
        this.profile() === local.profile &&
        descriptor(file)?.host === this.pipe?.host;
      if (!ready()) return unknown;
      await this.publish({ session: e.sub!.view.state, messages: [] });
      if (!ready()) return unknown;
      this.journal.remember(key(e), e.catalog.workspaceId);
      return { commandId, state: 'applied', resumedRuntimeId: runtime };
    } catch {
      return attempted ? unknown : reject('unavailable');
    } finally {
      this.resuming = false;
      if (!this.closed) this.timer = setTimeout(() => void this.discover(), 1000);
    }
  }

  async execute(command: DeviceCommand, current = () => true): Promise<DeviceReceipt> {
    const { action, target, commandId, notification } = command;
    const reject = (reason: string): DeviceReceipt => ({ commandId, state: 'rejected', reason });
    const unknown: DeviceReceipt = { commandId, state: 'unknown' };
    const deadline = Date.parse(command.expiresAt);
    const live = () => !this.closed && current() && deadline > Date.now();
    const pipe = this.pipe;
    if (!live()) return reject('unavailable');
    if (action.kind === 'create') {
      if (!pipe) return reject('unavailable');
      const grant = this.grants.find(
        (g) =>
          g.view.installationId === action.installationId &&
          g.view.workspaceId === action.workspaceId,
      );
      if (
        target ||
        notification ||
        !grant ||
        !supportsCreation(grant.view, action.access) ||
        !allows(grant, grant.cwd)
      )
        return reject('workspace');
      try {
        const { sessionId } = await pipe.call<{ sessionId: string }>('create', {
          cwd: grant.cwd,
          deadline,
        });
        const rows = await pipe.call<Summary[]>('list');
        const row = rows.find((s) => s.sessionId === sessionId);
        if (!row || !live() || !allows(grant, row.cwd)) return unknown;
        const entry = this.register(row);
        if (!entry || entry.grant !== grant) return unknown;
        await this.open(entry);
        if (!live() || !this.valid(entry) || !entry.sub?.view.ready) return unknown;
        this.journal.remember(key(entry), grant.view.workspaceId);
        const { workspaceId, installationId, runtimeId, nativeId } = entry.catalog;
        return {
          commandId,
          state: 'applied',
          created: { workspaceId, installationId, runtimeId, nativeId },
        };
      } catch {
        return unknown;
      }
    }
    const e = target && this.entries.get(target.nativeId);
    if (
      !target ||
      !e ||
      target.installationId !== e.catalog.installationId ||
      target.workspaceId !== e.catalog.workspaceId ||
      target.runtimeId !== e.catalog.runtimeId ||
      !this.valid(e)
    )
      return reject('stale_target');
    if (
      notification &&
      (action.kind !== 'send' ||
        action.confirmUnknownAccess ||
        action.attachments ||
        action.text !== topicReminder(notification))
    )
      return reject('invalid_notification');
    if (this.busy.has(target.nativeId)) return reject('busy');
    this.busy.add(target.nativeId);
    let submitted = false;
    try {
      if (action.kind === 'open' && action.resume !== undefined) {
        if (
          action.resume !== true ||
          action.historyPage !== undefined ||
          'text' in action ||
          !this.index
        )
          return reject('unsupported');
        return await this.resume(e, command, live);
      }
      if (e.local) {
        if (action.kind !== 'open') return reject('open_required');
        return (await this.read(e, action.historyPage, live))
          ? { commandId, state: 'applied' }
          : reject('stale_target');
      }
      if (!pipe) return reject('unavailable');
      if (action.kind === 'open' && !action.historyPage) {
        await this.open(e);
        if (
          !live() ||
          !this.valid(e) ||
          e.catalog.runtimeId !== target.runtimeId ||
          !e.sub?.view.ready
        )
          return reject('stale_target');
        this.journal.remember(key(e), target.workspaceId);
        return { commandId, state: 'applied' };
      }
      const view = e.sub?.view;
      if (!view?.ready) return reject('open_required');
      if (action.kind === 'open') {
        if (!action.historyPage || action.historyPage !== view.state.capabilities.historyPage)
          return reject('stale_target');
        const page = await pipe.call<{ events: EventView[]; more: boolean }>('history', address(e));
        if (!this.valid(e) || view !== e.sub?.view) return reject('stale_target');
        view.history(page.events, page.more);
        return { commandId, state: 'applied' };
      }
      const { sandbox, approval, revision } = view;
      if (!(await this.refresh(e)) || !live() || view !== e.sub?.view) return reject('stale_turn');
      const s = view.state;
      const args = {
        ...address(e),
        deadline,
        commandId,
        turn: view.turn,
        sandbox: sandbox ?? null,
        approval: approval ?? null,
      };
      if (action.kind === 'rename' || action.kind === 'goal') {
        if (!supportsNative(s, action) || (s.phase !== 'active' && s.phase !== 'idle'))
          return reject('stale_target');
        const attached = () =>
          live() &&
          this.valid(e) &&
          this.pipe === pipe &&
          e.sub?.view === view &&
          e.catalog.runtimeId === target.runtimeId &&
          !!this.file &&
          descriptor(this.file)?.host === pipe.host;
        if (!attached()) return reject('stale_target');
        submitted = true;
        const ack = await pipe.call<{ applied: boolean }>('native', { ...args, action });
        if (ack?.applied !== true) return unknown;
        const confirmed = () => {
          if (action.kind === 'rename') return view.state.title === action.title;
          const goal = view.state.capabilities.native?.goal;
          return action.operation === 'cancel'
            ? !goal
            : goal?.status === (action.operation === 'pause' ? 'paused' : 'active') &&
                goal.revision !== action.expectedRevision;
        };
        // SessionController.follow and state can lag the synchronous GoalService
        // / SessionTitleService mutation. Wait only for its observation, never replay.
        const until = Date.now() + 2500;
        while (attached() && Date.now() < until) {
          if ((await this.refresh(e)) && attached() && confirmed()) {
            await this.publish({ session: view.state, messages: [] });
            return attached() && confirmed() ? { commandId, state: 'applied' } : unknown;
          }
          await delay(65);
        }
        return unknown;
      }
      if (action.kind === 'settings') {
        const { change } = action;
        if (
          change.type === 'access' ||
          revision === undefined ||
          !supportsControl(s.capabilities, action)
        )
          return reject('unsupported');
        if (s.phase !== 'idle' || view.turn !== null) return reject('busy');
        if (revision !== view.revision || sandbox !== view.sandbox || approval !== view.approval)
          return reject('settings_changed');
        const model = change.type === 'model' ? change.value : s.capabilities.controls?.model;
        const effort = change.type === 'model' ? change.effort : change.value;
        submitted = true;
        const info = await pipe.call<Info>('settings', { ...args, revision, change });
        if (
          !live() ||
          !this.valid(e) ||
          view !== e.sub?.view ||
          info.model !== model ||
          (effort !== undefined && info.effort !== effort) ||
          info.revision === undefined ||
          info.revision < (view.revision ?? revision)
        )
          return unknown;
        // Native follow may win the race with the readback on the same pipe.
        if (info.revision !== view.revision) view.apply({ kind: 'info', info });
        return { commandId, state: 'applied' };
      }
      if (action.kind === 'send') {
        const plan = planSend(s, action);
        if ('error' in plan) return reject(plan.error);
        if (sandbox !== view.sandbox || approval !== view.approval) return reject('access_changed');
        if (needsAccessConfirmation(s.capabilities.access) && !action.confirmUnknownAccess)
          return reject('access_confirmation_required');
        if (action.text.trim() === '/compact') return reject('unsupported');
        submitted = true;
        const ack = await pipe.call<{ accepted: boolean }>('send', { ...args, text: action.text });
        return ack.accepted === true
          ? { commandId, state: 'accepted', delivery: 'native' }
          : unknown;
      }
      if (action.kind === 'stop') {
        if (s.turnId !== action.expectedTurnId || !s.capabilities.stop) return reject('stale_turn');
        submitted = true;
        const ack = await pipe.call<{ accepted: boolean }>('stop', args);
        return ack.accepted === true ? { commandId, state: 'accepted', turnId: s.turnId } : unknown;
      }
      return reject('unsupported');
    } catch (err) {
      if (err instanceof HostRejection && err.message !== 'native_error')
        return reject(err.message);
      return submitted ? unknown : reject('unavailable');
    } finally {
      this.busy.delete(target.nativeId);
    }
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const e of this.entries.values()) this.detach(e);
    this.entries.clear();
    this.pipe?.close();
  }
}
