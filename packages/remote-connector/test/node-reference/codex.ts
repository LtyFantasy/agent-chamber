/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Remote Harness · Codex 共享实例
 * [代码职责]
 *   - 仅发现授权目录。加入原生线程、获取正文、按当前轮次执行一次控制。
 * [权威文档]
 *   - Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §3.3–4、§4、§6、§8.2、§10.3、§12.4–5、§12.10、§12.18、§12.21、§12.24、§12.29
 * [关键不变量]
 *   - 仅允许主动设置命令改变既有线程权限。只有当前范围且允许创建的工作区可新建会话。RPC 失败不改投。
 *   - 新建按 §12.4 区分旧请求和原生默认，权限显示只采信 thread/start 的实际回读。
 *   - 设置、压缩和附件合同另见 §3.5–3.6、§9.3、§10.3.5。
 *   - 发送前按最新原生权限核对本次确认。只有明确的原生终态可结束对应轮次。
 *   - Topic 提醒只能向已附着的原线程发送固定模板，不能回答追问、代批或确认未知权限。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { randomUUID } from 'node:crypto';
import { planSend, type HarnessAdapter } from '@agent-chamber/harness-core';
import {
  creationModes,
  needsAccessConfirmation,
  OBSERVATION_LIMIT,
  type RemoteObservation,
  supportsControl,
  supportsNative,
  supportsAttachments,
  topicReminder,
  type RemoteControls,
  type DeviceCommand,
  type DeviceReceipt,
  type NativeTarget,
} from '@agent-chamber/remote-protocol';
import { nativeGoal } from './codex-native';
import { historyBatch, headRequest, HistoryError, type NativeHistory } from './codex-history';
import { CodexRpc, NativeRejection, type CodexTransport } from './codex-rpc';
import {
  bounded,
  CodexSession,
  phase,
  type Publish,
  type Thread,
  type Turn,
  type NativeSettings,
} from './codex-session';
import type { ResolveProject } from './discovery';
import { allows, type WorkspaceGrant } from './pairing';
import type { Journal } from './journal';
import { modelOption, settingsParams } from './codex-controls';
import type { MediaRelay, NativeInput } from './codex-media';
import type { TopicOrigin } from './codex-collaboration';
import { markActivity } from './session-directory';

type ThreadResult = { thread: Thread; cwd?: string } & NativeSettings & NativeHistory;
type Page<T> = { data: T[]; nextCursor?: string | null };

function eligible(thread: Thread): boolean {
  return (
    !!thread?.id &&
    !thread.ephemeral &&
    !thread.archived &&
    !thread.parentThreadId &&
    thread.source !== 'subAgent' &&
    !(thread.source && typeof thread.source === 'object' && 'subAgent' in thread.source)
  );
}

function inScope(grant: WorkspaceGrant, thread: Thread, expected?: string): boolean {
  return eligible(thread) && (!expected || thread.id === expected) && allows(grant, thread.cwd);
}

function identity(session: CodexSession): NativeTarget {
  const { nativeId, workspaceId, installationId, runtimeId } = session.state;
  return { nativeId, workspaceId, installationId, runtimeId };
}

/** 每条原生连接分配独立 runtimeId。旧命令及审批不能跨断线后的订阅使用。 */
export class CodexAdapter implements HarnessAdapter {
  private readonly runtimeId = randomUUID();
  private rpc!: CodexRpc;
  private sessions = new Map<string, CodexSession>();
  private busy = new Set<string>();
  private poll?: NodeJS.Timeout;
  private publish!: Publish;
  private closed = false;
  private scanning = false;
  // Only confirmed by a complete, workspace-filtered native scan, never by elapsed silence.
  private observations: { sample: RemoteObservation; phase: CodexSession['phaseIdentity'] }[] = [];

  presence(): RemoteObservation[] {
    if (this.closed) return [];
    return this.observations
      .filter(({ sample: item, phase }) => {
        const current = this.sessions.get(item.nativeId);
        return (
          current &&
          current.phaseIdentity === phase &&
          !this.busy.has(item.nativeId) &&
          current.state.turnId === item.turnId &&
          current.state.phase === item.phase &&
          current.state.workspaceId === item.workspaceId &&
          current.state.installationId === item.installationId
        );
      })
      .map(({ sample }) => sample);
  }
  private models: NonNullable<RemoteControls['models']> = [];
  private readonly reportOrigin?: (frame: TopicOrigin) => void;

  constructor(
    private readonly transport: CodexTransport,
    private readonly grants: WorkspaceGrant[],
    private readonly journal: Pick<
      Journal,
      'bindProfile' | 'wasOpened' | 'remember' | 'usageCache'
    >,
    private readonly disconnected: () => void,
    private readonly media?: MediaRelay,
    reportOrigin?: CodexAdapter['reportOrigin'],
    private readonly resolveProject?: ResolveProject,
  ) {
    this.reportOrigin = reportOrigin;
  }

  get workspaces() {
    return this.grants.filter((g) => allows(g, g.cwd)).map((g) => g.view);
  }

  /** 云端每次派发都校验当前租约，重连时复报本机仍有效的会话。 */
  announce() {
    for (const session of this.sessions.values()) {
      if (allows(session.grant, session.grant.cwd)) session.announce();
    }
  }

  async start(publish: Publish): Promise<void> {
    this.publish = publish;
    this.rpc = new CodexRpc(
      this.transport,
      (event) => {
        if (this.closed) return;
        const id = event.params?.threadId;
        if (typeof id !== 'string') return;
        const session = this.sessions.get(id);
        if (!session) {
          if (event.method === 'turn/started' || event.method === 'turn/completed') {
            const turnId = (event.params.turn as { id?: unknown })?.id;
            if (typeof turnId === 'string')
              for (const parent of this.sessions.values())
                parent.childTurn(id, turnId, event.method === 'turn/started');
          }
          return;
        }
        const origin = session.event(event);
        if (origin) this.reportOrigin?.(origin);
      },
      this.disconnected,
    );
    const profile = await this.rpc.initialize();
    if (this.transport.expectedHome && profile !== this.transport.expectedHome)
      throw new Error('Codex profile changed after discovery');
    // 共享 WS 与本机代理可能共用历史目录，却属于不同执行实例。禁止无提示换通道。
    if ('proxy' in this.transport) this.journal.bindProfile('proxy:' + profile);
    else this.journal.bindProfile('ws:' + profile, this.transport.managed ? 'desktop' : 'external');
    if (this.rpc.sessionMedia) {
      try {
        const options = this.pages<Parameters<typeof modelOption>[0]>('model/list', {
          includeHidden: false,
        });
        for await (const row of options) {
          const model = modelOption(row);
          if (model && !this.models.some((m) => m.id === model.id)) this.models.push(model);
          if (this.models.length === 64) break;
        }
      } catch (error) {
        if (!(error instanceof NativeRejection)) throw error;
        this.models = [];
      }
    }
  }

  private async *pages<T>(method: string, params: object): AsyncGenerator<T> {
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const page: Page<T> = await this.rpc.call(method, { ...params, limit: 100, cursor });
      for (const item of page.data) yield item;
      cursor = page.nextCursor ?? null;
      if (cursor && seen.has(cursor)) throw new Error('Invalid catalogue cursor');
      if (cursor) seen.add(cursor);
    } while (cursor && !this.closed);
  }

  /** 先按原生目录筛选持久会话，再补查尚未索引的已加载线程。未授权时绝不读正文或云端投影。 */
  async discover(): Promise<void> {
    if (this.scanning || this.closed) return;
    this.scanning = true;
    try {
      const loaded = new Set<string>();
      for await (const id of this.pages<string>('thread/loaded/list', {})) loaded.add(id);
      const found = new Set<string>();
      const samples: typeof this.observations = [];
      const observedAt = new Date().toISOString();
      const observe = (thread: Thread) => {
        const s = this.sessions.get(thread.id);
        if (!s || this.busy.has(thread.id) || !inScope(s.grant, thread)) return;
        const native = phase(thread.status, s.state.approvals.length > 0);
        // Disagreement between thread/list and live subscription cannot prove idle.
        if (native !== s.state.phase || (native === 'idle' && !loaded.has(thread.id))) return;
        samples.push({
          sample: { ...identity(s), phase: native, turnId: s.state.turnId, observedAt },
          phase: s.phaseIdentity,
        });
      };
      // 自动模式只做一次全量分页，不用已有目录反推过滤条件，新项目在下一轮即可出现。
      for (const fixed of this.resolveProject ? [undefined] : this.grants) {
        if (fixed && !allows(fixed, fixed.cwd)) continue;
        const params = {
          ...(fixed && { cwd: fixed.cwd, sourceKinds: ['cli', 'vscode', 'appServer'] }),
          modelProviders: [],
          archived: false,
        };
        for await (const thread of this.pages<Thread>('thread/list', params)) {
          if (this.closed) return;
          if (!eligible(thread) || found.has(thread.id)) continue;
          const grant = fixed ?? this.resolveProject?.(thread.cwd);
          if (!grant || !inScope(grant, thread)) continue;
          found.add(thread.id);
          await this.catalogue(thread, grant, loaded.has(thread.id));
          observe(thread);
        }
      }
      for (const id of loaded) {
        // A loaded ID alone is not consent. Wait for the workspace-filtered index
        // instead of reading unrelated windows, even with includeTurns=false.
        if (found.has(id) || this.busy.has(id) || !this.sessions.has(id)) continue;
        const result = await this.metadata(id);
        if (!result) continue; // 尚未物化或正好关闭
        const grant = this.grants.find((g) => inScope(g, result.thread, id));
        if (grant) {
          await this.catalogue(result.thread, grant, true);
          observe(result.thread);
        } else this.forget(id);
      }
      // Prefer loaded sessions within the bounded heartbeat. Omitted entries stay unknown.
      this.observations = samples
        .sort(
          (a, b) => Number(loaded.has(b.sample.nativeId)) - Number(loaded.has(a.sample.nativeId)),
        )
        .slice(0, OBSERVATION_LIMIT);
    } finally {
      this.scanning = false;
      if (!this.closed && !this.poll) {
        this.poll = setInterval(() => void this.discover().catch(this.disconnected), 10000);
      }
    }
  }

  private async metadata(threadId: string): Promise<ThreadResult | undefined> {
    try {
      return await this.rpc.call<ThreadResult>('thread/read', { threadId, includeTurns: false });
    } catch (error) {
      if (error instanceof NativeRejection) return;
      throw error;
    }
  }

  private forget(id: string) {
    this.sessions.get(id)?.close();
    this.sessions.delete(id);
  }

  private async catalogue(thread: Thread, grant: WorkspaceGrant, loaded: boolean) {
    const id = thread.id;
    if (this.busy.has(id) || this.closed) return;
    let session = this.sessions.get(id);
    if (session?.grant !== grant) {
      this.forget(id);
      session = undefined;
    }
    if (session?.attached && loaded) {
      // Older app servers omit item clocks. Only an advancing native thread
      // timestamp can fill this gap, never the time of this scan.
      const directory = markActivity(session.state.directory, thread.updatedAt * 1000);
      if (directory !== session.state.directory) {
        session.state.directory = directory;
        session.announce();
      }
      return;
    }
    const before = session && JSON.stringify(session.state);
    if (!session) {
      session = new CodexSession(
        grant,
        this.runtimeId,
        thread,
        this.publish,
        this.disconnected,
        this.rpc.legacyItemIds,
        this.rpc.sessionControls,
        this.models,
        this.rpc.sessionMedia ? this.media : undefined,
        this.rpc,
        this.rpc.paginated
          ? this.journal.usageCache?.(grant.view.installationId, grant.view.workspaceId, thread.id)
          : undefined,
      );
      this.sessions.set(id, session);
    } else {
      if (!loaded) session.close();
      session.refresh(thread);
    }
    // 断线后仅重订阅已打开且仍加载的线程，不自动唤醒沉睡会话。
    if (loaded && this.journal.wasOpened(id, grant.view.workspaceId)) {
      this.busy.add(id);
      try {
        await this.resume(session);
        return;
      } catch (error) {
        if (!(error instanceof NativeRejection || error instanceof HistoryError)) throw error;
        session.state.incomplete = true;
      } finally {
        this.busy.delete(id);
      }
    }
    if (JSON.stringify(session.state) !== before) session.announce();
  }

  private async resume(session: CodexSession, current = () => true) {
    const { nativeId, workspaceId } = session.state;
    session.beginAttach();
    try {
      const result = await this.rpc.call<ThreadResult>('thread/resume', {
        threadId: nativeId,
        ...(this.rpc.paginated && { excludeTurns: true, initialTurnsPage: headRequest }),
      });
      const { thread, cwd } = result;
      if (!inScope(session.grant, thread, nativeId) || (cwd && !allows(session.grant, cwd))) {
        this.forget(nativeId);
        throw new NativeRejection();
      }
      const valid = () =>
        !this.closed &&
        current() &&
        this.sessions.get(nativeId) === session &&
        allows(session.grant, session.grant.cwd);
      // 分页响应可能返回空 turns。先拿到活动头和最近消息，才能应用缓冲中的审批及插话。
      const paged = this.rpc.paginated && !thread.turns.length;
      const page = paged ? await historyBatch(this.rpc, thread, result, valid) : undefined;
      if (!valid()) throw new HistoryError();
      this.journal.remember(nativeId, workspaceId);
      session.attach(page ? { ...thread, turns: page.turns } : thread, result, page);
      if (valid()) await session.nativeTools(this.rpc);
    } finally {
      session.finishAttach();
    }
  }

  /** 只供离线适配器在新连接完成原生发现后调用。禁止跨工作区、改派或创建替代线程。 */
  async resumeOffline(command: DeviceCommand, current: () => boolean): Promise<DeviceReceipt> {
    const { commandId, target, action } = command;
    const session = target && this.sessions.get(target.nativeId);
    if (
      !target ||
      !session ||
      command.notification ||
      action.kind !== 'open' ||
      action.resume !== true ||
      action.historyPage ||
      target.runtimeId === this.runtimeId ||
      target.installationId !== session.state.installationId ||
      target.workspaceId !== session.state.workspaceId
    )
      return { commandId, state: 'rejected', reason: 'stale_target' };
    // 复用已有的 metadata、resume、原生权限回读和历史补页，不传任何模型或权限覆盖。
    const result = await this.execute(
      { ...command, action: { kind: 'open' }, target: identity(session) },
      current,
    );
    if (result.state !== 'applied') return result;
    const valid = () =>
      current() &&
      !this.closed &&
      session.attached &&
      ['idle', 'active', 'approval', 'input'].includes(session.state.phase) &&
      this.sessions.get(target.nativeId) === session &&
      allows(session.grant, session.grant.cwd);
    if (!valid()) return { commandId, state: 'unknown' };
    await this.publish({ session: { ...session.state }, messages: [] });
    return valid()
      ? { commandId, state: 'applied', resumedRuntimeId: this.runtimeId }
      : { commandId, state: 'unknown' };
  }

  async execute(
    command: DeviceCommand,
    current: () => boolean = () => true,
  ): Promise<DeviceReceipt> {
    const { commandId, action, target, notification } = command;
    const reject = (reason: string): DeviceReceipt => ({ commandId, state: 'rejected', reason });
    const live = () => !this.closed && current() && Date.parse(command.expiresAt) > Date.now();
    if (!live()) return reject('expired');
    if (action.kind === 'open' && action.resume) return reject('stale_target');
    // 即使绕过网络解码调用适配器，也只接受同一固定模板。所有控制类动作在任何 RPC 前拒绝。
    if (
      notification &&
      (!target ||
        action.kind !== 'send' ||
        action.attachments ||
        action.confirmUnknownAccess ||
        action.text !== topicReminder(notification))
    )
      return reject('invalid_notification');
    // 只读翻页不占用发送、停止、审批通道。相同原生线程一次最多补一页。
    const key =
      action.kind === 'open' && action.historyPage
        ? 'history:' + target?.nativeId
        : action.kind === 'fetch'
          ? 'fetch:' + commandId
          : (target?.nativeId ?? 'create');
    // 不在设备缓存控制队列。重叠请求立即退回，重试须由人类重新做出决定。
    if (this.busy.has(key)) return reject('busy');
    this.busy.add(key);
    try {
      if (action.kind === 'create') {
        const grant = this.grants.find(
          (g) =>
            g.view.installationId === action.installationId &&
            g.view.workspaceId === action.workspaceId,
        );
        if (
          target ||
          !grant ||
          grant.view.harness !== 'codex' ||
          !grant.view.create ||
          !allows(grant, grant.cwd)
        )
          return reject('workspace');
        const { access } = action;
        if (access !== undefined && access !== 'native' && !creationModes('codex').includes(access))
          return reject('unavailable');
        // 旧网页承诺只读且沿用本机审批。新网页明确选 native 时两个覆盖字段都不发送。
        const params: { cwd: string; sandbox?: string; approvalPolicy?: string } = {
          cwd: grant.cwd,
        };
        switch (access) {
          case undefined:
            params.sandbox = 'read-only';
            break;
          case 'native':
            break;
          case 'readOnly':
          case 'workspaceWrite':
            params.sandbox = access === 'readOnly' ? 'read-only' : 'workspace-write';
            params.approvalPolicy = 'on-request';
            break;
          case 'dangerFullAccess':
            params.sandbox = 'danger-full-access';
            params.approvalPolicy = 'never';
            break;
          default:
            return reject('unavailable');
        }
        const result = await this.rpc.call<ThreadResult>('thread/start', params);
        const { thread, cwd } = result;
        if (!inScope(grant, thread) || (cwd && !allows(grant, cwd)))
          return { commandId, state: 'unknown' };
        const session = new CodexSession(
          grant,
          this.runtimeId,
          thread,
          this.publish,
          this.disconnected,
          this.rpc.legacyItemIds,
          this.rpc.sessionControls,
          this.models,
          this.rpc.sessionMedia ? this.media : undefined,
          this.rpc,
          this.rpc.paginated
            ? this.journal.usageCache?.(
                grant.view.installationId,
                grant.view.workspaceId,
                thread.id,
              )
            : undefined,
        );
        this.sessions.set(thread.id, session);
        this.journal.remember(thread.id, grant.view.workspaceId);
        session.attach(thread, result);
        if (live()) await session.nativeTools(this.rpc);
        return { commandId, state: 'applied', created: identity(session) };
      }
      const session = target && this.sessions.get(target.nativeId);
      if (
        !target ||
        !session ||
        target.runtimeId !== this.runtimeId ||
        session.state.installationId !== target.installationId ||
        session.state.workspaceId !== target.workspaceId
      ) {
        return reject('stale_target');
      }
      const { nativeId: threadId } = target;
      const { state, grant } = session;
      const originalPhase = session.phaseIdentity;
      if (
        notification &&
        (!session.attached ||
          !state.capabilities.send ||
          state.approvals.length > 0 ||
          needsAccessConfirmation(state.capabilities.access))
      )
        return reject('unavailable');
      if (!allows(grant, grant.cwd)) return reject('workspace');
      let fresh = await this.metadata(threadId);
      if (!fresh || !inScope(grant, fresh.thread, threadId)) {
        this.forget(threadId);
        return reject('workspace');
      }
      if (!live()) return reject('expired');
      if (action.kind === 'open') {
        if (action.historyPage) {
          const previous = session.history;
          if (
            !previous ||
            action.historyPage !== previous.token ||
            !session.attached ||
            fresh.thread.status.type === 'notLoaded'
          )
            return reject('stale_target');
          const valid = () =>
            live() &&
            session.attached &&
            session.history === previous &&
            this.sessions.get(threadId) === session &&
            allows(grant, grant.cwd);
          const page = await historyBatch(this.rpc, fresh.thread, previous, valid);
          if (!valid()) return reject('stale_target');
          session.prepend(page);
        } else if (!session.attached) await this.resume(session, live);
        else session.announce();
        return { commandId, state: 'applied' };
      }
      if (!session.attached || fresh.thread.status.type === 'notLoaded')
        return reject('open_required');
      if (action.kind === 'fetch') {
        if (!session.media || !state.capabilities.media?.fetch) return reject('unavailable');
        try {
          await session.media.fetch(commandId, action, live);
          return { commandId, state: 'applied' };
        } catch {
          return reject(live() ? 'file_unavailable' : 'expired');
        }
      }
      if (action.kind === 'rename' || action.kind === 'goal') {
        const unknown: DeviceReceipt = { commandId, state: 'unknown' };
        const valid = () =>
          live() &&
          this.sessions.get(threadId) === session &&
          session.attached &&
          allows(grant, grant.cwd);
        const ready = () =>
          valid() &&
          !session.controls.running &&
          !state.approvals.length &&
          ['idle', 'active'].includes(state.phase) &&
          supportsNative(state, action);
        if (!ready() || !['idle', 'active'].includes(phase(fresh.thread.status)))
          return reject('unavailable');
        if (action.kind === 'rename') {
          if (
            bounded(fresh.thread.name || fresh.thread.preview || 'Codex', 512).text !==
            action.expectedTitle
          )
            return reject('stale_target');
          try {
            await this.rpc.call('thread/name/set', { threadId, name: action.title });
          } catch (error) {
            if (error instanceof NativeRejection) session.disableRename();
            throw error;
          }
          if (!valid()) return unknown;
          const check = await this.metadata(threadId);
          if (
            !valid() ||
            !check ||
            !inScope(grant, check.thread, threadId) ||
            check.thread.name !== action.title
          )
            return unknown;
          state.title = check.thread.name;
          session.announce();
        } else {
          if (!(await session.readGoal(this.rpc)) || !ready()) return reject('stale_target');
          const status = action.operation === 'pause' ? 'paused' : 'active';
          // Never create a goal, replace its objective, start a turn or send a prompt here.
          const result =
            action.operation === 'cancel'
              ? await this.rpc.call<{ cleared: boolean }>('thread/goal/clear', {
                  threadId,
                  origin: 'user',
                })
              : await this.rpc.call<{ goal: unknown }>('thread/goal/set', {
                  threadId,
                  status,
                  origin: 'user',
                });
          if (!valid() || !(await session.readGoal(this.rpc)) || !valid()) return unknown;
          const goal = state.capabilities.native?.goal;
          if ('cleared' in result) {
            if (result.cleared !== true || goal) return unknown;
          } else if (
            !goal ||
            goal.status !== status ||
            goal.revision !== nativeGoal(threadId, result.goal)?.revision
          )
            return unknown;
        }
        return { commandId, state: 'applied' };
      }
      if (action.kind === 'compact' || action.kind === 'settings') {
        if (state.phase !== 'idle' || state.turnId !== null || fresh.thread.status.type !== 'idle')
          return reject('busy');
        if (!supportsControl(state.capabilities, action)) return reject('unavailable');
        if (action.kind === 'compact') {
          session.controls.start(commandId);
          try {
            await this.rpc.call('thread/compact/start', { threadId });
            return { commandId, state: 'accepted' };
          } catch (error) {
            session.controls.end(error instanceof NativeRejection ? 'failed' : 'unknown');
            throw error;
          }
        }
        const watch = session.controls.watchSettings();
        try {
          await this.rpc.call('thread/settings/update', settingsParams(threadId, action.change));
          if (!(await watch.wait()) || !session.attached) return { commandId, state: 'unknown' };
          return session.controls.matches(action.change, state.capabilities.access)
            ? { commandId, state: 'applied' }
            : reject('settings_changed');
        } finally {
          watch.stop();
        }
      }
      if (action.expectedTurnId !== state.turnId) return reject('stale_turn');
      if (state.turnId && fresh.thread.status.type !== 'active') return reject('stale_turn');
      if (action.kind === 'send') {
        if (
          notification &&
          (state.approvals.length > 0 ||
            session.phaseIdentity !== originalPhase ||
            this.sessions.get(threadId) !== session ||
            needsAccessConfirmation(state.capabilities.access))
        )
          return reject('unavailable');
        if (!action.attachments?.length && action.text.trim() === '/compact')
          return reject('unavailable');
        if (!supportsAttachments(state.capabilities, action.attachments))
          return reject('unavailable');
        let input: NativeInput[] = [
          { type: 'text', text: notification ? topicReminder(notification) : action.text },
        ];
        if (action.attachments?.length) {
          if (!session.media || 'error' in planSend(state, action)) return reject('unavailable');
          if (
            needsAccessConfirmation(state.capabilities.access) &&
            action.confirmUnknownAccess !== true
          )
            return reject('access_confirmation_required');
          try {
            input = await session.media.inputs(commandId, action, live);
          } catch {
            return reject(live() ? 'transfer_failed' : 'expired');
          }
          if (!live()) return reject('expired');
          fresh = await this.metadata(threadId);
          if (!fresh || !inScope(grant, fresh.thread, threadId)) return reject('workspace');
          if (!live()) return reject('expired');
          if (!session.attached || this.sessions.get(threadId) !== session)
            return reject('open_required');
          if (state.turnId !== action.expectedTurnId) return reject('stale_turn');
        }
        if (phase(fresh.thread.status) !== state.phase) return reject('unavailable');
        const plan = planSend(state, action);
        if ('error' in plan) return reject(plan.error);
        // thread/read 只有目录与状态。等待它返回期间，桌面可能已改过权限。
        if (
          needsAccessConfirmation(state.capabilities.access) &&
          action.confirmUnknownAccess !== true
        )
          return reject('access_confirmation_required');
        if (plan.route === 'steer') {
          const expectedTurnId = state.turnId;
          const { turnId } = await this.rpc.call<{ turnId: string }>('turn/steer', {
            threadId,
            input,
            expectedTurnId,
          });
          if (turnId !== expectedTurnId) return { commandId, state: 'unknown' };
          return { commandId, state: 'applied', delivery: 'steer', turnId };
        }
        if (plan.route !== 'newTurn' || fresh.thread.status.type !== 'idle')
          return reject('stale_turn');
        const { turn } = await this.rpc.call<{ turn: Turn }>('turn/start', { threadId, input });
        return turn?.id
          ? { commandId, state: 'applied', delivery: 'newTurn', turnId: turn.id }
          : { commandId, state: 'unknown' };
      }
      const turnId = action.expectedTurnId;
      if (action.kind === 'stop' && state.capabilities.stop) {
        await this.rpc.call('turn/interrupt', { threadId, turnId });
        return { commandId, state: 'accepted', turnId };
      }
      if (action.kind === 'approve' && state.capabilities.approve) {
        const request = session.decide(action.requestId, action.decision);
        if (request === undefined) return reject('stale_request');
        if (!live()) return reject('expired');
        this.rpc.decide(request, action.decision);
        // 原生请求已发送。由 resolved 和实际工具终态确认两端竞争结果。
        return { commandId, state: 'accepted', turnId };
      }
      return reject('unavailable');
    } catch (error) {
      if (action.kind === 'open' && error instanceof HistoryError) return reject(error.reason);
      return error instanceof NativeRejection
        ? reject('native_rejected')
        : { commandId, state: 'unknown' };
    } finally {
      this.busy.delete(key);
    }
  }

  /** 审批 ID 与压缩进度依赖本次 RPC，普通推理由独立 App Server 继续执行。 */
  handoverBlocked(): boolean {
    for (const session of this.sessions.values()) {
      if (
        session.controls.running ||
        (session.attached &&
          (session.state.phase === 'approval' ||
            session.state.phase === 'input' ||
            session.state.approvals.length))
      )
        return true;
    }
    return false;
  }

  async close() {
    this.closed = true;
    clearInterval(this.poll);
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    this.rpc?.close();
  }
}
