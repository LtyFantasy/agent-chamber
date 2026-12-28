/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 协作提醒
 * [代码职责] 核验原生发帖来源、单次派发和设备回执。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §3.2–4、§8.2、§12.15、§12.18、§12.30、§12.39、§12.41
 * [关键不变量] 按同一用户可用的原生地址或实时核验证据向锁定的会话投递一次。帖子与回执、已读分别维护。
 *   认领、下发及回执重验同一所有者。仅原设备当前租约可以补交回执，任一绑定失效后不得再更新。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import {
  phaseSchema,
  receiptSchema,
  topicReminder,
  type DeviceFrame,
  type DeviceReceipt,
  type DeviceCommand,
} from '@agent-chamber/remote-protocol';
import { RemoteStore, type RemoteTransaction, type Lease } from './remote.store';
import { RemoteSignals } from './remote.signals';
import {
  destinationSql,
  eligible,
  RemotePostsService,
  type Destination,
  type NotifyMode,
} from './remote-posts.service';

import { exactAddressSql, liveOrigin, verifyOrigin } from './remote-addresses';
import { pendingDirect } from './remote-direct';
import { receiptOwnerScope } from './remote-collaboration.scope';

type Pending = {
  direct: boolean;
  explicit: boolean;
  target: string | null;
  scope: string | null;
  id: string;
  message: string;
  topic: string;
  mode: NotifyMode;
  version: string | null;
  lease: string;
  runtime: string;
  turn: string | null;
  expired: boolean;
  stale: boolean;
};
type Evidence = Extract<DeviceFrame, { type: 'origin' }>;
const ACTIVE = phaseSchema.enum.active;
const IDLE = phaseSchema.enum.idle;
const nativeState = receiptSchema.shape.state.enum;
const deliveryKind = receiptSchema.shape.delivery.unwrap().enum;
const FAILED = 'failed';

/** Only a matching native turn is positive evidence. Accepted and enqueued are not applied. */
export function deliveryOutcome(r: DeviceReceipt, turn: string | null, previous: string) {
  if (r.state === nativeState.rejected) return FAILED;
  if (r.state === nativeState.unknown) return 'unknown';
  if (r.state === nativeState.queued || r.delivery === deliveryKind.queue) return 'queued';
  if (r.state === nativeState.accepted || r.delivery === deliveryKind.native) return 'accepted';
  if (!turn && r.delivery === deliveryKind.newTurn && r.turnId) return 'applied';
  if (turn && r.delivery === deliveryKind.steer && r.turnId === turn && previous !== 'queued')
    return 'applied';
  return 'unknown';
}

/** Single process, durable one-shot subscriptions. No queued jobs may outlive their lease. */
@Injectable()
export class RemoteDeliveryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RemoteDeliveryService.name);
  private timer?: NodeJS.Timeout;
  private sweeping = false;
  private subscribed = true;
  private nextWake = 0;
  constructor(
    private readonly store: RemoteStore,
    private readonly signals: RemoteSignals,
    private readonly posts: RemotePostsService,
  ) {}

  onModuleInit() {
    // Stale leases cannot survive a process restart. A claimed command is never reissued.
    this.posts.sweepThrough = Date.now() + 65000;
    this.timer = setInterval(() => {
      if (this.subscribed || this.posts.sweepThrough >= Date.now()) this.wake(true);
    }, 3000);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** The key holder can read the challenge but cannot speak on this channel. Atomically bind
   * only a fresh native MCP result in the sender's original, already authorized active turn. */
  async origin(lease: Lease, frame: Evidence) {
    const intent = await this.store.transaction(async (tx) => {
      await tx.renew(lease);
      const matched = await verifyOrigin(tx, lease, frame);
      if (!matched) return;
      const [pending] = await tx.rows(
        `UPDATE remote_topic_deliveries SET state='waiting',
        expires_at=CASE WHEN mode='when_idle' THEN created_at+interval '15 minutes' ELSE expires_at END
        WHERE message_id=$1 AND state='pending_source' AND expires_at>clock_timestamp() RETURNING id`,
        [matched.id],
      );
      return pending;
    });
    if (intent) {
      this.subscribed = true;
      // Commit registration before rereading, so an idle heartbeat cannot slip through the gap.
      await this.attempt(intent.id);
    }
  }

  wake(periodic = false) {
    if (this.sweeping || (!periodic && (!this.subscribed || Date.now() < this.nextWake))) return;
    this.nextWake = Date.now() + 500;
    this.sweeping = true;
    void this.sweep()
      .catch(() => this.logger.warn('Remote notification recheck failed'))
      .finally(() => {
        this.sweeping = false;
      });
  }
  private async sweep() {
    const pending = await this.store.transaction(async (tx) => {
      await tx.rows(`UPDATE remote_topic_deliveries SET
        direct_payload=NULL,reason=CASE state WHEN 'pending_source' THEN 'unverified_source' WHEN 'claimed' THEN 'no_receipt' ELSE 'timeout' END,
        state=CASE state WHEN 'pending_source' THEN 'skipped' WHEN 'claimed' THEN 'unknown' ELSE 'expired' END
        WHERE state IN ('pending_source','waiting','claimed') AND expires_at<=clock_timestamp()`);
      return tx.rows(
        `SELECT id FROM remote_topic_deliveries WHERE state='waiting' ORDER BY expires_at`,
      );
    });
    this.subscribed = !!pending.length;
    for (const row of pending) await this.attempt(row.id);
  }

  private async topicTarget(tx: RemoteTransaction, intent: Pending) {
    const [target] = intent.scope
      ? await tx.rows<Destination>(
          exactAddressSql +
            `
        AND s.id=$6 AND s.scope_version=$3 AND e.lease_id=$4 AND s.runtime_id=$5
        AND (m.reply_to_id IS NULL OR EXISTS(SELECT FROM messages parent
          WHERE parent.id=m.reply_to_id AND parent.topic_id=t.id AND parent.deleted_at IS NULL FOR SHARE OF parent))
        FOR SHARE OF e,s,reader,ra,u,h,t,m`,
          [
            intent.message,
            intent.explicit ? intent.target : null,
            intent.scope,
            intent.lease,
            intent.runtime,
            intent.target,
          ],
        )
      : await tx.rows<Destination>(
          destinationSql +
            `
        AND b.version=$2 AND e.lease_id=$3 AND s.runtime_id=$4 AND s.id=$5
        AND (m.reply_to_id IS NULL OR EXISTS(
          SELECT FROM messages original LEFT JOIN remote_post_origins parent ON parent.message_id=original.id
          WHERE original.id=m.reply_to_id AND original.topic_id=t.id AND original.deleted_at IS NULL AND
            ($6 OR (parent.binding_version=b.version AND parent.source_session_id IS NOT NULL AND original.sender_id=g.id
              AND parent.source_session_id=s.id AND parent.source_runtime=s.runtime_id AND parent.source_lease=s.lease_id))
          FOR SHARE OF original))
        FOR SHARE OF e,s,b,p,g,reader,v,u,receiver,sender,h,t,m`,
          [
            intent.message,
            intent.version,
            intent.lease,
            intent.runtime,
            intent.target,
            intent.explicit,
          ],
        );
    return target;
  }

  /** Lock the exact policy and current membership through the WS write. No address lookup here. */
  private async check(tx: RemoteTransaction, id: string, claimed: boolean) {
    // Match owner/device update order before locking the delivery. Deleting a
    // binding can update this row through an FK and retire the scope by trigger.
    const devices = await tx.rows<{ id: string; owner: string }>(
      `SELECT e.id,e.owner_user_id AS owner FROM remote_topic_deliveries d
       LEFT JOIN remote_post_origins o ON o.message_id=d.message_id
       LEFT JOIN remote_direct_messages pm ON pm.id=d.direct_message_id
       LEFT JOIN remote_sessions src ON src.id=COALESCE(o.source_session_id,pm.source_session_id)
       JOIN remote_endpoints e ON e.id IN (src.endpoint_id,d.endpoint_id)
       WHERE d.id=$1 AND d.state=$2`,
      [id, claimed ? 'claimed' : 'waiting'],
    );
    if (devices.length) {
      await tx.rows('SELECT id FROM actors WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE', [
        devices.map((d) => d.owner),
      ]);
      await tx.rows(
        'SELECT id FROM remote_endpoints WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',
        [devices.map((d) => d.id)],
      );
    }
    const [intent] = await tx.rows<Pending>(
      `
      SELECT d.id,d.explicit_target AS explicit,d.direct_message_id IS NOT NULL AS direct,
        COALESCE(d.message_id,d.direct_message_id) AS message,m.topic_id AS topic,d.mode,d.binding_version AS version,
        d.lease_id AS lease,d.runtime_id AS runtime,d.expected_turn AS turn,d.target_session_id AS target,d.target_scope AS scope,
        d.expires_at<=clock_timestamp() AS expired,
        d.unconfirmed_since<clock_timestamp()-interval '30 seconds' AS stale
      FROM remote_topic_deliveries d LEFT JOIN messages m ON m.id=d.message_id
      WHERE d.id=$1 AND d.state=$2 FOR UPDATE OF d SKIP LOCKED`,
      [id, claimed ? 'claimed' : 'waiting'],
    );
    if (!intent) return;
    const skip = async (reason: string) => {
      await tx.rows(
        `UPDATE remote_topic_deliveries SET state='skipped',direct_payload=NULL,reason=$2 WHERE id=$1`,
        [id, reason],
      );
      return undefined;
    };
    if (intent.expired || intent.stale || !intent.target || (!intent.version && !intent.scope))
      return skip('expired_or_revoked');
    const direct = intent.direct ? await pendingDirect(tx, intent.message) : undefined;
    const source = intent.direct ? direct?.source : await liveOrigin(tx, intent.message);
    if (
      !source ||
      source.sessionId === intent.target ||
      !this.signals.online(source.endpoint, source.lease)
    )
      return skip('expired_or_revoked');
    // Both phases recheck the original class of address. An FK nulled by
    // revocation must never become an implicit grant for this same UUID.
    const target = intent.direct ? direct?.target : await this.topicTarget(tx, intent);
    if (!target || !this.signals.supportsCollaboration(target.endpoint, intent.lease))
      return skip('unavailable');
    // An attached receiver always uses the original command. Recompute on
    // both transactions so a stale capability never survives a lease change.
    const idleWake =
      !target.capabilities.send && this.signals.supportsIdleWake(target.endpoint, intent.lease);
    const reason = eligible(target, intent.mode, idleWake);
    if (reason) return skip(reason);
    // A when_idle wait can cross the end of this turn, not an unrelated subsequent turn.
    if (
      target.turnId !== intent.turn &&
      !(intent.mode === 'when_idle' && !claimed && target.phase === IDLE)
    )
      return skip('changed_turn');
    const confirmed = this.signals.confirmedAt(target.endpoint, target.lease, target);
    if (!claimed && intent.mode === 'when_idle' && (target.phase !== IDLE || !confirmed)) {
      await tx.rows(
        `UPDATE remote_topic_deliveries SET unconfirmed_since=
        CASE WHEN $2 THEN NULL ELSE COALESCE(unconfirmed_since,clock_timestamp()) END WHERE id=$1`,
        [id, !!confirmed],
      );
      return;
    }
    if (!confirmed || (intent.mode === 'when_idle' && target.phase !== IDLE))
      return skip('unconfirmed');
    if (!claimed) {
      // A single target cannot be awakened twice on one idle sample. Also cap repeated contact
      // across sessions of the recipient. Serialize by recipient before computing the budget.
      const budget = target.ownerId ?? target.recipient;
      if (!budget) return skip('unavailable');
      await tx.rows('SELECT pg_advisory_xact_lock(hashtextextended($1, 17))', [budget]);
      const [limited] = await tx.rows(
        `SELECT 1 FROM remote_topic_deliveries
        WHERE ${intent.scope ? 'target_owner_id' : 'recipient_id'}=$1 AND dispatched_at>clock_timestamp()-interval '1 minute'
        HAVING count(*)>=6 OR bool_or(target_session_id=$2 AND dispatched_at>clock_timestamp()-interval '5 seconds')`,
        [budget, intent.target],
      );
      if (limited) return skip('rate_limited');
      await tx.rows(
        `UPDATE remote_topic_deliveries SET state='claimed',expected_turn=$2,dispatched_at=clock_timestamp(),
        expires_at=clock_timestamp()+interval '30 seconds' WHERE id=$1`,
        [id, target.turnId],
      );
      return true;
    }
    const { installationId, workspaceId, nativeId, runtimeId } = target;
    // Legacy Connector clients check the fixed Topic payload byte-for-byte.
    const notification = { topicId: intent.topic, messageId: intent.message };
    const command: DeviceCommand = {
      commandId: id,
      ...(direct ? {} : { notification }),
      ...(idleWake && { idleWake: true as const }),
      target: { installationId, workspaceId, nativeId, runtimeId },
      action: {
        kind: 'send',
        mode:
          target.phase === ACTIVE && target.capabilities.busySend === 'steer' ? 'steer' : 'auto',
        expectedTurnId: target.turnId,
        text: direct ? direct.text : topicReminder(notification),
      },
      expiresAt: new Date(Date.now() + 10000).toISOString(),
    };
    if (!this.signals.dispatch(target.endpoint, intent.lease, command)) return skip('disconnected');
    return true;
  }
  private async attempt(id: string) {
    this.posts.sweepThrough = Date.now() + 65000;
    // Two transactions deliberately fence the irreversible write. A crash in between means
    // unknown, never a second dispatch. Connector also checks the live native phase.
    if (await this.store.transaction((tx) => this.check(tx, id, false)))
      await this.store.transaction((tx) => this.check(tx, id, true));
  }

  /** The ordinary receipt transaction already renewed the lease. Lock and recheck it
   * here too, since a scope change or reconnect can win between those transactions. */
  async receipt(lease: Lease, r: DeviceReceipt) {
    if (r.created) return;
    await this.store.transaction(async (tx) => {
      const endpoint = await tx.lockEndpoint(lease.ownerId, lease.endpointId);
      if (!endpoint.live || endpoint.leaseId !== lease.leaseId) return;
      // Both version FKs use ON DELETE SET NULL. Lock both references through the write.
      // The same device can reconcile after reconnect, even though its lease ID changed.
      const [row] = await tx.rows<{ turn: string | null; state: string }>(
        `
        WITH topic_receipt AS (
        SELECT d.expected_turn AS turn,d.state FROM remote_topic_deliveries d
        JOIN remote_post_origins o ON o.message_id=d.message_id
        JOIN messages m ON m.id=o.message_id
        WHERE d.id=$1 AND d.endpoint_id=$2 AND d.state IN ('claimed','accepted','queued','unknown')
          AND ${receiptOwnerScope(true)}
          AND (d.binding_version IS NOT NULL OR EXISTS(
            SELECT FROM remote_sessions target WHERE target.id=d.target_session_id
              AND target.endpoint_id=d.endpoint_id AND target.scope_version=d.target_scope
              AND target.cleared_at IS NULL AND NOT target.scope_blocked FOR SHARE OF target))
          AND (o.binding_version IS NOT NULL OR EXISTS(
            SELECT FROM remote_sessions src JOIN remote_endpoints e ON e.id=src.endpoint_id
              JOIN messages m ON m.id=o.message_id JOIN agents a ON a.id=m.sender_id AND a.owner_id=e.owner_user_id
            WHERE src.id=o.source_session_id AND src.scope_version=o.source_scope AND src.cleared_at IS NULL
              AND NOT src.scope_blocked AND e.revoked_at IS NULL FOR SHARE OF src,a))
        FOR SHARE OF o FOR UPDATE OF d
        ), direct_receipt AS (
        SELECT d.expected_turn AS turn,d.state FROM remote_topic_deliveries d
        JOIN remote_direct_messages pm ON pm.id=d.direct_message_id
        JOIN agents a ON a.id=pm.sender_id AND a.owner_id=$3
        JOIN remote_sessions src ON src.id=pm.source_session_id AND src.scope_version=pm.source_scope
        JOIN remote_endpoints e ON e.id=src.endpoint_id AND e.owner_user_id=a.owner_id AND e.revoked_at IS NULL
        JOIN remote_sessions dest ON dest.id=d.target_session_id AND dest.endpoint_id=d.endpoint_id
        WHERE d.id=$1 AND d.endpoint_id=$2 AND d.target_owner_id=$3 AND dest.scope_version=d.target_scope
          AND d.state IN ('claimed','accepted','queued','unknown')
          AND src.cleared_at IS NULL AND dest.cleared_at IS NULL AND NOT src.scope_blocked AND NOT dest.scope_blocked
        FOR SHARE OF pm,a,src,e,dest FOR UPDATE OF d
        )
        SELECT * FROM topic_receipt UNION ALL SELECT * FROM direct_receipt`,
        [r.commandId, lease.endpointId, lease.ownerId],
      );
      if (!row) return;
      const state = deliveryOutcome(r, row.turn, row.state);
      if (row.state === 'queued' && state !== FAILED) return;
      if (row.state === 'accepted' && state === 'unknown') return;
      await tx.rows(
        `UPDATE remote_topic_deliveries SET state=$2,delivery=$3,reason=NULL,direct_payload=NULL WHERE id=$1`,
        [r.commandId, state, state === 'unknown' ? null : (r.delivery ?? null)],
      );
    });
  }
}
