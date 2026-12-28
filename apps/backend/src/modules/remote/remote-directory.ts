/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] RH-21 · 通过设备和项目查找可协作会话
 * [代码职责] 过滤和分页仅使用生效范围，按本次租约投影状态和接收能力。
 * [权威文档] Agent Chamber plans/remote-harness-sessions-prototype.md §3.2–4、§12.14–15、§12.30、§12.39、§12.41
 * [关键不变量] 标题直接沿用原生会话，目录不查正文。设备在线不能证明会话空闲、消息来源或可投递。
 * [关联代码] remote-collaboration.scope.ts、remote-views.service.ts、remote-posts.service.ts
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import {
  phaseSchema,
  type RemoteCapabilities,
  type RemoteObservation,
  type SessionDirectory,
} from '@agent-chamber/remote-protocol';
import { directAddressAllowed, ownerDirectoryFrom } from './remote-collaboration.scope';
import { eligible } from './remote-posts.service';
import { directoryLabel } from './remote-views.service';
import type { RemoteSignals } from './remote.signals';
import type { RemoteTransaction } from './remote.store';

const filters = [
  'endpointId',
  'harness',
  'installationId',
  'projectId',
  'projectRoot',
  'cwd',
] as const;
type Filter = (typeof filters)[number];

function invalid(): never {
  throw new BadRequestException('Invalid remote session query');
}

/** A malformed or repeated filter must not silently broaden a search. */
export function parseDirectoryQuery(query: Record<string, unknown>) {
  const values: Partial<Record<Filter, string>> = {};
  for (const [key, value] of Object.entries(query)) {
    if (key === 'limit' || key === 'cursor') continue;
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)
    )
      invalid();
    switch (key) {
      case 'endpointId':
      case 'projectId':
        if (!isUUID(value)) invalid();
        values[key] = value.toLowerCase();
        break;
      case 'harness':
      case 'installationId':
        if (value.length > 256 || /[\\/]/.test(value) || !directoryLabel(value)) invalid();
        values[key] = value;
        break;
      case 'projectRoot':
      case 'cwd':
        if (value.length > 4096 || !/^(?:[a-z]:[\\/]|\/|\\\\[^\\/]+[\\/][^\\/]+)/i.test(value))
          invalid();
        values[key] = value;
        break;
      default:
        invalid();
    }
  }
  const { limit = '20', cursor } = query;
  if (typeof limit !== 'string' || !/^[1-9][0-9]?$/.test(limit) || Number(limit) > 50) invalid();
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 94)) invalid();
  const parts = cursor?.split('.');
  if (
    parts &&
    (parts.length !== 3 ||
      !isUUID(parts[0], '4') ||
      !isUUID(parts[1], '4') ||
      !/^(?:x|-?\d{1,19})$/.test(parts[2]))
  )
    invalid();
  return { ...values, limit: Number(limit), cursor: parts };
}

type Entry = Omit<RemoteObservation, 'observedAt'> & {
  sessionId: string;
  version: string;
  rank: string;
  agentId: string | null;
  primary: boolean | null;
  endpointId: string;
  endpointName: string;
  endpointLease: string | null;
  sameLease: boolean;
  directory: SessionDirectory | null;
  title: string;
  harness: string;
  projectId: string | null;
  label: string;
  lastActivityAt: Date | null;
  syncedAt: Date | null;
  activity: boolean;
  messageLimit: number;
  wake: boolean;
  steer: boolean;
  directAllowed: boolean;
  blocked: boolean;
  capabilities: RemoteCapabilities;
};

// Exact paths on the reporting OS. Never use the server's filesystem, LIKE,
// or prefix comparisons. POSIX treats a backslash as a filename character.
function pathFilter(key: 'cwd' | 'projectRoot', parameter: '$6' | '$7') {
  const path = "s.directory->>'" + key + "'";
  const windows = (expr: string) => `lower(rtrim(replace(${expr},chr(92),'/'),'/'))`;
  return `(${parameter}::text IS NULL OR CASE s.directory->>'os'
    WHEN 'win32' THEN ${windows(path)}=${windows(parameter)}
    ELSE rtrim(${path},'/')=rtrim(${parameter},'/') END)`;
}

// Both anchor and page are checked against the same current reader scope.
// Include PostgreSQL microseconds in the cursor to detect a moving anchor,
// even if two timestamps would round to the same JS Date. Unknowns sort last.
const directoryFrom = `
    ${ownerDirectoryFrom}
      AND ($2::uuid IS NULL OR e.id=$2)
      AND ($3::text IS NULL OR w.row->>'harness'=$3)
      AND ($4::text IS NULL OR s.installation_id=$4)
      AND ($5::text IS NULL OR lower(w.row->>'projectId')=$5)
      AND ${pathFilter('projectRoot', '$6')}
      AND ${pathFilter('cwd', '$7')}`;
const rank = "COALESCE((extract(epoch FROM s.last_activity_at)*1000000)::bigint::text,'x')";
// A point lookup for the anchor avoids materializing the entire directory
// (including potentially large capability sets) before applying the limit.
const directorySql = `
  WITH anchor AS (
    SELECT s.last_activity_at,s.id
    ${directoryFrom}
      AND s.id=$8::uuid AND s.scope_version=$9 AND ${rank}=$10
  )
    SELECT s.id AS "sessionId",s.scope_version AS version,
      ${rank} AS rank,
      s.last_activity_at AS "lastActivityAt",s.synced_at AS "syncedAt",
      b.agent_id AS "agentId",b.is_primary AS "primary",s.directory,s.title,
      e.id AS "endpointId",e.name AS "endpointName",
      CASE WHEN e.last_seen_at>clock_timestamp()-interval '60 seconds' THEN e.lease_id END AS "endpointLease",
      (e.lease_id=s.lease_id) IS TRUE AS "sameLease",
      s.installation_id AS "installationId",s.workspace_id AS "workspaceId",
      s.native_id AS "nativeId",s.runtime_id AS "runtimeId",s.turn_id AS "turnId",s.phase,
      w.row->>'harness' AS harness,w.row->>'projectId' AS "projectId",w.row->>'label' AS label,
      CASE WHEN b.version IS NULL THEN (scope.access->>'activity')::boolean ELSE p.activity END AS activity,
      CASE WHEN b.version IS NULL THEN (scope.access->>'messageLimit')::int ELSE p.message_limit END AS "messageLimit",
      CASE WHEN b.version IS NULL THEN (scope.access->>'wake')::boolean ELSE p.notify AND p.wake AND NOT b.paused END AS wake,
      CASE WHEN b.version IS NULL THEN (scope.access->>'steer')::boolean ELSE p.notify AND p.steer AND NOT b.paused END AS steer,
      ${directAddressAllowed} AS "directAllowed",
      EXISTS(SELECT FROM remote_approvals a WHERE a.session_id=s.id AND a.closed_at IS NULL) AS blocked,
      s.capabilities
    ${directoryFrom}
    AND ($8::uuid IS NULL OR (COALESCE(s.last_activity_at,'-infinity'),s.id) < (
      SELECT COALESCE(a.last_activity_at,'-infinity'),a.id FROM anchor a))
  ORDER BY s.last_activity_at DESC NULLS LAST,s.id DESC LIMIT $11`;

function project(signals: RemoteSignals, row: Entry) {
  const { endpointId, endpointLease, directory } = row;
  const online = !!endpointLease && signals.online(endpointId, endpointLease);
  const lease = online && row.sameLease ? endpointLease : null;
  const observedAt = lease && signals.observedAt(endpointId, lease, row);
  const confirmedAt = lease && signals.confirmedAt(endpointId, lease, row);
  const phase = confirmedAt ? row.phase : phaseSchema.enum.unknown;
  const loaded =
    phase === phaseSchema.enum.unknown || phase === phaseSchema.enum.error
      ? null
      : phase !== phaseSchema.enum.unloaded;
  const expired = observedAt && Date.parse(observedAt) <= Date.now() && !confirmedAt;
  const collaboration = !!lease && signals.supportsCollaboration(endpointId, lease);
  const idleWake = !!lease && signals.supportsIdleWake(endpointId, lease);
  const target = { ...row, phase };
  return {
    sessionId: row.sessionId,
    agentId: row.agentId,
    primary: row.primary,
    endpointId,
    endpointName: directoryLabel(row.endpointName),
    os: directory?.os ?? null,
    harness: /[\\/]/.test(row.harness) ? null : directoryLabel(row.harness),
    installationId: /[\\/]/.test(row.installationId) ? null : directoryLabel(row.installationId),
    projectId: row.projectId,
    projectLabel: directoryLabel(row.label),
    projectRoot: directory?.projectRoot ?? null,
    cwd: directory?.cwd ?? null,
    title: row.title,
    createdAt: directory?.createdAt ?? null,
    lastActivityAt: row.lastActivityAt,
    syncedAt: row.syncedAt,
    online,
    loaded,
    phase,
    confirmedAt,
    observedAt,
    freshness: !online ? 'offline' : confirmedAt ? 'confirmed' : expired ? 'expired' : 'unknown',
    lastKnownPhase: row.phase,
    canReadActivity: row.activity,
    messageLimit: row.messageLimit,
    wake: row.wake,
    steer: row.steer,
    // Static permission only. Actual delivery still requires fresh device state.
    directAllowed: row.directAllowed && (row.wake || row.steer),
    // Receiver availability is independent of proof by the sender's client.
    // The actual post still has to pass Topic and source authorization.
    originSupported: directory && collaboration ? directory.origin : null,
    canNotifyNow: collaboration && eligible(target, 'immediate', idleWake) === null,
    canWaitForIdle:
      collaboration && phase !== phaseSchema.enum.idle && eligible(target, 'when_idle') === null,
  };
}

export async function readRemoteDirectory(
  tx: RemoteTransaction,
  signals: RemoteSignals,
  reader: string,
  query: ReturnType<typeof parseDirectoryQuery>,
) {
  const { cursor, limit } = query;
  const rows = await tx.rows<Entry>(directorySql, [
    reader,
    ...filters.map((key) => query[key] ?? null),
    ...(cursor ?? [null, null, null]),
    limit + 1,
  ]);
  if (cursor && !rows.length) throw new ConflictException('Remote directory cursor expired');
  const last = rows[limit - 1];
  const hasMore = rows.length > limit;
  return {
    items: rows.slice(0, limit).map((row) => project(signals, row)),
    hasMore,
    nextCursor: hasMore ? [last.sessionId, last.version, last.rank].join('.') : null,
    timeSources: {
      createdAt: 'native',
      lastActivityAt: 'native',
      syncedAt: 'chamber',
      observedAt: 'connector',
      confirmedAt: 'connector',
    },
    asOf: new Date(),
  };
}
