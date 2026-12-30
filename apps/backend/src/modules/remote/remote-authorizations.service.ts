/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 浏览器与跨设备授权
 * [代码职责] 签发五分钟申请、预览、决定、本人查询领取状态、设备轮询与幂等领取。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §12.4、§12.9、§12.18、§12.34、§12.40、§12.42、§12.45
 * [关键不变量] 预览不占用申请，短码不能替代链接，领取须设备秘密与批准标识。锁顺序为账号、申请、设备。
 *   恢复申请批准时已有目标设备，只有领取后才向本人返回设备 ID。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  USER_CODE_ALPHABET,
  authorizationDecisionResultSchema,
  type authorizationClaimSchema,
  type authorizationDecisionSchema,
  type authorizationPreviewSchema,
  type authorizationStartSchema,
  type AuthorizationClaim,
  type AuthorizationDecision,
  type AuthorizationPoll,
  type AuthorizationPreview,
  type AuthorizationStart,
  type AuthorizationStatus,
  type RemoteWorkspace,
} from '@agent-chamber/remote-protocol';
import { AuditAction } from '@agent-chamber/shared';
import { AuditService } from '../audit/audit.service';
import { discoveryExclusions } from './remote-discovery';
import { RemoteSignals } from './remote.signals';
import { digest, RemoteStore } from './remote.store';
import { type DeviceProof, pinIdentity, verifyClaim } from './remote-identity';
import { recoveryTargets, replaceDevice, validateRecovery } from './remote-recovery';

/** Reuse the public decision states for both persistence and delivery to the device. */
const decisionStatus = authorizationDecisionResultSchema.shape.status.enum;

// A pending request can outlive a server upgrade. Preview and claim must agree on its scope.
function requestedDiscovery(
  request?:
    | (NonNullable<AuthorizationPreview['discovery']> & {
        dshAware?: true;
        claudeAware?: true;
        antigravityAware?: true;
      })
    | null,
) {
  if (request)
    return {
      excludedHarnesses: discoveryExclusions(
        request,
        request.dshAware,
        request.claudeAware,
        request.antigravityAware,
      ),
    };
}

// Recovery must compare the requested client set. An old five-client request
// restoring the same five-client grant does not expand the device scope.
function includesAntigravity(
  discovery: AuthorizationPreview['discovery'],
  workspaces: RemoteWorkspace[],
) {
  return discovery
    ? !discovery.excludedHarnesses.includes('antigravity')
    : workspaces.some((w) => w.harness === 'antigravity');
}

/** This label reaches terminals. Keep the unique account unambiguous even for legacy profiles. */
function accountLabel(ownerId: string, username: string, displayName: string | null): string {
  const clean = (s: string) => s.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, '').trim();
  const name = clean(displayName ?? '');
  const account = username && clean(username) === username ? '@' + username : ownerId;
  // Web login does not expose username. Put the same owner identifier first on both screens.
  return `#${ownerId.slice(0, 8)} · ` + (name ? `${name} (${account})` : account);
}

@Injectable()
export class RemoteAuthorizationsService {
  constructor(
    private readonly store: RemoteStore,
    private readonly signals: RemoteSignals,
    private readonly audit: AuditService,
  ) {}

  async start(
    { name, workspaces, discovery }: ReturnType<typeof authorizationStartSchema.parse>,
    dshAware = false,
    claudeAware = false,
    identity?: string,
    antigravityAware = false,
  ): Promise<AuthorizationStart> {
    if (workspaces.some((w) => w.harness === 'antigravity' && (!antigravityAware || w.create)))
      throw new BadRequestException('Antigravity requires read-only discovery');
    if (!claudeAware && workspaces.some((w) => w.harness === 'claude-code'))
      throw new BadRequestException('Claude Code not negotiated');
    const deviceCode = randomBytes(32).toString('base64url');
    const linkId = randomUUID();
    return this.store.transaction(async (tx) => {
      // A collision must never replace another request or attach a new device to an existing code.
      for (let attempt = 0; attempt < 5; attempt++) {
        const userCode = Array.from(
          { length: 6 },
          () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)],
        ).join('');
        const [row] = await tx.rows<{ expires: Date }>(
          `INSERT INTO remote_authorizations(link_hash,user_code,device_code_hash,name,workspaces,discovery,identity_key,expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+interval '5 minutes')
           ON CONFLICT (user_code) DO NOTHING RETURNING expires_at AS expires`,
          [
            digest(linkId),
            userCode,
            digest(deviceCode),
            name,
            JSON.stringify(workspaces),
            discovery
              ? {
                  ...discovery,
                  ...(dshAware && { dshAware }),
                  ...(claudeAware && { claudeAware }),
                  ...(antigravityAware && { antigravityAware }),
                }
              : null,
            identity ?? null,
          ],
        );
        if (row)
          return {
            deviceCode,
            linkId,
            userCode,
            expiresAt: row.expires.toISOString(),
            intervalSeconds: 3,
          };
      }
      throw new ServiceUnavailableException('Authorization unavailable');
    });
  }

  /** Preview is read-only. Users can still switch accounts before approving. */
  async preview(
    locator: ReturnType<typeof authorizationPreviewSchema.parse>,
    recoveryOwner?: string,
  ): Promise<AuthorizationPreview> {
    return this.store.transaction(async (tx) => {
      const [row] = await tx.rows<
        Omit<AuthorizationPreview, 'expiresAt'> & { expiresAt: Date; identity: string | null }
      >(
        `SELECT id AS "requestId", user_code AS "userCode", name, workspaces, discovery, identity_key AS identity, expires_at AS "expiresAt"
       FROM remote_authorizations WHERE status='pending' AND expires_at>clock_timestamp()
       AND ${'linkId' in locator ? 'link_hash=$1' : 'user_code=$1'}`,
        ['linkId' in locator ? digest(locator.linkId.toLowerCase()) : locator.userCode],
      );
      if (!row) throw new NotFoundException('Authorization unavailable');
      const { discovery: request, identity, ...preview } = row;
      const discovery = requestedDiscovery(request);
      const recovery =
        identity && recoveryOwner
          ? {
              targets: await recoveryTargets(
                tx,
                recoveryOwner,
                identity,
                includesAntigravity(discovery, preview.workspaces),
              ),
            }
          : undefined;
      return {
        ...preview,
        ...(recovery && { recovery }),
        ...(discovery && { discovery }),
        expiresAt: row.expiresAt.toISOString(),
      };
    });
  }

  /** The first decision binds the current human. A wrong link must not downgrade to manual entry. */
  async decide(
    ownerId: string,
    {
      requestId,
      decision,
      linkId,
      replace,
      createAnother,
      enableCollaboration,
    }: ReturnType<typeof authorizationDecisionSchema.parse>,
    claudeAware = false,
    antigravityAware = false,
  ): Promise<AuthorizationDecision> {
    const status = decision === 'approve' ? decisionStatus.approved : decisionStatus.denied;
    const confirmOnDevice = status === decisionStatus.approved && !linkId;
    await this.store.transaction(async (tx) => {
      await tx.lockOwner(ownerId);
      const [decided] = await tx.rows<{
        name: string;
        workspaces: RemoteWorkspace[];
        discovery: Parameters<typeof requestedDiscovery>[0];
        identity: string | null;
      }>(
        `UPDATE remote_authorizations SET owner_user_id=$1,status=$2,approval_id=$3,confirm_on_device=$4,
          enable_collaboration=$7
         WHERE id=$5 AND status='pending' AND expires_at>clock_timestamp()
         AND ($6::varchar IS NULL OR link_hash=$6) RETURNING name,workspaces,discovery,identity_key AS identity`,
        [
          ownerId,
          status,
          status === decisionStatus.approved ? randomUUID() : null,
          confirmOnDevice,
          requestId,
          linkId ? digest(linkId.toLowerCase()) : null,
          enableCollaboration ?? null,
        ],
      );
      if (!decided) throw new NotFoundException('Authorization unavailable');
      if (decision === 'approve') {
        const target = await validateRecovery(
          tx,
          ownerId,
          decided.identity,
          decided.name,
          !!createAnother,
          replace,
          includesAntigravity(requestedDiscovery(decided.discovery), decided.workspaces),
        );
        if (target && replace) {
          // Persist intent, not a credential. Nothing is revoked until the approved device claims.
          await tx.rows(
            'UPDATE remote_authorizations SET endpoint_id=$2,replacement_revision=$3 WHERE id=$1',
            [requestId, target.id, replace.revision],
          );
        } else if (createAnother) {
          // Bind the explicit choice to this one approval, never to the device or account.
          await tx.rows('UPDATE remote_authorizations SET create_another=true WHERE id=$1', [
            requestId,
          ]);
        }
      }
      if (
        !antigravityAware &&
        decision === 'approve' &&
        includesAntigravity(requestedDiscovery(decided.discovery), decided.workspaces)
      )
        throw new ConflictException('请刷新网页后核对 Antigravity 授权范围。');
      // Older pages cannot display a Claude selection or its one-time user
      // hook setup. Roll back the decision, leaving this request pending.
      if (
        !claudeAware &&
        decision === 'approve' &&
        ((decided.discovery?.claudeAware &&
          !decided.discovery.excludedHarnesses.includes('claude-code')) ||
          decided.workspaces.some((w) => w.harness === 'claude-code'))
      )
        throw new ConflictException('请刷新网页后核对 Claude Code 授权范围。');
    });
    await this.audit.log({
      actorId: ownerId,
      action: AuditAction.UPDATE,
      entityType: 'remote_authorization',
      entityId: requestId,
      newData: {
        status,
        confirmOnDevice,
        ...(enableCollaboration !== undefined && { enableCollaboration }),
        ...(createAnother && { createAnother }),
        ...(replace && {
          replacement: replace.endpointId,
          scopeConfirmed: !!replace.confirmScopeChange,
        }),
      },
    });
    return { status, confirmOnDevice };
  }

  /** A replacement preselects an endpoint at approval. Only a committed claim can identify it. */
  async status(ownerId: string, requestId: string): Promise<AuthorizationStatus> {
    const [row] = await this.store.transaction((tx) =>
      tx.rows<{ status: AuthorizationStatus['status']; endpointId: string | null }>(
        `SELECT r.status, e.id AS "endpointId"
         FROM remote_authorizations r
         LEFT JOIN remote_endpoints e ON r.status='claimed' AND e.id=r.endpoint_id
           AND e.owner_user_id=r.owner_user_id AND e.revoked_at IS NULL
           AND EXISTS (SELECT FROM remote_endpoint_credentials c WHERE c.endpoint_id=e.id
             AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp())
         WHERE r.id=$1 AND r.owner_user_id=$2 AND r.status IN ('approved','claimed')
           AND r.expires_at>clock_timestamp()`,
        [requestId, ownerId],
      ),
    );
    if (row?.status === decisionStatus.approved) return { status: row.status };
    if (!row?.endpointId) throw new NotFoundException('Authorization unavailable');
    return { status: row.status, endpointId: row.endpointId };
  }

  async poll(deviceCode: string): Promise<AuthorizationPoll> {
    const [row] = await this.store.transaction((tx) =>
      tx.rows<{
        status: 'pending' | 'approved' | 'denied';
        approvalId: string | null;
        confirmOnDevice: boolean;
        ownerId: string | null;
        username: string | null;
        displayName: string | null;
      }>(
        `SELECT r.status, r.approval_id AS "approvalId", r.confirm_on_device AS "confirmOnDevice",
              a.id AS "ownerId", u.username, a.display_name AS "displayName"
       FROM remote_authorizations r
       LEFT JOIN actors a ON a.id=r.owner_user_id AND a.type='human' AND a.status='active' AND a.deleted_at IS NULL
       LEFT JOIN users u ON u.id=a.id
       WHERE r.device_code_hash=$1 AND r.status<>'claimed' AND r.expires_at>clock_timestamp()`,
        [digest(deviceCode)],
      ),
    );
    // No account data or indication that an unknown, consumed or expired secret was once valid.
    if (!row) return { status: 'expired' };
    if (row.status !== decisionStatus.approved) return { status: row.status };
    if (!row.approvalId || !row.ownerId || row.username === null) return { status: 'expired' };
    return {
      status: decisionStatus.approved,
      approvalId: row.approvalId,
      confirmOnDevice: row.confirmOnDevice,
      account: accountLabel(row.ownerId, row.username, row.displayName),
    };
  }

  async claim(
    { deviceCode, approvalId, token }: ReturnType<typeof authorizationClaimSchema.parse>,
    proof?: DeviceProof,
  ): Promise<AuthorizationClaim> {
    if (token === 'rh1_' + deviceCode)
      throw new BadRequestException('Independent credential required');
    const deviceHash = digest(deviceCode);
    const unavailable = () => new UnauthorizedException('Authorization unavailable');
    const result = await this.store.transaction(async (tx) => {
      // Discovery only. Recheck under the owner lock shared with revoke-all, then take the request lock.
      const [owner] = await tx.rows(
        `SELECT owner_user_id AS id FROM remote_authorizations
         WHERE device_code_hash=$1 AND approval_id=$2 AND expires_at>clock_timestamp()`,
        [deviceHash, approvalId],
      );
      if (!owner) throw unavailable();
      await tx.lockOwner(owner.id);
      const [row] = await tx.rows<{
        id: string;
        endpointId: string | null;
        identity: string | null;
        revision: string | null;
        createAnother: boolean;
        enableCollaboration: boolean | null;
        status: 'approved' | 'claimed';
        name: string;
        workspaces: RemoteWorkspace[];
        discovery: AuthorizationPreview['discovery'] | null;
      }>(
        `SELECT id, endpoint_id AS "endpointId", name,workspaces,discovery,identity_key AS identity,
          replacement_revision AS revision,create_another AS "createAnother",
          enable_collaboration AS "enableCollaboration",status FROM remote_authorizations
         WHERE device_code_hash=$1 AND approval_id=$2 AND owner_user_id=$3
         AND status IN ('approved','claimed') AND expires_at>clock_timestamp() FOR UPDATE`,
        [deviceHash, approvalId, owner.id],
      );
      if (!row) throw unavailable();
      verifyClaim(proof, row.identity, deviceCode, approvalId, token);
      if (row.status === 'claimed') {
        // A lost claim response is recoverable, but never renew, reissue, or expose the stored secret.
        const [receipt] = await tx.rows(
          `WITH endpoint AS MATERIALIZED (
             SELECT id FROM remote_endpoints WHERE id=$2 AND owner_user_id=$3 AND revoked_at IS NULL FOR UPDATE
           )
           SELECT e.id FROM endpoint e JOIN remote_endpoint_credentials c ON c.endpoint_id=e.id
           JOIN remote_authorizations r ON r.endpoint_id=e.id AND r.id=$1
           WHERE r.expires_at>clock_timestamp() AND c.token_hash=$4
           AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp()`,
          [row.id, row.endpointId, owner.id, digest(token)],
        );
        if (!receipt) throw unavailable();
        return { endpointId: receipt.id, ownerId: owner.id, created: false };
      }
      // The matching scope was explicitly approved at decision time. Recheck
      // the credential generation, visibility and policy after any intervening changes.
      const discovery = requestedDiscovery(row.discovery);
      const target = await validateRecovery(
        tx,
        owner.id,
        row.identity,
        row.name,
        row.createAnother,
        row.revision && row.endpointId
          ? { endpointId: row.endpointId, revision: row.revision, confirmScopeChange: true }
          : undefined,
        includesAntigravity(discovery, row.workspaces),
      );
      // Older approvals omit the choice. Only new devices get the default in that case.
      const enabled = row.enableCollaboration ?? !target;
      const endpointId =
        target && row.identity
          ? await replaceDevice(
              tx,
              target,
              row.id,
              row.identity,
              token,
              row.workspaces,
              discovery,
              enabled,
            )
          : await tx.createEndpoint(owner.id, row.name, token, row.workspaces, discovery, enabled);
      if (!target && row.identity) await pinIdentity(tx, endpointId, row.identity);
      // Check the original deadline again after the inserts, including any unique-index waits.
      const [claimed] = await tx.rows(
        `UPDATE remote_authorizations SET status='claimed', endpoint_id=$2
         WHERE id=$1 AND status='approved' AND expires_at>clock_timestamp() RETURNING id`,
        [row.id, endpointId],
      );
      if (!claimed) throw unavailable();
      return { endpointId, ownerId: owner.id, created: true, target };
    });
    if (result.created) {
      if (result.target)
        this.signals.scopeChanged(result.ownerId, result.endpointId, result.target.lease);
      else this.signals.refresh(result.ownerId, { endpointId: result.endpointId });
      await this.audit.log({
        actorId: result.ownerId,
        action: result.target ? AuditAction.UPDATE : AuditAction.CREATE,
        ...(result.target && { newData: { replaced: true } }),
        entityType: 'remote_endpoint',
        entityId: result.endpointId,
      });
    }
    return { endpointId: result.endpointId };
  }

  /** Expiration is enforced by each operation, even when the background job has not run yet. */
  @Cron('*/5 * * * *', { disabled: process.env.NODE_ENV === 'test' })
  async sweep(): Promise<void> {
    await this.store.transaction((tx) =>
      // Do not contend with a claim or acquire request locks in competition with revoke-all.
      tx.rows(`DELETE FROM remote_authorizations WHERE id IN (
        SELECT id FROM remote_authorizations WHERE expires_at<=statement_timestamp() FOR UPDATE SKIP LOCKED
      )`),
    );
  }
}
