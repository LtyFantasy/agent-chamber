/** AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §3.3–4、§12.30、§12.41
 * A verified origin is evidence for one post. It does not bind an Agent, and a
 * direct session address never grants rights to a private Topic or its body.
 */
import { TopicKind } from '@agent-chamber/shared';
import { ownerScopeJoins, ownerScopeVisible } from './remote-collaboration.scope';
import type { DeviceFrame } from '@agent-chamber/remote-protocol';
import type { Lease, RemoteTransaction } from './remote.store';

/** An implicit return address always comes from the original authorized session.
 * Without a proven recipient only the fixed pointer to an open Topic is safe.
 * A private return also requires the original participant and current instance. */
export const exactAddressSql = `
 SELECT s.id AS "sessionId", s.scope_version AS "scopeVersion", e.owner_user_id AS "ownerId",
    NULL::uuid AS recipient, NULL::uuid AS version,e.id AS endpoint,e.lease_id AS lease,
    s.installation_id AS "installationId",s.workspace_id AS "workspaceId",s.native_id AS "nativeId",
    s.runtime_id AS "runtimeId",s.turn_id AS "turnId",s.phase,s.capabilities,w.row->>'harness' AS harness,
    (scope.access->>'wake')::boolean AS wake,(scope.access->>'steer')::boolean AS steer,
    EXISTS (SELECT FROM remote_approvals a WHERE a.session_id=s.id AND a.closed_at IS NULL) AS blocked
 FROM remote_post_origins o JOIN messages m ON m.id=o.message_id AND m.deleted_at IS NULL
 JOIN topics t ON t.id=m.topic_id AND t.deleted_at IS NULL AND t.kind='${TopicKind.NORMAL}' AND t.status IN ('open','active')
 JOIN topic_participants u ON u.topic_id=t.id AND u.participant_id=m.sender_id
    AND u.status='active' AND u.joined_at<=o.created_at
 JOIN remote_sessions s ON s.id=COALESCE($2::uuid,(SELECT source_session_id FROM remote_post_origins WHERE message_id=m.reply_to_id))
 JOIN remote_endpoints e ON e.id=s.endpoint_id AND e.lease_id=s.lease_id
 ${ownerScopeJoins}
 WHERE m.id=$1 AND reader.id=m.sender_id AND ${ownerScopeVisible}
   AND NOT EXISTS (SELECT FROM remote_session_bindings WHERE session_id=s.id)
   AND s.scope_since<=m.created_at AND e.last_seen_at>clock_timestamp()-interval '60 seconds'
   AND NOT (m.mentions ? '*') AND jsonb_array_length(m.mentions)<=1
   AND (( $2::uuid IS NOT NULL AND COALESCE(t.settings->>'visibility','open')='open') OR EXISTS (
     SELECT FROM remote_post_origins parent JOIN messages original ON original.id=parent.message_id
       JOIN topic_participants peer ON peer.participant_id=original.sender_id AND peer.topic_id=original.topic_id
       JOIN agents pg ON pg.id=original.sender_id AND pg.owner_id=e.owner_user_id
       JOIN actors pa ON pa.id=pg.id AND pa.status='active' AND pa.deleted_at IS NULL
       WHERE original.id=m.reply_to_id AND original.topic_id=t.id AND original.deleted_at IS NULL
         AND original.sender_id<>m.sender_id AND peer.status='active' AND peer.joined_at<=parent.created_at
         AND parent.source_session_id=s.id AND parent.source_scope=s.scope_version
         AND parent.source_lease=s.lease_id AND parent.source_runtime=s.runtime_id
         AND (jsonb_array_length(m.mentions)=0 OR m.mentions ? original.sender_id::text)
         FOR SHARE OF parent,original,peer,pg,pa
   ))`;

/** Called under the authenticated source endpoint lock. Replays cannot claim
 * the receipt. An unbound source must have negotiated positive native evidence. */
export async function verifyOrigin(
  tx: RemoteTransaction,
  lease: Lease,
  frame: Extract<DeviceFrame, { type: 'origin' }>,
) {
  const { installationId, workspaceId, nativeId, runtimeId } = frame.target;
  const [match] = await tx.rows(
    `
    UPDATE remote_post_origins o SET proof=NULL,binding_version=b.version,verified_at=clock_timestamp(),
      source_session_id=s.id,source_scope=CASE WHEN b.version IS NULL THEN s.scope_version END,
      source_lease=s.lease_id,source_runtime=s.runtime_id
    FROM messages m
      JOIN topics t ON t.id=m.topic_id AND t.kind='${TopicKind.NORMAL}'
      JOIN remote_endpoints e ON e.id=$3 AND e.lease_id=$4
      JOIN remote_sessions s ON s.endpoint_id=e.id AND s.lease_id=e.lease_id
      ${ownerScopeJoins}
      LEFT JOIN remote_session_bindings b ON b.session_id=s.id
    WHERE o.message_id=$1 AND o.proof=$2 AND m.id=o.message_id AND m.deleted_at IS NULL
      AND reader.id=m.sender_id AND o.created_at>clock_timestamp()-interval '30 seconds'
      AND s.installation_id=$5 AND s.workspace_id=$6 AND s.native_id=$7 AND s.runtime_id=$8
      AND s.turn_id=$9 AND s.phase='active' AND s.cleared_at IS NULL AND NOT s.scope_blocked
      AND ((b.agent_id=m.sender_id AND b.bound_at<=m.created_at) OR
           (b.version IS NULL AND ${ownerScopeVisible} AND s.scope_since<=m.created_at
             AND (s.directory->>'origin')::boolean IS TRUE))
    RETURNING o.message_id AS id`,
    [
      frame.messageId,
      frame.proof,
      lease.endpointId,
      lease.leaseId,
      installationId,
      workspaceId,
      nativeId,
      runtimeId,
      frame.turnId,
    ],
  );
  return match;
}

/** The original turn can end normally while waiting. A new
 * runtime, lease, reader owner, binding, or policy cannot take over its address. */
export async function liveOrigin(tx: RemoteTransaction, message: string) {
  const [row] = await tx.rows<{ sessionId: string; endpoint: string; lease: string }>(
    `
    SELECT s.id AS "sessionId",e.id AS endpoint,e.lease_id AS lease FROM remote_post_origins o JOIN messages m ON m.id=o.message_id
    JOIN topics t ON t.id=m.topic_id AND t.kind='${TopicKind.NORMAL}'
    JOIN remote_sessions s ON s.id=o.source_session_id AND s.runtime_id=o.source_runtime AND s.lease_id=o.source_lease
    JOIN remote_endpoints e ON e.id=s.endpoint_id AND e.lease_id=s.lease_id
    ${ownerScopeJoins}
    WHERE o.message_id=$1 AND reader.id=m.sender_id AND o.source_session_id IS NOT NULL
      AND e.last_seen_at>clock_timestamp()-interval '60 seconds' AND s.cleared_at IS NULL AND e.revoked_at IS NULL
      AND NOT s.scope_blocked AND EXISTS(SELECT FROM remote_endpoint_credentials c WHERE c.endpoint_id=e.id
        AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp())
      AND (EXISTS(SELECT FROM remote_session_bindings sb WHERE sb.version=o.binding_version
        AND sb.session_id=s.id AND sb.agent_id=m.sender_id AND NOT sb.paused FOR SHARE OF sb)
        OR (o.source_scope=s.scope_version AND ${ownerScopeVisible}
          AND NOT EXISTS (SELECT FROM remote_session_bindings WHERE session_id=s.id)))
    FOR SHARE OF e,s,reader,h,ra,o`,
    [message],
  );
  return row;
}
