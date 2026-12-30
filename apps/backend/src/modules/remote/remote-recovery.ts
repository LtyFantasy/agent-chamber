/** AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.34、§12.37、§12.42
 * Only the authenticated owner chooses a target. A preview has no side effects.
 * Lock order for a change is human → authorization → endpoint. Never transfer
 * project grants, credential receipts or native command ownership across installs.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import { initialCollaboration, sameDeviceName } from '@agent-chamber/remote-protocol';
import type {
  AuthorizationPreview,
  RemoteWorkspace,
  ReplacementTarget,
} from '@agent-chamber/remote-protocol';
import { initialDiscovery } from './remote-discovery';
import { digest, type RemoteTransaction } from './remote.store';
import { pinIdentity } from './remote-identity';

interface Candidate {
  id: string;
  name: string;
  seen: Date | null;
  lease: string | null;
  credential: string;
  identity: string | null;
  policy: {
    mode: string;
    revision: number;
    excludedProjects: string[];
    excludedHarnesses: string[];
  } | null;
  antigravityAware: boolean;
  collaboration: string;
  online: boolean;
}

const candidates = `SELECT e.id,e.name,e.last_seen_at AS seen,e.lease_id AS lease,
    c.id AS credential,e.identity_key AS identity,e.discovery->'policy' AS policy,
    e.discovery->>'antigravityAware'='true' AS "antigravityAware",
    e.collaboration_version AS collaboration,
    (e.lease_id IS NOT NULL AND e.last_seen_at>clock_timestamp()-interval '60 seconds'
      AND c.expires_at>clock_timestamp()) IS TRUE AS online
  FROM remote_endpoints e JOIN remote_endpoint_credentials c ON c.endpoint_id=e.id
  WHERE e.owner_user_id=$1 AND e.revoked_at IS NULL AND c.revoked_at IS NULL`;

function project(r: Candidate, key: string, includesAntigravity: boolean): ReplacementTarget {
  return {
    endpointId: r.id,
    name: r.name,
    lastSeenAt: r.seen?.toISOString() ?? null,
    online: r.online,
    matched: r.identity === key,
    restricted:
      r.policy?.mode !== 'all' ||
      (includesAntigravity && !r.antigravityAware) ||
      !!r.policy.excludedProjects.length ||
      r.policy.excludedHarnesses.some((h) => h !== 'antigravity' || includesAntigravity),
    // Never send keys or unguessable credential row IDs to the browser.
    revision: digest(
      JSON.stringify([
        r.id,
        r.credential,
        r.identity,
        r.name,
        r.seen,
        r.lease,
        r.policy,
        r.antigravityAware,
        r.collaboration,
      ]),
    ),
  };
}

export async function recoveryTargets(
  tx: RemoteTransaction,
  ownerId: string,
  key: string,
  includesAntigravity: boolean,
) {
  const rows = await tx.rows<Candidate>(
    candidates + ' ORDER BY e.last_seen_at DESC NULLS LAST,e.id',
    [ownerId],
  );
  return rows.map((r) => project(r, key, includesAntigravity));
}

/** Check at both decision and redemption while holding the owner lock. The
 * identity is authoritative even when the user has renamed their device.
 * A matching name only requires a decision, never selects a device. */
export async function validateRecovery(
  tx: RemoteTransaction,
  ownerId: string,
  key: string | null,
  name: string,
  createAnother: boolean,
  target?: { endpointId: string; revision: string; confirmScopeChange?: true },
  includesAntigravity = false,
) {
  if (!key) {
    if (target || createAnother)
      throw new ConflictException('Upgrade Connector to recover a device');
    return;
  }
  // Use the same Unicode comparison as the browser, independent of DB collation.
  const devices = await tx.rows<{ id: string; name: string; matched: boolean | null }>(
    'SELECT id,name,identity_key=$2 AS matched FROM remote_endpoints WHERE owner_user_id=$1 AND revoked_at IS NULL',
    [ownerId, key],
  );
  const match = devices.find((device) => device.matched);
  if (match && match.id !== target?.endpointId)
    throw new ConflictException('Recover the registered device');
  if (!target) {
    if (!createAnother && devices.some((device) => sameDeviceName(device.name, name))) {
      throw new ConflictException('已有同名设备，请刷新后确认要恢复原设备，还是添加另一台设备。');
    }
    return;
  }
  const [row] = await tx.rows<Candidate>(candidates + ' AND e.id=$2 FOR UPDATE OF e', [
    ownerId,
    target.endpointId,
  ]);
  if (!row) throw new NotFoundException('Device unavailable');
  const current = project(row, key, includesAntigravity);
  if (
    current.online ||
    current.revision !== target.revision ||
    (current.restricted && !target.confirmScopeChange)
  )
    throw new ConflictException('Refresh recovery and confirm the device scope');
  return row;
}

/** Old installation IDs must never be advertised on a new generation. Protect
 * even hidden workspaces and installations without any synchronized messages. */
export async function checkInstallations(
  tx: RemoteTransaction,
  id: string,
  workspaces: RemoteWorkspace[],
) {
  if (!workspaces.length) return;
  const rows = await tx.rows(
    `SELECT 1 FROM remote_retired_installations
    WHERE endpoint_id=$1 AND installation_id=ANY($2::text[]) LIMIT 1`,
    [id, Array.from(new Set(workspaces.map((w) => w.installationId)))],
  );
  if (rows.length) throw new ConflictException('Previous installation retired');
}

/** Freeze only the previously visible owner projection. Previously excluded
 * rows stay hidden. Agent readers, topic deliveries and approvals are fenced. */
async function retireSessions(tx: RemoteTransaction, id: string) {
  await tx.rows(
    `INSERT INTO remote_retired_installations(endpoint_id,installation_id)
    SELECT $1,installation FROM (
      SELECT w->>'installationId' AS installation
        FROM remote_endpoints e CROSS JOIN LATERAL jsonb_array_elements(
          e.workspaces || COALESCE(e.discovery->'catalog','[]'::jsonb) || COALESCE(e.discovery->'initial','[]'::jsonb)) w
        WHERE e.id=$1
      UNION SELECT installation_id FROM remote_sessions WHERE endpoint_id=$1 AND NOT retired
    ) previous WHERE installation IS NOT NULL ON CONFLICT DO NOTHING`,
    [id],
  );
  await tx.rows(
    `UPDATE remote_sessions s SET retired=true,scope_blocked=true,
    scope_version=uuid_generate_v4(),scope_since=clock_timestamp(),
    archived_workspace=CASE WHEN s.cleared_at IS NULL THEN
      (SELECT w || '{"create":false}'::jsonb FROM jsonb_array_elements(e.workspaces) w
       WHERE w->>'workspaceId'=s.workspace_id AND w->>'installationId'=s.installation_id LIMIT 1) END
    FROM remote_endpoints e WHERE e.id=$1 AND s.endpoint_id=e.id AND NOT s.retired`,
    [id],
  );
  await tx.rows('DELETE FROM remote_session_bindings WHERE endpoint_id=$1', [id]);
  await tx.rows(
    `UPDATE remote_approvals a SET closed_at=clock_timestamp() FROM remote_sessions s
    WHERE s.endpoint_id=$1 AND a.session_id=s.id AND a.closed_at IS NULL`,
    [id],
  );
  await tx.rows(
    `UPDATE remote_commands SET retired=true,
    state=CASE WHEN state IN ('pending','accepted','queued') THEN 'unknown' ELSE state END
    WHERE endpoint_id=$1 AND NOT retired`,
    [id],
  );
  // This table holds only the bounded ACK replay window, never message content.
  await tx.rows('DELETE FROM remote_session_events WHERE endpoint_id=$1', [id]);
}

/** Claim is the only committing switch. Binding and installation proofs have
 * already passed. A deadline or unique-index failure rolls everything back. */
export async function replaceDevice(
  tx: RemoteTransaction,
  target: Candidate,
  requestId: string,
  key: string,
  token: string,
  workspaces: RemoteWorkspace[],
  automatic: AuthorizationPreview['discovery'],
  enableCollaboration: boolean,
) {
  const id = target.id;
  await retireSessions(tx, id);
  await checkInstallations(tx, id, workspaces);
  await tx.rows(
    "DELETE FROM remote_authorizations WHERE endpoint_id=$1 AND id<>$2 AND status='claimed'",
    [id, requestId],
  );
  await tx.rows(
    `UPDATE remote_endpoint_credentials SET revoked_at=clock_timestamp()
    WHERE endpoint_id=$1 AND revoked_at IS NULL`,
    [id],
  );
  const state = initialDiscovery(workspaces, automatic);
  state.policy.revision = (target.policy?.revision ?? 0) + 1;
  // A replacement starts with the newly approved scope. Never copy project
  // exceptions across installs or treat a legacy recovery as consent to wake.
  await tx.rows(
    `UPDATE remote_endpoints SET lease_id=NULL,last_seen_at=NULL,stream_id=NULL,ack_through=0,
    identity_key=NULL,connector_update=NULL,workspaces=$2,approved_workspaces=$2,discovery=$3,
    collaboration=$4,collaboration_version=uuid_generate_v4() WHERE id=$1`,
    [id, JSON.stringify(workspaces), state, initialCollaboration(enableCollaboration)],
  );
  await pinIdentity(tx, id, key);
  await tx.issueCredential(id, token);
  return id;
}
