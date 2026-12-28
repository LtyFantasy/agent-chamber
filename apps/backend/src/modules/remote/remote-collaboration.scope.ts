/** AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §3.2–4、§12.30、§12.41
 * The directory, snapshot grants and unbound Topic addresses use the same
 * effective workspace. No joining by path, agent display name or device label.
 */
import {
  collaborationProjectKey,
  type CollaborationAccess,
  type CollaborationPolicy,
  type RemoteWorkspace,
} from '@agent-chamber/remote-protocol';
import type { RemoteTransaction } from './remote.store';

/** RH-17/21: a grant narrows ownership, never widens it. Rejoin current owners
 * on every read and at both dispatch fences, including pre-isolation grants.
 * The caller supplies remote_presence_grants p. Keep the bound path independent
 * of device defaults: an empty binding must not fall back to unbound access. */
export const boundGrantJoins = `
 JOIN remote_session_bindings b ON b.version=p.binding_version
 JOIN agents reader ON reader.id=p.reader_id AND reader.owner_id=b.owner_user_id
 JOIN actors sender ON sender.id=reader.id AND sender.type='agent' AND sender.status='active' AND sender.deleted_at IS NULL
 JOIN agents g ON g.id=b.agent_id AND g.owner_id=b.owner_user_id
 JOIN actors receiver ON receiver.id=g.id AND receiver.type='agent' AND receiver.status='active' AND receiver.deleted_at IS NULL
 JOIN actors h ON h.id=b.owner_user_id AND h.type='human' AND h.status='active' AND h.deleted_at IS NULL
 JOIN remote_sessions s ON s.id=b.session_id AND s.cleared_at IS NULL AND NOT s.scope_blocked
 JOIN remote_endpoints e ON e.id=b.endpoint_id AND e.owner_user_id=b.owner_user_id AND e.revoked_at IS NULL`;

/** Read and reconcile receipts against the actual devices, even for old bound
 * deliveries without target_owner_id. A missing destination on a skipped post
 * is legitimate. Do not require the old connection to still be live. */
export function receiptOwnerScope(writing: boolean) {
  // Reconciliation has a second statement. Hold the relevant owners stable
  // until that write commits, without locking agents for a read-only receipt.
  const lock = writing ? 'FOR SHARE' : '';
  return `
 EXISTS (
   SELECT FROM agents author
   JOIN actors account ON account.id=author.owner_id AND account.type='human'
     AND account.status='active' AND account.deleted_at IS NULL
   WHERE author.id=m.sender_id
     AND (o.source_session_id IS NULL AND o.verified_at IS NULL OR EXISTS (
       SELECT FROM remote_sessions src JOIN remote_endpoints origin ON origin.id=src.endpoint_id
       WHERE src.id=o.source_session_id AND origin.owner_user_id=author.owner_id))
     AND (d.endpoint_id IS NULL OR EXISTS (
       SELECT FROM remote_endpoints dest WHERE dest.id=d.endpoint_id AND dest.owner_user_id=author.owner_id))
     AND (d.target_session_id IS NULL OR EXISTS (
       SELECT FROM remote_sessions target WHERE target.id=d.target_session_id AND target.endpoint_id=d.endpoint_id))
     AND (d.recipient_id IS NULL OR EXISTS (
       SELECT FROM agents recipient WHERE recipient.id=d.recipient_id AND recipient.owner_id=author.owner_id ${lock}))
     AND (d.target_owner_id IS NULL OR d.target_owner_id=author.owner_id)
     ${lock}
 )`;
}

/** Resolve the harness from the authorized installation and project of this session. */
export const sessionWorkspaceJoin = `
 JOIN LATERAL jsonb_array_elements(e.workspaces) w(row)
   ON w.row->>'installationId'=s.installation_id AND w.row->>'workspaceId'=s.workspace_id`;

/** Fixed aliases only. $1 in ownerDirectoryFrom is the authenticating reader.
 * Unbound lookups must additionally require b.version IS NULL. An existing
 * binding is authoritative, including an empty allow-list. */
export const ownerScopeJoins = `
 JOIN agents reader ON reader.owner_id=e.owner_user_id
 JOIN actors ra ON ra.id=reader.id AND ra.type='agent' AND ra.status='active' AND ra.deleted_at IS NULL
 JOIN actors h ON h.id=e.owner_user_id AND h.type='human' AND h.status='active' AND h.deleted_at IS NULL
 ${sessionWorkspaceJoin}
 CROSS JOIN LATERAL (SELECT COALESCE(
   (SELECT rule->'access' FROM jsonb_array_elements(e.collaboration->'projects') rule
     WHERE rule->>'projectKey'=COALESCE('project:'||(w.row->>'projectId'),'workspace:'||s.workspace_id)),
   e.collaboration->'defaults') AS access) scope`;

export const ownerScopeVisible = `
 s.cleared_at IS NULL AND NOT s.scope_blocked AND e.revoked_at IS NULL
 AND (e.collaboration->>'paused')::boolean IS FALSE
 AND (scope.access->>'directory')::boolean IS TRUE
 AND EXISTS (SELECT FROM remote_endpoint_credentials c WHERE c.endpoint_id=e.id
   AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp())`;

/** A binding limited to specific Topics cannot authorize direct message bodies.
 * Unbound addresses inherit the project wake/steer grants checked by the caller. */
export const directAddressAllowed = `
 (b.version IS NULL OR (p.notify AND NOT b.paused AND cardinality(p.topic_ids)=0 AND reader.id<>b.agent_id))`;

export const ownerDirectoryFrom = `
 FROM remote_sessions s JOIN remote_endpoints e ON e.id=s.endpoint_id
 ${ownerScopeJoins}
 LEFT JOIN remote_session_bindings b ON b.session_id=s.id
 LEFT JOIN remote_presence_grants p ON p.binding_version=b.version AND p.reader_id=reader.id
 WHERE reader.id=$1 AND ${ownerScopeVisible}
 AND (b.version IS NULL OR (p.reader_id IS NOT NULL AND EXISTS (
   SELECT FROM agents g JOIN actors a ON a.id=g.id AND a.status='active' AND a.deleted_at IS NULL
   WHERE g.id=b.agent_id AND g.owner_id=e.owner_user_id)))`;

/** The caller holds the device row. Retire cursors, pending subscriptions and
 * return paths on both narrowing and re-grant, without rewriting chat history. */
export async function rotateScope(tx: RemoteTransaction, endpoint: string) {
  await tx.rows(
    `UPDATE remote_sessions SET scope_version=uuid_generate_v4(),scope_since=clock_timestamp()
    WHERE endpoint_id=$1 AND cleared_at IS NULL`,
    [endpoint],
  );
}

/** A legacy workspace gets a project identity once. Merge colliding exceptions
 * conservatively, and invalidate any editor or pending address using the old key. */
export async function reconcileProjects(
  tx: RemoteTransaction,
  endpoint: string,
  current: RemoteWorkspace[],
  next: RemoteWorkspace[],
) {
  const legacy = new Map(current.filter((w) => !w.projectId).map((w) => [w.workspaceId, w]));
  const learned = next.filter((w) => w.projectId && legacy.has(w.workspaceId));
  if (!learned.length) return;
  const [row] = await tx.rows<{ collaboration: Omit<CollaborationPolicy, 'version'> }>(
    'SELECT collaboration FROM remote_endpoints WHERE id=$1',
    [endpoint],
  );
  const policy = row.collaboration;
  const rules = new Map(policy.projects.map((p) => [p.projectKey, p.access]));
  for (const w of learned) {
    const oldKey = collaborationProjectKey({ workspaceId: w.workspaceId });
    const key = collaborationProjectKey(w);
    const prior = rules.get(oldKey);
    const shared = rules.get(key);
    if (!prior && !shared) continue;
    const a = prior ?? policy.defaults;
    const b = shared ?? policy.defaults;
    const access: CollaborationAccess = {
      directory: a.directory && b.directory,
      activity: a.activity && b.activity,
      messageLimit: Math.min(a.messageLimit, b.messageLimit),
      wake: a.wake && b.wake,
      steer: a.steer && b.steer,
    };
    rules.delete(oldKey);
    rules.set(key, access);
  }
  const projects = Array.from(rules, ([projectKey, access]) => ({ projectKey, access }));
  await tx.rows(
    'UPDATE remote_endpoints SET collaboration=$2,collaboration_version=uuid_generate_v4() WHERE id=$1',
    [endpoint, { ...policy, projects }],
  );
  await rotateScope(tx, endpoint);
}
