/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 命令幂等、审批竞争、状态查询与原生回执对账。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §2、§3.5–3.6、§5、§6、§12.4、§12.10、§12.18、§12.29、§12.31、§12.34、§12.46、§12.47
 * [关键不变量] 先持久化再派发，派发前重新校验原租约和作用域；未知结果禁止重发。
 *   发送沿用本机权限。除 RH-76 本人 Antigravity 输入外，权限未知时须逐次确认。停止不依赖权限快照。
 *   新建时两次核实工作区授权、客户端类型和当前连接协商的权限选项。
 *   新建命令查询、重放和回执都须复核原工作区，包括尚无会话 ID 的命令。
 *   RH-20 普通 open 只打开历史或附着原生实例。只有明确恢复才能启动后台。
 *   §12.31 改名和 Goal 写操作核对当前版本，回执归属原实例，不记录标题和目标正文。
 *   RH-64 Antigravity 限本人按当前项目明确选择原生空建，受理和派发核对同一侧车凭据。
 *   RH-76 本人沿用原生权限的输入须匹配授权工作区和当前租约，不能替旧端生成确认。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  canResumeNative,
  needsAccessConfirmation,
  phaseSchema,
  receiptSchema,
  supportsAttachments,
  supportsControl,
  supportsCreation,
  supportsNative,
} from '@agent-chamber/remote-protocol';
import type {
  CommandRequest,
  DeviceCommand,
  DeviceReceipt,
  NativeTarget,
  RemoteAction,
  RemoteCapabilities,
  RemoteCommandResult,
  RemotePhase,
  RemoteWorkspace,
} from '@agent-chamber/remote-protocol';
import { AuditAction } from '@agent-chamber/shared';
import { AuditService } from '../audit/audit.service';
import { advertised } from './remote-sessions.service';
import { claimAttachments, releaseDrafts } from './remote-attachment-links';
import { RemoteSignals } from './remote.signals';
import {
  RemoteStore,
  type Lease,
  type LockedEndpoint,
  type RemoteTransaction,
} from './remote.store';

// Pending belongs to the HTTP acceptance ledger. Native states come from the shared schema.
const PENDING = 'pending' satisfies RemoteCommandResult['state'];
// History reads and explicit native resumes serialize under the same action.
const OPEN = 'open' satisfies RemoteAction['kind'];
const state = receiptSchema.shape.state.enum;

interface TargetRow extends NativeTarget {
  title: string;
  leaseId: string;
  turnId: string | null;
  phase: RemotePhase;
  capabilities: RemoteCapabilities;
}

interface CommandRow {
  sameRuntime: boolean;
  /** Only the runtime published under the command's own lease can continue its draft. */
  resumedRuntimeId: string | null;
  endpointId: string;
  sessionId: string | null;
  commandId: string;
  digest: string;
  state: RemoteCommandResult['state'];
  kind: RemoteAction['kind'];
  result: RemoteCommandResult | null;
  creation: Extract<RemoteAction, { kind: 'create' }> | null;
  cleared: boolean;
  expired: boolean;
}

function publicResult(row: CommandRow, offline: boolean): RemoteCommandResult {
  if (row.cleared) throw new NotFoundException('Remote command not found');
  const fields = { ...row.result };
  if (!offline || row.expired || fields.resumedRuntimeId !== row.resumedRuntimeId)
    delete fields.resumedRuntimeId;
  return {
    ...fields,
    commandId: row.commandId,
    state: row.state === PENDING && row.expired ? state.unknown : row.state,
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
  };
}

/** Preflight only. The adapter validates native state again immediately before the call. */
export function ensureAction(
  session: Pick<TargetRow, 'phase' | 'turnId' | 'capabilities'> & { title?: string },
  action: RemoteAction,
  harness?: RemoteWorkspace['harness'],
): void {
  const { phase, turnId, capabilities: c } = session;
  if ('expectedTurnId' in action && action.expectedTurnId !== turnId)
    throw new ConflictException('Remote turn changed');
  switch (action.kind) {
    case 'rename':
    case 'goal':
      if (
        (phase === phaseSchema.enum.active ||
          phase === phaseSchema.enum.idle ||
          (action.kind === 'rename' && phase === phaseSchema.enum.unloaded)) &&
        session.title !== undefined &&
        supportsNative({ title: session.title, capabilities: c }, action)
      )
        return;
      break;
    case 'compact':
    case 'settings':
      if (phase === 'idle' && !turnId && supportsControl(c, action)) return;
      break;
    case 'fetch':
      if (c.media?.fetch) return;
      break;
    case OPEN:
      if (action.resume) {
        if (!action.historyPage && canResumeNative(session)) return;
        break;
      }
      // 新版分页仅授权当前已附着的边界。旧设备不会收到无法解析的新字段。
      if (action.historyPage) {
        if (
          (c.offline
            ? c.offline === 'history'
            : c.claude
              ? c.claude !== 'catalog'
              : phase !== 'unloaded') &&
          action.historyPage === c.historyPage
        )
          return;
        break;
      }
      if (c.offline || c.claude || phase !== 'unloaded' || c.resume) return;
      break;
    case 'stop':
      if (c.stop && turnId && ['active', 'approval', 'input'].includes(phase)) return;
      break;
    case 'approve':
      if (c.approve && turnId && (phase === 'approval' || phase === phaseSchema.enum.active))
        return;
      break;
    case 'send':
      if (
        !c.send ||
        c.controls?.compaction?.status === 'running' ||
        !supportsAttachments(c, action.attachments) ||
        action.text.trim() === '/compact'
      )
        break;
      if (action.antigravityAccess) {
        if (harness !== 'antigravity' || phase !== 'idle' || action.confirmUnknownAccess) break;
      } else if (needsAccessConfirmation(c.access) && action.confirmUnknownAccess !== true)
        throw new ConflictException('Remote access confirmation required');
      if (phase === 'idle' && !turnId && action.mode === 'auto') return;
      if (
        phase === phaseSchema.enum.active &&
        turnId &&
        c.busySend !== 'none' &&
        (action.mode === 'auto' || c.busySend === 'steer')
      )
        return;
      break;
  }
  throw new ConflictException('Remote action unavailable');
}

@Injectable()
export class RemoteCommandsService {
  constructor(
    private readonly store: RemoteStore,
    private readonly signals: RemoteSignals,
    private readonly audit: AuditService,
  ) {}

  private async lookup(
    tx: RemoteTransaction,
    ownerId: string,
    commandId: string,
  ): Promise<CommandRow | undefined> {
    const [row] = await tx.rows<CommandRow>(
      `SELECT c.endpoint_id AS "endpointId",c.command_id AS "commandId",c.session_id AS "sessionId",
        c.kind,c.digest,c.creation_target AS creation,c.result,c.state,c.expires_at<=clock_timestamp() AS expired,
        (s.runtime_id=c.runtime_id AND s.lease_id=c.lease_id AND e.lease_id=c.lease_id) IS TRUE AS "sameRuntime",
        CASE WHEN c.kind='open' AND c.runtime_id<>s.runtime_id AND s.lease_id=c.lease_id
          AND e.lease_id=c.lease_id THEN s.runtime_id END AS "resumedRuntimeId",
        (c.retired OR s.cleared_at IS NOT NULL OR (c.kind='create' AND NOT EXISTS (
          SELECT FROM jsonb_array_elements(e.workspaces) w
          WHERE w->>'installationId'=c.creation_target->>'installationId'
            AND w->>'workspaceId'=c.creation_target->>'workspaceId'
        )) OR (s.id IS NOT NULL AND NOT EXISTS (
          SELECT FROM jsonb_array_elements(e.workspaces) w
          WHERE w->>'installationId'=s.installation_id AND w->>'workspaceId'=s.workspace_id
        ))) AS cleared
      FROM remote_commands c JOIN remote_endpoints e ON e.id=c.endpoint_id
      LEFT JOIN remote_sessions s ON s.id=c.session_id
      WHERE c.owner_user_id=$1 AND c.command_id=$2 AND e.revoked_at IS NULL`,
      [ownerId, commandId],
    );
    return row;
  }

  async result(ownerId: string, commandId: string, offline = true): Promise<RemoteCommandResult> {
    const row = await this.store.transaction((tx) => this.lookup(tx, ownerId, commandId));
    if (!row) throw new NotFoundException('Remote command not found');
    return publicResult(row, offline);
  }

  /** On the second pass, allow only the same decision claim and the original runtime. */
  private async target(
    tx: RemoteTransaction,
    endpointId: string,
    endpoint: LockedEndpoint,
    req: CommandRequest,
    claimed: boolean,
    inputNegotiated: boolean,
  ): Promise<Pick<DeviceCommand, 'target' | 'action'>> {
    if (!endpoint.live || !this.signals.online(endpointId, endpoint.leaseId))
      throw new ConflictException('Remote endpoint offline');
    if (!('sessionId' in req)) {
      const workspace = advertised(endpoint.workspaces, req.action);
      if (
        !workspace ||
        !supportsCreation(
          this.signals.projectWorkspace(endpointId, endpoint.leaseId, workspace, true),
          req.action.access,
          req.action.antigravityProject,
        )
      )
        throw new ConflictException('Workspace unavailable');
      return { target: null, action: req.action };
    }
    const [session] = await tx.rows<TargetRow>(
      `SELECT installation_id AS "installationId", workspace_id AS "workspaceId",
      native_id AS "nativeId",runtime_id AS "runtimeId",lease_id AS "leaseId",turn_id AS "turnId",phase,capabilities,title
      FROM remote_sessions WHERE endpoint_id=$1 AND id=$2 AND cleared_at IS NULL`,
      [endpointId, req.sessionId],
    );
    const workspace = session && advertised(endpoint.workspaces, session);
    if (!session || !workspace) throw new NotFoundException('Remote session not found');
    if (session.runtimeId !== req.expectedRuntimeId || session.leaseId !== endpoint.leaseId)
      throw new ConflictException('Remote runtime changed');
    const { action } = req;
    const nativeWrite = action.kind === 'goal' || action.kind === 'rename';
    if (nativeWrite && !this.signals.supportsSessionTools(endpointId, session.leaseId))
      throw new ConflictException('Native session tools unavailable');
    ensureAction(session, action, workspace.harness);
    const resuming = action.kind === OPEN && action.resume;
    const desktopInput = action.kind === 'send' && workspace.harness === 'antigravity';
    if (desktopInput && !inputNegotiated)
      throw new ConflictException('Desktop input not negotiated');
    if (
      desktopInput &&
      action.antigravityAccess &&
      !this.signals.supportsAntigravityNativeInput(endpointId, session.leaseId)
    )
      throw new ConflictException({
        message: 'Antigravity Connector update required',
        data: { reason: 'antigravity_connector_update_required' },
      });
    if (
      resuming ||
      nativeWrite ||
      desktopInput ||
      action.kind === 'compact' ||
      action.kind === 'settings'
    ) {
      // Serialize explicit recovery with any pending open on the same instance.
      const [busy] = await tx.rows(
        `SELECT id FROM remote_approvals WHERE session_id=$1 AND closed_at IS NULL
         UNION ALL SELECT id FROM remote_commands WHERE session_id=$1 AND endpoint_id=$2
         AND command_id<>$3 AND kind=ANY($6::text[]) AND (state='pending' OR (kind<>'send' AND state='accepted'))
         AND runtime_id=$4 AND lease_id=$5 AND expires_at>clock_timestamp() LIMIT 1`,
        [
          req.sessionId,
          endpointId,
          req.commandId,
          session.runtimeId,
          session.leaseId,
          desktopInput
            ? ['send']
            : resuming
              ? [OPEN, 'rename', 'goal']
              : ['settings', 'compact', 'rename', 'goal', ...(nativeWrite ? [OPEN] : [])],
        ],
      );
      if (busy) throw new ConflictException('Remote controls busy');
    }
    await claimAttachments(tx, req.sessionId, req.commandId, session.runtimeId, action, claimed);
    if (action.kind === 'approve') {
      const [approval] = await tx.rows(
        `SELECT id FROM remote_approvals WHERE session_id=$1 AND runtime_id=$2
        AND turn_id=$3 AND request_id=$4 AND closed_at IS NULL AND request->'decisions' ? $5
        AND command_id IS NOT DISTINCT FROM $6::uuid`,
        [
          req.sessionId,
          session.runtimeId,
          action.expectedTurnId,
          action.requestId,
          action.decision,
          claimed ? req.commandId : null,
        ],
      );
      if (!approval) throw new ConflictException('Remote approval unavailable');
    }
    const { installationId, workspaceId, nativeId, runtimeId } = session;
    const target: NativeTarget = { installationId, workspaceId, nativeId, runtimeId };
    // Legacy v1 clients reject unknown action fields. Keep the confirmation in the HTTP
    // fingerprint and both authorization passes, and strip it only for these devices.
    if (
      action.kind === 'send' &&
      !session.capabilities.access &&
      !session.capabilities.media &&
      action.confirmUnknownAccess
    ) {
      const { kind, mode, text, expectedTurnId } = action;
      return { target, action: { kind, mode, text, expectedTurnId } };
    }
    return { target, action };
  }

  async submit(
    ownerId: string,
    endpointId: string,
    req: CommandRequest,
    offline = true,
    inputNegotiated = false,
    creationNegotiated = false,
  ): Promise<RemoteCommandResult> {
    // Strict schemas normalize property order. The same command id never authorizes a second delivery.
    const digest = createHash('sha256').update(JSON.stringify(req)).digest('hex');
    const { commandId, action } = req;
    if (
      action.kind === 'create' &&
      action.antigravityProject !== undefined &&
      !(inputNegotiated && creationNegotiated)
    )
      throw new ConflictException('Desktop creation not negotiated');
    const saved = await this.store.transaction(async (tx) => {
      const endpoint = await tx.lockEndpoint(ownerId, endpointId);
      const prior = await this.lookup(tx, ownerId, commandId);
      if (prior) {
        if (prior.cleared) throw new NotFoundException('Remote command not found');
        if (prior.endpointId !== endpointId || prior.digest !== digest)
          throw new ConflictException('Remote command ID conflict');
        return { existing: publicResult(prior, offline) };
      }
      if (!endpoint.leaseId) throw new ConflictException('Remote endpoint offline');
      await this.target(tx, endpointId, endpoint, req, false, inputNegotiated);
      const sessionId = 'sessionId' in req ? req.sessionId : null;
      const [inserted] = await tx.rows<{ expires: Date }>(
        `INSERT INTO remote_commands
        (owner_user_id,endpoint_id,command_id,session_id,lease_id,kind,digest,creation_target,runtime_id,state,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',clock_timestamp()+interval '30 seconds')
        ON CONFLICT(owner_user_id,command_id) DO NOTHING RETURNING expires_at AS expires`,
        [
          ownerId,
          endpointId,
          commandId,
          sessionId,
          endpoint.leaseId,
          action.kind,
          digest,
          // The digest pins the one-time selection. Only the durable workspace scope
          // is needed to authorize later result lookups, not the Sidecar binding itself.
          action.kind === 'create' ? { ...action, antigravityProject: undefined } : null,
          'sessionId' in req ? req.expectedRuntimeId : null,
        ],
      );
      if (!inserted) throw new ConflictException('Remote command ID conflict');
      if (action.kind === 'approve' && 'sessionId' in req) {
        const [claimed] = await tx.rows(
          `UPDATE remote_approvals SET command_id=$5
          WHERE session_id=$1 AND runtime_id=$2 AND turn_id=$3 AND request_id=$4
            AND closed_at IS NULL AND command_id IS NULL RETURNING id`,
          [sessionId, req.expectedRuntimeId, action.expectedTurnId, action.requestId, commandId],
        );
        if (!claimed) throw new ConflictException('Remote approval unavailable');
      }
      return { leaseId: endpoint.leaseId, expiresAt: inserted.expires.toISOString() };
    });
    if (saved.existing) return saved.existing;
    await this.auditCommand(ownerId, endpointId, commandId, action.kind, PENDING);
    // A second transaction fences revoke, reconnect, clear and turn changes during durable acceptance.
    const rejected = await this.store.transaction(async (tx) => {
      const endpoint = await tx.lockEndpoint(ownerId, endpointId);
      const row = await this.lookup(tx, ownerId, commandId);
      if (!row || row.cleared || row.state !== PENDING) return;
      let dispatched = false;
      if (!row.expired && endpoint.leaseId === saved.leaseId) {
        try {
          const delivery = await this.target(tx, endpointId, endpoint, req, true, inputNegotiated);
          const command: DeviceCommand = { commandId, ...delivery, expiresAt: saved.expiresAt };
          dispatched = this.signals.dispatch(endpointId, saved.leaseId, command);
        } catch (err) {
          if (!(err instanceof ConflictException || err instanceof NotFoundException)) throw err;
        }
      }
      if (!dispatched) {
        await tx.rows(
          `UPDATE remote_commands SET state='rejected',result='{"reason":"Not dispatched"}'
          WHERE owner_user_id=$1 AND command_id=$2`,
          [ownerId, commandId],
        );
        if (row.sessionId && action.kind === 'approve')
          await tx.rows(
            'UPDATE remote_approvals SET command_id=NULL WHERE session_id=$1 AND command_id=$2',
            [row.sessionId, commandId],
          );
        if (row.sessionId && action.kind === 'send' && action.attachments?.length)
          await releaseDrafts(tx, row.sessionId, commandId);
        return true;
      }
    });
    if (rejected)
      await this.auditCommand(ownerId, endpointId, commandId, action.kind, state.rejected);
    const result = await this.result(ownerId, commandId, offline);
    this.signals.refresh(ownerId, { endpointId, sessionId: result.sessionId, commandId });
    return result;
  }

  /** Reconciliation is permitted over a replacement lease. Never allow another device to resolve this owner's command. */
  async receipt(lease: Lease, receipt: DeviceReceipt): Promise<void> {
    const { ownerId, endpointId } = lease;
    const { commandId, created, ...publicFields } = receipt;
    const change = await this.store.transaction(async (tx) => {
      const endpoint = await tx.renew(lease);
      const row = await this.lookup(tx, ownerId, commandId);
      if (
        !row ||
        row.endpointId !== endpointId ||
        row.cleared ||
        (row.kind === 'compact' && !row.sameRuntime) ||
        row.state === state.applied ||
        row.state === state.rejected
      )
        return;
      // RH-64. Creation is empty. A send receipt must not bind this command to a session.
      // Reconciliation can still arrive on a later lease after the directory ACK was lost.
      if (
        row.creation &&
        advertised(endpoint.workspaces, row.creation)?.harness === 'antigravity' &&
        (receipt.state === state.accepted ||
          receipt.state === state.queued ||
          receipt.delivery ||
          receipt.turnId ||
          (receipt.state === state.applied) !== !!created)
      )
        return;
      // A native write never queues a prompt or creates a session. A different lease has
      // no authority to settle it, and native errors may contain a private objective.
      if (row.kind === 'rename' || row.kind === 'goal') {
        if (
          !row.sameRuntime ||
          receipt.state === state.accepted ||
          receipt.state === state.queued ||
          receipt.delivery ||
          receipt.turnId ||
          created ||
          receipt.resumedRuntimeId
        )
          return;
        delete publicFields.reason;
      }
      if (
        row.state === state.queued &&
        receipt.state !== state.applied &&
        receipt.state !== state.rejected
      )
        return;
      if (
        row.kind === 'compact' &&
        (receipt.state === state.queued ||
          (row.state === state.unknown && receipt.state === state.accepted))
      )
        return;
      if (
        row.state === state.accepted &&
        ((row.kind !== 'compact' && receipt.state === state.unknown) ||
          receipt.state === state.accepted)
      )
        return;
      if (row.state === 'unknown' && receipt.state === 'unknown') return;
      // No automatic send after timeout, reconnect, replacement or a delayed receipt.
      // The content of the draft has still not left the browser.
      if (receipt.resumedRuntimeId) {
        if (row.kind !== OPEN || created || receipt.state !== state.applied) return;
        if (row.expired || row.resumedRuntimeId !== receipt.resumedRuntimeId)
          delete publicFields.resumedRuntimeId;
      }
      let sessionId = row.sessionId;
      if (created) {
        if (
          row.kind !== 'create' ||
          row.creation?.installationId !== created.installationId ||
          row.creation.workspaceId !== created.workspaceId
        )
          return;
        const [target] = await tx.rows(
          `SELECT id FROM remote_sessions WHERE endpoint_id=$1 AND installation_id=$2
          AND workspace_id=$3 AND native_id=$4 AND runtime_id=$5 AND cleared_at IS NULL`,
          [
            endpointId,
            created.installationId,
            created.workspaceId,
            created.nativeId,
            created.runtimeId,
          ],
        );
        if (!target || (sessionId && sessionId !== target.id)) return;
        sessionId = target.id;
      }
      if (row.kind === 'create' && receipt.state === 'applied' && !sessionId) return;
      if (row.kind === 'fetch' && receipt.state === state.applied) {
        const [available] = await tx.rows(
          `SELECT id FROM remote_attachments WHERE session_id=$1 AND attachment_id=$2
           AND source='fetch' AND object_key IS NOT NULL AND expires_at>clock_timestamp()`,
          [sessionId, commandId],
        );
        if (!available) return;
      }
      if (sessionId && row.kind === 'send' && receipt.state === state.rejected)
        await releaseDrafts(tx, sessionId, commandId);
      await tx.rows(
        `UPDATE remote_commands SET session_id=$3,state=$4,result=$5
        WHERE owner_user_id=$1 AND command_id=$2`,
        [ownerId, commandId, sessionId, receipt.state, publicFields],
      );
      if (row.kind === 'approve' && sessionId) {
        if (receipt.state === 'applied')
          await tx.rows(
            'UPDATE remote_approvals SET closed_at=clock_timestamp() WHERE session_id=$1 AND command_id=$2 AND closed_at IS NULL',
            [sessionId, commandId],
          );
        if (receipt.state === state.rejected)
          await tx.rows(
            'UPDATE remote_approvals SET command_id=NULL WHERE session_id=$1 AND command_id=$2 AND closed_at IS NULL',
            [sessionId, commandId],
          );
      }
      return { kind: row.kind, sessionId };
    });
    if (!change) return;
    this.signals.refresh(ownerId, {
      endpointId,
      sessionId: change.sessionId ?? undefined,
      commandId,
    });
    await this.auditCommand(ownerId, endpointId, commandId, change.kind, receipt.state);
  }

  private async auditCommand(
    ownerId: string,
    endpointId: string,
    commandId: string,
    kind: string,
    state: string,
  ): Promise<void> {
    await this.audit.log({
      actorId: ownerId,
      action: state === PENDING ? AuditAction.CREATE : AuditAction.UPDATE,
      entityType: 'remote_command',
      entityId: commandId,
      newData: { endpointId, kind, state },
    });
  }
}
