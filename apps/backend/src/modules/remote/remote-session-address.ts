/**
 * AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.39、§12.41
 * 声明的原生 ID 只定位本人地址，不颁发授权。保持目录、绑定和租约边界。
 */
import { ConflictException } from '@nestjs/common';
import type { RemoteSource } from './session-message.dto';
import type { Destination } from './remote-posts.service';
import type { RemoteTransaction } from './remote.store';
import {
  directAddressAllowed,
  ownerScopeJoins,
  ownerScopeVisible,
} from './remote-collaboration.scope';

/** A binding supersedes the default project policy, including explicit pauses and empty grants. */
const addressSql = `
  SELECT s.id AS "sessionId",s.endpoint_id AS endpoint,s.lease_id AS lease,
    s.installation_id AS "installationId",s.workspace_id AS "workspaceId",s.native_id AS "nativeId",
    s.scope_version AS "scopeVersion",s.runtime_id AS "runtimeId",s.turn_id AS "turnId",
    w.row->>'harness' AS harness,reader.name AS "senderName",b.version,b.agent_id AS recipient,
    e.owner_user_id AS "ownerId",s.phase,s.capabilities,
    CASE WHEN b.version IS NULL THEN (scope.access->>'wake')::boolean ELSE p.wake END AS wake,
    CASE WHEN b.version IS NULL THEN (scope.access->>'steer')::boolean ELSE p.steer END AS steer,
    EXISTS(SELECT FROM remote_approvals a WHERE a.session_id=s.id AND a.closed_at IS NULL) AS blocked
  FROM remote_sessions s JOIN remote_endpoints e ON e.id=s.endpoint_id AND e.lease_id=s.lease_id
  ${ownerScopeJoins}
  LEFT JOIN remote_session_bindings b ON b.session_id=s.id
  LEFT JOIN remote_presence_grants p ON p.binding_version=b.version AND p.reader_id=reader.id
  WHERE reader.id=$1 AND s.cleared_at IS NULL AND NOT s.scope_blocked AND e.revoked_at IS NULL
    AND e.last_seen_at>clock_timestamp()-interval '60 seconds'
    AND EXISTS(SELECT FROM remote_endpoint_credentials c WHERE c.endpoint_id=e.id
      AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp())
    AND ((b.version IS NULL AND ${ownerScopeVisible}) OR
         (b.owner_user_id=e.owner_user_id AND b.endpoint_id=s.endpoint_id AND NOT b.paused
          AND EXISTS(SELECT FROM agents g JOIN actors a ON a.id=g.id AND a.status='active' AND a.deleted_at IS NULL
            WHERE g.id=b.agent_id AND g.owner_id=e.owner_user_id FOR SHARE OF g,a)))`;

export type SessionAddress = Destination & {
  sessionId: string;
  scopeVersion: string;
  ownerId: string;
  senderName: string;
};

const ownSession = ' AND (b.version IS NULL OR b.agent_id=reader.id)';
const lock = ' FOR SHARE OF reader,ra,h,e,s';

/** No lookup by title, current project, primary address or most recent timestamp. */
export async function resolveSource(tx: RemoteTransaction, actor: string, hint: RemoteSource) {
  const matches = await tx.rows<SessionAddress>(
    addressSql +
      ownSession +
      `
      AND w.row->>'harness'=$2 AND s.native_id=$3 AND ($4::uuid IS NULL OR e.id=$4)
      LIMIT 2` +
      lock,
    [actor, hint.fromHarness, hint.fromNativeSessionId, hint.fromEndpointId ?? null],
  );
  if (matches.length > 1)
    throw new ConflictException('Multiple source sessions. Specify fromEndpointId.');
  return matches[0];
}

/** Recheck the original session IDs at dispatch. Scope rotates on binding and policy changes.
 * A grant limited to named Topics never authorizes a direct message. */
export async function sessionAddress(
  tx: RemoteTransaction,
  actor: string,
  id: string,
  side: 'source' | 'target',
) {
  const permit = side === 'source' ? ownSession : ` AND ${directAddressAllowed}`;
  const [address] = await tx.rows<SessionAddress>(addressSql + ' AND s.id=$2' + permit + lock, [
    actor,
    id,
  ]);
  return address;
}
