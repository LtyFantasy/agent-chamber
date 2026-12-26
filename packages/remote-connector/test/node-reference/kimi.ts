/**
 * AGENT-CODE-HOOK | Remote Harness §3–4、§9.2、§10.4、§12.17–18、§12.24、§12.29
 * Kimi Desktop / Web 共享执行。只读目录不加载线程；显式打开以后才订阅，
 * 断线重建 runtime，旧命令永远不改投。KAP 2.10 原生插话可能跨轮，回执只报告有证据的结果。
 */
import { randomUUID } from 'node:crypto';
import { planSend, type HarnessAdapter } from '@agent-chamber/harness-core';
import {
  canResumeNative,
  needsAccessConfirmation,
  creationModes,
  supportsControl,
  supportsCreation,
  topicReminder,
  type DeviceCommand,
  type DeviceReceipt,
  type DeviceSession,
  type RemoteObservation,
  type SessionUpdate,
  OBSERVATION_LIMIT,
} from '@agent-chamber/remote-protocol';
import type { TopicOrigin } from './topic-origin';
import { sessionDirectory } from './session-directory';
import { KapHost, KapRejection, rows, type KapRecord } from './kimi-kap';
import { KimiChannel } from './kimi-channel';
import { KimiIndex, type KimiSummary } from './kimi-offline';
import { kimiHistory, type KimiCursor } from './kimi-history';
import { frames } from './kimi-projection';
import { kimiExecutable, wakeKimi } from './kimi-start';
import { isKimiClientKind, type KimiDiscovery } from './discovery';
import { allows, directory, type WorkspaceGrant } from './pairing';
import type { MediaRelay } from './media-relay';
import type { Journal } from './journal';

type Entry = {
  grant: WorkspaceGrant;
  workspace: string;
  catalog: DeviceSession;
  channel?: KimiChannel;
  opening?: Promise<void>;
  local?: { row: KimiSummary; cursor?: KimiCursor; stamp?: string };
};
type Publish = (update: SessionUpdate) => Promise<void>;
const disabled = {
  send: false,
  busySend: 'none',
  stop: false,
  approve: false,
  resume: false,
} as const;

function matches(detail: KapRecord, grant: WorkspaceGrant, workspace: string, id: string) {
  return (
    detail.id === id &&
    detail.workspace_id === workspace &&
    detail.archived === false &&
    detail.parent_id == null &&
    detail.parent_session_id == null &&
    (detail.metadata == null ||
      (typeof detail.metadata === 'object' &&
        !Array.isArray(detail.metadata) &&
        (detail.metadata as KapRecord).parent_session_id == null)) &&
    allows(grant, detail.cwd) &&
    (!detail.workspace_root || allows(grant, detail.workspace_root)) &&
    // KAP 2.10.1 的既有会话在列表和详情均可能省略来源。仍须核对服务、工作区和目录。
    (!Object.hasOwn(detail, 'client_kind') || isKimiClientKind(detail.client_kind))
  );
}

/** Canonical local IDs only. Never pass a device-provided path or a URL to the HTTP client. */
function catalog(
  detail: KapRecord,
  grant: WorkspaceGrant,
  workspace: string,
  runtimeId: string,
  rootVerified = false,
): DeviceSession | undefined {
  const nativeId = detail.id;
  if (
    typeof nativeId !== 'string' ||
    !/^session_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(nativeId) ||
    !matches(detail, grant, workspace, nativeId) ||
    typeof detail.updated_at !== 'string' ||
    !Number.isFinite(Date.parse(detail.updated_at))
  )
    return;
  const { installationId, workspaceId } = grant.view;
  return {
    nativeId,
    installationId,
    workspaceId,
    runtimeId,
    updatedAt: new Date(detail.updated_at).toISOString(),
    directory: sessionDirectory(grant, {
      lastActivityAt: detail.updated_at,
      createdAt: detail.created_at,
      projectRootKnown: rootVerified || !!detail.workspace_root,
    }),
    title: typeof detail.title === 'string' ? detail.title.replaceAll('\0', '').slice(0, 512) : '',
    phase: 'unloaded',
    turnId: null,
    approvals: [],
    capabilities: { ...disabled, resume: true },
  };
}

/** A partial or repeated page must never be interpreted as absence. */
async function* sessions(host: KapHost, root: string) {
  let previousPage: string | undefined;
  for (let page = 1; ; page++) {
    const result = await host.api(
      'sessions?view=flat&archived=false&workspace_id=' +
        encodeURIComponent(root) +
        '&page_size=100&page=' +
        page,
    );
    const details = rows(result.items);
    if (result.has_more === true) {
      const ids = JSON.stringify(details.map((d) => d.id));
      if (!details.length || previousPage === ids) throw new Error('Invalid Kimi page');
      previousPage = ids;
    }
    yield details;
    if (result.has_more !== true) return;
  }
}

export class KimiAdapter implements HarnessAdapter {
  private host?: KapHost;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private scanning = false;
  private local?: KimiIndex;
  private resuming = false;
  private publish!: Publish;
  private readonly entries = new Map<string, Entry>();
  private readonly busy = new Set<string>();
  constructor(
    private readonly grants: WorkspaceGrant[],
    private readonly journal: Pick<Journal, 'remember' | 'wasOpened' | 'kimiOwner'>,
    private readonly report?: (frame: TopicOrigin) => void,
    private readonly media?: MediaRelay,
    private readonly discovery?: KimiDiscovery,
    private readonly offlineEnabled = false,
  ) {}

  get workspaces() {
    return this.grants.filter((g) => allows(g, g.cwd)).map((g) => g.view);
  }
  async start(publish: Publish) {
    this.publish = publish;
  }
  announce() {
    for (const e of this.entries.values()) {
      if (allows(e.grant, e.grant.cwd))
        void this.publish({ session: e.channel?.state ?? e.catalog, messages: [] });
    }
  }
  presence() {
    const result: RemoteObservation[] = [];
    for (const e of this.entries.values()) {
      const ch = e.channel;
      if (
        !ch?.ready ||
        !ch.observedAt ||
        Date.now() - ch.observedAt > 20000 ||
        this.busy.has(e.catalog.nativeId) ||
        ch.state.phase === 'unknown'
      )
        continue;
      const { installationId, workspaceId, nativeId, runtimeId, phase, turnId } = ch.state;
      result.push({
        installationId,
        workspaceId,
        nativeId,
        runtimeId,
        phase,
        turnId,
        observedAt: new Date(ch.observedAt).toISOString(),
      });
      if (result.length === OBSERVATION_LIMIT) break;
    }
    return result;
  }

  /** The list is metadata. Subscribe only after the user explicitly opened this thread. */
  async discover() {
    if (this.closed || this.scanning || this.resuming) return;
    this.scanning = true;
    clearTimeout(this.timer);
    const [grant] = this.grants;
    const home = this.discovery?.home ?? grant?.kimiHome;
    const harness = this.discovery?.harness ?? grant?.view.harness;
    try {
      if (!home || !harness) throw new Error('Missing Kimi profile');
      if (this.host) await this.host.verify();
      else {
        const host = await KapHost.connect(directory(home).cwd, harness);
        if (this.closed) {
          host.close();
          return;
        }
        this.host = host;
      }
      this.discovery?.connected(true);
      await this.scan(this.host);
      if (!this.closed && this.host) this.discovery?.scanned();
    } catch {
      if (this.closed) return;
      if (
        !this.offlineEnabled ||
        !home ||
        !(
          harness === 'kimi-web' ||
          (harness === 'kimi-desktop' &&
            (process.platform === 'win32' || !!(await kimiExecutable(harness))))
        )
      )
        return this.disconnect();
      if (this.closed) return;
      if (this.host) this.disconnect();
      try {
        this.local ??= new KimiIndex(directory(home).cwd, harness);
        await this.localScan(this.local);
      } catch {
        this.disconnect();
      }
    } finally {
      this.scanning = false;
      if (!this.closed) this.timer = setTimeout(() => void this.discover(), 5000);
    }
  }

  private owns(grant: WorkspaceGrant, id: string, kind: unknown) {
    if (this.discovery) return this.discovery.owns(grant, id, kind);
    // 从自动发现切回固定范围也不能接管已属于另一安装的会话。
    const owner = this.journal.kimiOwner(id);
    return owner === undefined || owner === grant.view.installationId;
  }

  private async localScan(index: KimiIndex) {
    const available = index.list();
    this.discovery?.connected(true);
    const seen = new Set<string>();
    const projects = new Map<string, WorkspaceGrant | undefined>();
    for (const row of available.values()) {
      if (this.closed || this.host) return;
      const { id, workspace_id: workspace } = row;
      const prior = this.entries.get(id);
      if (prior?.local?.row !== row && !index.present(row)) continue;
      if (!projects.has(row.cwd))
        projects.set(
          row.cwd,
          this.discovery
            ? this.discovery.resolve(row.cwd)
            : this.grants.find((g) => allows(g, row.cwd)),
        );
      const grant = projects.get(row.cwd);
      if (!grant || !this.owns(grant, id, row.client_kind)) continue;
      if (
        prior &&
        (!prior.local ||
          prior.grant !== grant ||
          prior.workspace !== workspace ||
          prior.local.row.client_kind !== row.client_kind)
      )
        continue;
      if (prior?.local?.row === row) {
        seen.add(id);
        continue;
      }
      const item = catalog(row, grant, workspace, randomUUID());
      if (!item) continue;
      seen.add(id);
      item.capabilities.offline = 'catalog';
      this.entries.set(id, { grant, workspace, catalog: item, local: { row } });
      await this.publish({ session: item, messages: [] });
    }
    if (this.closed) return;
    for (const entry of this.entries.values())
      if (!seen.has(entry.catalog.nativeId)) this.drop(entry);
    this.discovery?.scanned();
  }

  private async scan(host: KapHost) {
    // A native create may finish while this older catalogue request is in flight.
    const before = new Set(this.entries.values());
    const seen = new Set<string>();
    const workspaces = rows((await host.api('workspaces')).items);
    for (const workspace of workspaces) {
      const root = workspace.id;
      if (this.closed || this.host !== host) return;
      if (typeof root !== 'string' || !/^w[dm]_[a-z0-9_.-]+$/.test(root)) continue;
      const grant = this.discovery
        ? this.discovery.resolve(workspace.root)
        : this.grants.find((g) => allows(g, workspace.root));
      if (!grant) continue;
      for await (const details of sessions(host, root)) {
        for (const detail of details) {
          if (this.closed || this.host !== host) return;
          const prev = typeof detail.id === 'string' ? this.entries.get(detail.id) : undefined;
          const item = catalog(
            detail,
            grant,
            root,
            prev && !prev.local ? prev.catalog.runtimeId : randomUUID(),
            true,
          );
          if (!item || seen.has(item.nativeId)) continue;
          const id = item.nativeId;
          if (!this.owns(grant, id, detail.client_kind)) continue;
          seen.add(id);
          if (prev && (prev.grant !== grant || prev.workspace !== root)) {
            this.drop(prev);
            continue;
          }
          const entry: Entry =
            prev && !prev.local ? prev : { grant, workspace: root, catalog: item };
          this.entries.set(id, entry);
          if (
            !prev ||
            prev.local ||
            prev.catalog.updatedAt !== item.updatedAt ||
            prev.catalog.title !== item.title
          ) {
            entry.catalog = item;
            if (!entry.channel) await this.publish({ session: item, messages: [] });
          }
          if (entry.channel) {
            const channel = entry.channel;
            void channel.refresh().catch(() => {
              if (entry.channel === channel) this.detach(entry);
            });
          } else if (this.journal.wasOpened(this.key(entry), item.workspaceId)) {
            void this.open(entry, host).catch(() => {
              /* next verified scan may restore the subscription */
            });
          }
        }
      }
    }
    for (const entry of this.entries.values())
      if (before.has(entry) && !seen.has(entry.catalog.nativeId)) this.drop(entry);
  }

  private key(entry: Entry) {
    return 'kimi:' + entry.catalog.installationId + ':' + entry.catalog.nativeId;
  }
  private drop(e: Entry) {
    this.entries.delete(e.catalog.nativeId);
    e.channel?.close();
    if (!this.closed)
      void this.publish({
        session: {
          ...e.catalog,
          phase: 'unknown',
          turnId: null,
          incomplete: true,
          runtimeId: randomUUID(),
          capabilities: disabled,
        },
        messages: [],
      });
  }
  private detach(e: Entry) {
    if (this.entries.get(e.catalog.nativeId) !== e || !e.channel) return;
    e.channel.close();
    e.channel = undefined;
    e.catalog = { ...e.catalog, runtimeId: randomUUID() };
    if (!this.closed) void this.publish({ session: e.catalog, messages: [] });
  }
  private disconnect() {
    this.discovery?.connected(false);
    this.host?.close();
    this.host = undefined;
    for (const entry of this.entries.values()) this.drop(entry);
  }
  private open(e: Entry, host: KapHost): Promise<void> {
    if (e.opening) return e.opening;
    if (e.channel?.ready) return Promise.resolve();
    const { nativeId } = e.catalog;
    const channel = new KimiChannel(
      host,
      e.catalog,
      this.publish,
      (detail) =>
        this.host === host &&
        !this.closed &&
        this.entries.get(nativeId) === e &&
        (detail ? matches(detail, e.grant, e.workspace, nativeId) : allows(e.grant, e.grant.cwd)),
      () => {
        if (e.channel === channel) this.detach(e);
      },
      this.report,
      this.media ? { grant: e.grant, relay: this.media } : undefined,
    );
    e.channel = channel;
    e.opening = channel
      .waitForSnapshot()
      .catch((error) => {
        if (e.channel === channel) this.detach(e);
        throw error;
      })
      .finally(() => {
        e.opening = undefined;
      });
    return e.opening;
  }

  /** Omit agent_config for native defaults. A lost response never triggers a second POST. */
  private async create(command: DeviceCommand, current: () => boolean): Promise<DeviceReceipt> {
    const { commandId, action } = command;
    const reject = (reason: string): DeviceReceipt => ({ commandId, state: 'rejected', reason });
    if (action.kind !== 'create' || command.target || command.notification)
      return reject('workspace');
    const grant = this.grants.find(
      (g) =>
        g.view.installationId === action.installationId &&
        g.view.workspaceId === action.workspaceId,
    );
    const host = this.host;
    if (
      !host ||
      !grant ||
      !supportsCreation(
        { ...grant.view, createAccessModes: creationModes(grant.view.harness) },
        action.access,
      )
    )
      return reject('workspace');
    const live = () =>
      !this.closed &&
      this.host === host &&
      current() &&
      Date.parse(command.expiresAt) > Date.now() &&
      allows(grant, grant.cwd);
    let submitted = false,
      created = false;
    try {
      await host.verify();
      // KAP treats workspace_root alone as a request for an implicit workspace.
      // Prefer the actual Desktop project, without silently picking another same-root project.
      const projects = rows((await host.api('workspaces')).items).filter((w) =>
        allows(grant, w.root),
      );
      const managed = projects.filter(
        (w) => w.kind === 'managed' || String(w.id).startsWith('wm_'),
      );
      const choices = managed.length ? managed : projects;
      const selected = choices[0];
      if (
        choices.length > 1 ||
        (selected &&
          (typeof selected.id !== 'string' ||
            !/^w[dm]_[a-z0-9_.-]+$/.test(selected.id) ||
            (selected.additional_dirs !== undefined &&
              (!Array.isArray(selected.additional_dirs) || selected.additional_dirs.length > 0))))
      )
        return reject('workspace');
      if (!live()) return reject('expired');
      submitted = true;
      const detail = await host.api('sessions', {
        ...(selected ? { workspace_id: selected.id } : { workspace_root: grant.cwd }),
        ...(action.access !== 'native' && { agent_config: { permission_mode: action.access } }),
      });
      created = true;
      const workspace = detail.workspace_id;
      const unknown: DeviceReceipt = { commandId, state: 'unknown' };
      if (
        !live() ||
        (selected && selected.id !== workspace) ||
        typeof workspace !== 'string' ||
        !/^w[dm]_[a-z0-9_.-]+$/.test(workspace)
      )
        return unknown;
      const item = catalog(detail, grant, workspace, randomUUID());
      if (
        !item ||
        (this.discovery && !this.discovery.owns(grant, item.nativeId, detail.client_kind, true))
      )
        return unknown;
      const entry = this.entries.get(item.nativeId) ?? { grant, workspace, catalog: item };
      if (entry.grant !== grant || entry.workspace !== workspace) return unknown;
      this.entries.set(item.nativeId, entry);
      await this.open(entry, host);
      if (!live() || !entry.channel?.ready) return unknown;
      this.journal.remember(this.key(entry), item.workspaceId);
      const { installationId, workspaceId, nativeId, runtimeId } = entry.catalog;
      return {
        commandId,
        state: 'applied',
        created: { installationId, workspaceId, nativeId, runtimeId },
      };
    } catch (err) {
      if (!submitted || (err instanceof KapRejection && !created)) return reject('native_rejected');
      return { commandId, state: 'unknown' };
    }
  }

  /** 只读打开不订阅、不设置 wasOpened，也不会探测 CLI 版本。 */
  private async localOpen(
    command: DeviceCommand,
    entry: Entry,
    current: () => boolean,
  ): Promise<DeviceReceipt> {
    const { action, commandId, target } = command;
    const index = this.local;
    const { local, grant, workspace } = entry;
    const reject = (reason: string): DeviceReceipt => ({ commandId, state: 'rejected', reason });
    if (
      !index ||
      !local ||
      !target ||
      !this.offlineEnabled ||
      action.kind !== 'open' ||
      command.notification ||
      (action.historyPage && action.resume)
    )
      return reject('unavailable');
    const id = target.nativeId;
    const valid = () =>
      !this.closed &&
      current() &&
      Date.parse(command.expiresAt) > Date.now() &&
      allows(grant, grant.cwd);
    const live = () =>
      valid() && this.entries.get(id) === entry && entry.catalog.runtimeId === target.runtimeId;
    if (!live()) return reject('expired');
    if (this.busy.has(id) || this.resuming) return reject('busy');
    if (action.historyPage && action.historyPage !== local.cursor?.id)
      return reject('stale_target');
    if (action.resume && !canResumeNative(entry.catalog)) return reject('unavailable');
    this.busy.add(id);
    let submitted = false;
    let candidate: KapHost | undefined;
    const unknown: DeviceReceipt = { commandId, state: 'unknown' };
    try {
      if (action.resume) {
        if (this.scanning) return reject('busy');
        this.resuming = true;
        clearTimeout(this.timer);
      }
      const verified = await index.verify(id, workspace, grant);
      if (
        !live() ||
        verified.row.client_kind !== local.row.client_kind ||
        !this.owns(grant, id, verified.row.client_kind)
      )
        return reject('stale_target');
      if (!action.resume) {
        const page = await kimiHistory(
          verified,
          action.historyPage ? local.cursor : undefined,
          live,
        );
        const bin = await kimiExecutable(index.harness);
        const again = await index.verify(id, workspace, grant);
        if (!live() || again.stamp !== verified.stamp || again.row !== verified.row)
          return reject('stale_target');
        local.cursor = page.next;
        local.stamp = verified.stamp;
        const session: DeviceSession = {
          ...entry.catalog,
          capabilities: {
            ...disabled,
            offline: 'history',
            resume: !!bin,
            ...(page.next && { historyPage: page.next.id }),
          },
        };
        entry.catalog = session;
        for (const frame of frames(session, page.messages, [])) {
          if (!live()) return reject('expired');
          await this.publish(frame);
        }
        return { commandId, state: 'applied' };
      }

      if (local.stamp !== verified.stamp) return reject('stale_target');
      const host =
        this.host ??
        (await wakeKimi(
          index.home,
          index.harness,
          live,
          () => {
            submitted = true;
          },
          async () => {
            const last = await index.verify(id, workspace, grant);
            return (
              last.stamp === verified.stamp &&
              last.row === verified.row &&
              this.owns(grant, id, last.row.client_kind)
            );
          },
        ));
      candidate = host;
      if (!live()) return unknown;
      await host.verify();
      // 目录和详情都须来自同一受信服务，原项目、会话和安装不变。不能按目录新建替身。
      const projects = rows((await host.api('workspaces')).items).filter((w) => w.id === workspace);
      const project = projects[0];
      if (
        projects.length !== 1 ||
        !allows(grant, project.root) ||
        (project.additional_dirs !== undefined &&
          (!Array.isArray(project.additional_dirs) || project.additional_dirs.length))
      )
        return reject('workspace');
      let listed = false;
      for await (const page of sessions(host, workspace)) {
        if (!live()) return unknown;
        const item = page.find((row) => row.id === id);
        if (!item) continue;
        listed = matches(item, grant, workspace, id) && this.owns(grant, id, item.client_kind);
        break;
      }
      if (!listed) return reject('stale_target');
      const detail = await host.api('sessions/' + id);
      const online = catalog(detail, grant, workspace, randomUUID(), true);
      if (!live()) return unknown;
      if (!online || online.nativeId !== id || !this.owns(grant, id, detail.client_kind))
        return reject('workspace');
      this.host = host;
      const next: Entry = { grant, workspace, catalog: online };
      this.entries.set(id, next);
      submitted = true;
      await this.open(next, host);
      const channel = next.channel;
      if (!valid() || !channel?.ready || !channel.state.capabilities.send) return unknown;
      await this.publish({ session: channel.state, messages: [] });
      if (
        !valid() ||
        next.channel !== channel ||
        !channel.ready ||
        !channel.state.capabilities.send ||
        this.entries.get(id) !== next
      )
        return unknown;
      this.journal.remember(this.key(next), target.workspaceId);
      return { commandId, state: 'applied', resumedRuntimeId: online.runtimeId };
    } catch {
      return submitted || !live() ? unknown : reject('unavailable');
    } finally {
      if (candidate && this.host !== candidate) candidate.close();
      this.busy.delete(id);
      if (action.resume && this.resuming) {
        this.resuming = false;
        if (!this.closed) this.timer = setTimeout(() => void this.discover(), this.host ? 0 : 5000);
      }
    }
  }

  async execute(
    command: DeviceCommand,
    current: () => boolean = () => true,
  ): Promise<DeviceReceipt> {
    const { target, action, commandId, notification } = command;
    const reject = (reason: string): DeviceReceipt => ({ commandId, state: 'rejected', reason });
    if (action.kind === 'create') return this.create(command, current);
    const host = this.host;
    const entry = target && this.entries.get(target.nativeId);
    if (
      !target ||
      !entry ||
      target.workspaceId !== entry.catalog.workspaceId ||
      target.installationId !== entry.catalog.installationId ||
      target.runtimeId !== entry.catalog.runtimeId
    )
      return reject('stale_target');
    if (entry.local) return this.localOpen(command, entry, current);
    if (!host || (action.kind === 'open' && action.resume)) return reject('unavailable');
    const live = () =>
      !this.closed &&
      this.host === host &&
      this.entries.get(target.nativeId) === entry &&
      entry.catalog.runtimeId === target.runtimeId &&
      current() &&
      Date.parse(command.expiresAt) > Date.now() &&
      allows(entry.grant, entry.grant.cwd);
    if (!live()) return reject('expired');
    if (
      notification &&
      (action.kind !== 'send' ||
        action.attachments ||
        action.confirmUnknownAccess ||
        action.text !== topicReminder(notification))
    )
      return reject('invalid_notification');
    if (this.busy.has(target.nativeId)) return reject('busy');
    this.busy.add(target.nativeId);
    let submitted = false;
    try {
      await host.verify();
      if (action.kind === 'open' && !action.historyPage) {
        const detail = await host.api('sessions/' + target.nativeId);
        if (!live() || !matches(detail, entry.grant, entry.workspace, target.nativeId))
          return reject('workspace');
        await this.open(entry, host);
        if (!live() || !entry.channel?.ready) return reject('stale_target');
        this.journal.remember(this.key(entry), target.workspaceId);
        return { commandId, state: 'applied' };
      }
      const ch = entry.channel;
      if (!ch?.ready) return reject('open_required');
      const originalMode = ch.state.capabilities.access?.nativeMode;
      const originalModel = ch.state.capabilities.controls?.model;
      const originalEffort = ch.state.capabilities.controls?.effort;
      if (action.kind === 'settings' && action.change.type !== 'access') await ch.reloadModels();
      await ch.refresh();
      if (action.kind === 'rename' || action.kind === 'goal') {
        const applied = await ch.changeNative(action, live, () => {
          submitted = true;
        });
        return applied ? { commandId, state: 'applied' } : reject('stale_target');
      }
      if (action.kind === 'fetch') {
        if (!live() || !ch.ready || !ch.media || !ch.state.capabilities.media?.fetch)
          return reject('unavailable');
        await ch.media.fetch(commandId, action, live);
        return { commandId, state: 'applied' };
      }
      if (action.kind === 'compact' || action.kind === 'settings') {
        if (!(await ch.checkTurn(null)) || !live()) return reject('stale_turn');
        const state = ch.state;
        if (
          state.phase !== 'idle' ||
          state.approvals.length ||
          !supportsControl(state.capabilities, action)
        )
          return reject('unavailable');
        if (
          originalMode !== state.capabilities.access?.nativeMode ||
          originalModel !== state.capabilities.controls?.model ||
          originalEffort !== state.capabilities.controls?.effort
        )
          return reject('settings_changed');
        submitted = true;
        if (action.kind === 'compact') {
          await ch.compact(commandId);
          return { commandId, state: 'accepted' };
        }
        const applied = await ch.configure(action.change);
        if (!live()) return { commandId, state: 'unknown' };
        return applied ? { commandId, state: 'applied' } : reject('settings_changed');
      }
      if (!('expectedTurnId' in action)) return reject('unsupported');
      if (!(await ch.checkTurn(action.expectedTurnId)) || !live()) return reject('stale_turn');
      const s = ch.state;
      if (originalMode !== s.capabilities.access?.nativeMode) return reject('access_changed');
      if (action.kind === 'send') {
        const plan = planSend(s, action);
        if ('error' in plan) return reject(plan.error);
        if (
          s.approvals.length ||
          (needsAccessConfirmation(s.capabilities.access) && !action.confirmUnknownAccess)
        )
          return reject('access_confirmation_required');
        if (action.text.trim() === '/compact') return reject('unsupported');
        if (action.attachments && !ch.media) return reject('unsupported');
        const content = action.attachments
          ? await ch.media!.inputs(commandId, action, live)
          : [{ type: 'text', text: action.text }];
        if (action.attachments) {
          await ch.refresh();
          if (
            !(await ch.checkTurn(action.expectedTurnId)) ||
            !live() ||
            ch.state.phase !== s.phase ||
            ch.state.approvals.length ||
            ch.state.capabilities.access?.nativeMode !== originalMode ||
            'error' in planSend(ch.state, action)
          )
            return reject('stale_turn');
        }
        // A native steer may interrupt a step or become a new turn. Never resubmit it as a prompt.
        submitted = true;
        const ack = await host.api(ch.route + (plan.route === 'newTurn' ? '/prompts' : '/steer'), {
          prompt_id: commandId,
          content,
        });
        if (ack.prompt_id !== commandId) return { commandId, state: 'unknown' };
        if (ack.status === 'queued') return { commandId, state: 'queued', delivery: 'queue' };
        if (ack.status === 'failed' || ack.status === 'blocked') return reject('native_rejected');
        if (ack.status !== 'running') return { commandId, state: 'unknown' };
        const turnId = await ch.opener(commandId);
        if (turnId && plan.route === 'newTurn')
          return { commandId, state: 'applied', delivery: 'newTurn', turnId };
        return { commandId, state: 'accepted', delivery: 'native' };
      }
      const turnId = action.expectedTurnId;
      if (action.kind === 'stop' && s.capabilities.stop) {
        submitted = true;
        const result = await host.api(ch.route + ':cancel', { agent_id: 'main' });
        return result.cancelled === true
          ? { commandId, state: 'accepted', turnId }
          : reject('stale_turn');
      }
      if (
        action.kind === 'approve' &&
        s.approvals.some(
          (r) =>
            r.turnId === turnId &&
            r.requestId === action.requestId &&
            r.decisions.includes(action.decision),
        )
      ) {
        const decision = action.decision === 'accept' ? 'approved' : 'rejected';
        submitted = true;
        const ack = await host.api(
          ch.route + '/interactions/' + encodeURIComponent(action.requestId),
          { kind: 'approval', decision },
        );
        return ack.outcome === decision
          ? { commandId, state: 'applied', turnId }
          : { commandId, state: 'unknown' };
      }
      return reject('unavailable');
    } catch (error) {
      if (error instanceof KapRejection)
        return reject(error.code === 40902 ? 'stale_request' : 'native_rejected');
      return submitted ? { commandId, state: 'unknown' } : reject('unavailable');
    } finally {
      this.busy.delete(target.nativeId);
    }
  }

  handoverBlocked(): boolean {
    if (this.resuming) return true;
    for (const entry of this.entries.values()) if (entry.channel?.handoverBlocked) return true;
    return false;
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.disconnect();
  }
}
