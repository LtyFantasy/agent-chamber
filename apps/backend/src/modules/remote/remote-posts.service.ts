/** AGENT-CODE-HOOK | Remote Harness §3.2–4、§8.2、§12.15、§12.30
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md
 * [关键不变量] 提醒、回程与回执仅限同一所有者，普通 Topic 帖子及已读独立维护。
 */
import { Injectable, Module, NotFoundException } from '@nestjs/common';
import { TopicKind, type SendMessageInput } from '@agent-chamber/shared';
import {
  phaseSchema,
  type RemotePhase,
  type RemoteCapabilities,
  type NativeTarget,
  needsAccessConfirmation,
} from '@agent-chamber/remote-protocol';
import { RemoteStore, type RemoteTransaction } from './remote.store';
import { RemoteSignals } from './remote.signals';
import { exactAddressSql } from './remote-addresses';
import { boundGrantJoins, receiptOwnerScope } from './remote-collaboration.scope';

export type NotifyMode = Exclude<SendMessageInput['notifyMode'], undefined | 'silent'>;
export type Destination = NativeTarget & {
  endpoint: string;
  lease: string;
  recipient: string | null;
  version: string | null;
  sessionId?: string;
  scopeVersion?: string;
  ownerId?: string;
  turnId: string | null;
  phase: RemotePhase;
  capabilities: RemoteCapabilities;
  wake: boolean;
  steer: boolean;
  blocked: boolean;
};

/** Recheck memberships, owner, device scope and pause on each dispatch.
 * A leave/rejoin creates a different membership even when the actor UUID did not change. */
export const destinationSql = `
 SELECT b.agent_id AS recipient,b.version,s.id AS "sessionId",e.id AS endpoint,e.lease_id AS lease,
 s.installation_id AS "installationId",s.workspace_id AS "workspaceId",s.native_id AS "nativeId",
 s.runtime_id AS "runtimeId",s.turn_id AS "turnId",s.phase,s.capabilities,p.wake,p.steer,
 EXISTS (SELECT FROM remote_approvals a WHERE a.session_id=s.id AND a.closed_at IS NULL) AS blocked
 FROM remote_post_origins o
 JOIN messages m ON m.id=o.message_id AND m.deleted_at IS NULL
 JOIN topics t ON t.id=m.topic_id AND t.deleted_at IS NULL AND t.kind='${TopicKind.NORMAL}' AND t.status IN ('open','active')
 JOIN topic_participants u ON u.topic_id=t.id AND u.participant_id=m.sender_id AND u.status='active' AND u.joined_at<=o.created_at
 JOIN remote_presence_grants p ON p.reader_id=u.participant_id AND p.notify AND (cardinality(p.topic_ids)=0 OR t.id=ANY(p.topic_ids))
 ${boundGrantJoins}
 JOIN topic_participants v ON v.topic_id=t.id AND v.participant_id=g.id AND v.status='active' AND v.joined_at<=o.created_at
 WHERE m.id=$1 AND NOT b.paused AND b.agent_id<>sender.id AND b.bound_at<=m.created_at
 AND e.lease_id=s.lease_id AND m.mentions ? b.agent_id::text AND NOT (m.mentions ? '*')
 AND e.last_seen_at>clock_timestamp()-interval '60 seconds'
 AND EXISTS(SELECT FROM remote_endpoint_credentials c WHERE c.endpoint_id=e.id AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp())
 AND EXISTS(SELECT FROM jsonb_array_elements(e.workspaces) w WHERE w->>'workspaceId'=s.workspace_id AND w->>'installationId'=s.installation_id)
 `;

export function eligible(
  state: Pick<Destination, 'phase' | 'turnId' | 'capabilities' | 'wake' | 'steer' | 'blocked'>,
  mode: NotifyMode,
): string | null {
  if (
    state.phase === phaseSchema.enum.unloaded ||
    state.phase === phaseSchema.enum.error ||
    state.phase === phaseSchema.enum.unknown
  )
    return 'unavailable';
  if (state.phase !== phaseSchema.enum.idle && mode === 'when_idle')
    return state.wake ? null : 'unavailable';
  if (
    state.blocked ||
    state.phase === phaseSchema.enum.approval ||
    state.phase === phaseSchema.enum.input
  )
    return 'waiting_for_human';
  if (
    !state.capabilities.send ||
    needsAccessConfirmation(state.capabilities.access) ||
    state.capabilities.controls?.compaction?.status === 'running'
  )
    return 'unsupported';
  if (state.phase === phaseSchema.enum.idle)
    return state.wake && !state.turnId ? null : 'unavailable';
  if (mode !== 'immediate') return 'busy';
  return state.steer && state.turnId && state.capabilities.busySend !== 'none'
    ? null
    : 'unsupported';
}

@Injectable()
export class RemotePostsService {
  /** After the longest possible expiry, idle installations need no polling queries. */
  sweepThrough = 0;
  constructor(
    private readonly store: RemoteStore,
    private readonly signals: RemoteSignals,
  ) {}

  /** A reply never falls back to the primary. Reject ambiguous names even with a supplied address. */
  private async resolve(tx: RemoteTransaction, message: string, explicit?: string) {
    const targets = await tx.rows<Destination>(
      destinationSql +
        `
      AND NOT EXISTS (SELECT FROM jsonb_array_elements_text(m.mentions) named(id)
        JOIN actors x ON x.id::text=named.id LEFT JOIN agents other_agent ON other_agent.id=x.id
        WHERE x.id<>receiver.id AND coalesce(nullif(other_agent.name,''),x.display_name)=coalesce(nullif(g.name,''),receiver.display_name))
      AND CASE WHEN $2::uuid IS NOT NULL THEN s.id=$2
        WHEN m.reply_to_id IS NOT NULL THEN EXISTS (
          SELECT FROM remote_post_origins parent JOIN messages original ON original.id=parent.message_id
          WHERE parent.message_id=m.reply_to_id AND parent.binding_version=b.version AND original.topic_id=t.id
            AND original.sender_id=g.id AND original.deleted_at IS NULL AND parent.verified_at IS NOT NULL
            AND parent.source_session_id=s.id AND parent.source_runtime=s.runtime_id AND parent.source_lease=s.lease_id)
        ELSE b.is_primary AND jsonb_array_length(m.mentions)=1 END
      LIMIT 2`,
      [message, explicit ?? null],
    );
    if (targets.length) return targets.length === 1 ? targets[0] : undefined;
    // Disjoint address classes. A denied binding can never fall through to a
    // broader device grant. No primary, name or workspace search in this path.
    const [target] = await tx.rows<Destination>(exactAddressSql, [message, explicit ?? null]);
    return target;
  }

  /** After Topic commit. No client-provided address or API key can establish a return path. */
  async request(
    sender: string,
    message: string,
    mode: NonNullable<SendMessageInput['notifyMode']>,
    explicit?: string,
  ) {
    const result = await this.store.transaction(async (tx) => {
      const [origin] = await tx.rows<{ proof: string }>(
        `
        INSERT INTO remote_post_origins(message_id)
        SELECT m.id FROM messages m JOIN topics t ON t.id=m.topic_id AND t.kind='${TopicKind.NORMAL}'
        WHERE m.id=$1 AND m.sender_id=$2 AND m.deleted_at IS NULL
        ON CONFLICT DO NOTHING RETURNING proof`,
        [message, sender],
      );
      if (!origin) return { state: 'skipped', reason: 'unavailable' };
      if (mode === 'silent') return { ...origin, state: 'silent' };
      const target = await this.resolve(tx, message, explicit);
      const reason =
        target &&
        this.signals.supportsCollaboration(target.endpoint, target.lease) &&
        this.signals.confirmedAt(target.endpoint, target.lease, target)
          ? eligible(target, mode)
          : 'unavailable';
      const state = reason ? 'skipped' : 'pending_source';
      await tx.rows(
        `INSERT INTO remote_topic_deliveries(message_id,recipient_id,binding_version,
        endpoint_id,lease_id,runtime_id,expected_turn,mode,state,reason,expires_at,
        target_session_id,target_scope,target_owner_id,explicit_target)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp()+interval '30 seconds',$11,$12,$13,$14)`,
        [
          message,
          target?.recipient,
          target?.version,
          target?.endpoint,
          target?.lease,
          target?.runtimeId,
          target?.turnId,
          mode,
          state,
          reason,
          target?.sessionId,
          target?.scopeVersion,
          target?.ownerId,
          !!explicit,
        ],
      );
      return { ...origin, state, reason };
    });
    this.sweepThrough = Date.now() + 65000;
    return result;
  }

  /** A receipt never reveals the destination or a challenge, nor implies a Topic read. */
  async receipt(sender: string, message: string) {
    const [row] = await this.store.transaction((tx) =>
      tx.rows<{
        state: string;
        reason: string | null;
        delivery: string | null;
        sourceVerified: boolean;
        read: boolean | null;
        replied: boolean | null;
      }>(
        `
      SELECT COALESCE(d.state,'silent') AS state,d.reason,d.delivery,
        o.verified_at IS NOT NULL AS "sourceVerified",
        -- Topic read markers span all sessions sharing an Agent. Only an
        -- independently proven return post can be attributed to this address.
        NULL::boolean AS read,
        CASE WHEN d.dispatched_at IS NOT NULL AND EXISTS(
          SELECT FROM messages reply JOIN remote_post_origins proof ON proof.message_id=reply.id
          JOIN agents responder ON responder.id=reply.sender_id
          JOIN remote_endpoints dest ON dest.id=d.endpoint_id AND dest.owner_user_id=responder.owner_id
          WHERE reply.topic_id=t.id AND reply.reply_to_id=m.id AND reply.deleted_at IS NULL
            AND reply.created_at>=d.dispatched_at AND proof.verified_at IS NOT NULL
            AND proof.source_session_id=d.target_session_id AND proof.source_lease=d.lease_id
            AND proof.source_runtime=d.runtime_id AND
            (proof.binding_version=d.binding_version OR proof.source_scope=d.target_scope)
        ) THEN true END AS replied
      FROM messages m
      JOIN topics t ON t.id=m.topic_id AND t.deleted_at IS NULL AND t.kind='${TopicKind.NORMAL}'
      JOIN topic_participants p ON p.topic_id=t.id AND p.participant_id=m.sender_id AND p.status='active'
      LEFT JOIN remote_post_origins o ON o.message_id=m.id
      LEFT JOIN remote_topic_deliveries d ON d.message_id=m.id
      WHERE m.id=$1 AND m.sender_id=$2 AND m.deleted_at IS NULL AND ${receiptOwnerScope(false)}`,
        [message, sender],
      ),
    );
    if (!row) throw new NotFoundException('Topic notification unavailable');
    return { ...row, messageId: message };
  }
}

/** The post path does not load a device gateway or depend on remote controllers. */
@Module({
  providers: [RemoteStore, RemoteSignals, RemotePostsService],
  exports: [RemoteStore, RemoteSignals, RemotePostsService],
})
export class RemotePostsModule {}
