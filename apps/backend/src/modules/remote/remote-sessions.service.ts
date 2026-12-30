/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 设备连续事件、会话投影、历史翻页和清除。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §2、§3.5–3.6、§5、§6、§12.4、§12.18、§12.29、§12.31、§12.34、§12.38、§12.45、§12.46、§12.48
 * [关键不变量] 锁定端点后在同一事务更新水位与投影；不得把重复或迟到事件写回清除墓碑。
 *   原生终态按会话、实例、轮次独立保存；空闲、命令回执或消息状态均不推断终态。
 *   §12.31 Goal 只在当前连接的单会话详情内可见，列表和旧客户端不携带目标内容。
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
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type {
  DeviceFrame,
  RemoteMessage,
  RemoteSession,
  RemoteSnapshot,
  RemoteTurnOutcome,
  RemoteWorkspace,
  SessionUpdate,
} from '@agent-chamber/remote-protocol';
import { AuditAction } from '@agent-chamber/shared';
import { AuditService } from '../audit/audit.service';
import { RemoteStore, type Lease, type RemoteTransaction } from './remote.store';
import { RemoteSignals } from './remote.signals';
import { linkCopies, resolveCopies } from './remote-attachment-links';
import { RemoteAttachmentsService } from './remote-attachments.service';

/** The visible session scope is reused by list, snapshot, and clear. No raw path or nativeId in its projection. */
function sessionSelect(detail: boolean, recovery = false) {
  // Remove the entire Goal before transferring a directory of potentially thousands of sessions.
  const capabilities = detail ? 's.capabilities' : "s.capabilities #- '{native,goal}'";
  return `
 SELECT s.id, s.endpoint_id AS "endpointId", s.installation_id AS "installationId", s.workspace_id AS "workspaceId",
 s.runtime_id AS "runtimeId", s.title, s.phase, s.turn_id AS "turnId", ${capabilities} AS capabilities,
 s.lease_id AS "leaseId", s.incomplete, s.updated_at AS "updatedAt",
 s.archived_workspace AS "archivedWorkspace",
 EXISTS (SELECT FROM jsonb_array_elements(e.workspaces) w WHERE w->>'harness'='antigravity'
   AND w->>'installationId'=s.installation_id AND w->>'workspaceId'=s.workspace_id) AS antigravity,
 (s.lease_id=e.lease_id AND e.last_seen_at>clock_timestamp()-interval '60 seconds') IS TRUE AS current,
 COALESCE((SELECT jsonb_agg(a.request ORDER BY a.id) FROM remote_approvals a
   WHERE a.session_id=s.id AND a.closed_at IS NULL AND a.command_id IS NULL), '[]'::jsonb) AS approvals
 FROM remote_sessions s JOIN remote_endpoints e ON e.id=s.endpoint_id
 WHERE e.owner_user_id=$1 AND e.revoked_at IS NULL AND s.cleared_at IS NULL
 AND ((NOT s.retired AND EXISTS (SELECT FROM jsonb_array_elements(e.workspaces) w
   WHERE w->>'installationId'=s.installation_id AND w->>'workspaceId'=s.workspace_id))
   ${recovery ? 'OR s.archived_workspace IS NOT NULL' : ''})`;
}
const SESSION_SELECT = sessionSelect(true);
const DIRECTORY_SELECT = sessionSelect(false);
const SESSION_WITH_HISTORY = sessionSelect(true, true);
const DIRECTORY_WITH_HISTORY = sessionSelect(false, true);
type SessionRow = Omit<RemoteSession, 'updatedAt'> & {
  updatedAt: Date;
  current: boolean;
  antigravity: boolean;
  leaseId: string;
};

/** Keep history available across restarts. Only the worker that observed the
 * current native process can advertise an inbox, resume or permission prompt. */
function visibleSession(
  { current, updatedAt, leaseId, archivedWorkspace, antigravity, ...row }: SessionRow,
  offline: boolean,
  sessionTools: boolean,
  signals: RemoteSignals,
  desktopInput: boolean,
): RemoteSession {
  // Archived rows are visible only to the human. Never expose old approvals,
  // live controls, attachment fetches or a native history continuation.
  if (archivedWorkspace)
    return {
      ...row,
      archivedWorkspace,
      updatedAt: updatedAt.toISOString(),
      phase: 'unknown',
      turnId: null,
      approvals: [],
      capabilities: { send: false, busySend: 'none', stop: false, approve: false, resume: false },
    };
  const native = row.capabilities.native;
  if (
    native &&
    (!current ||
      !sessionTools ||
      !Object.keys(native).length ||
      !signals.supportsSessionTools(row.endpointId, leaseId))
  ) {
    row.capabilities = { ...row.capabilities };
    delete row.capabilities.native;
  }
  // A cached RH-62 browser knows about this project but only understands history.
  if (current && antigravity && !desktopInput && !row.capabilities.offline) {
    row.phase = 'unloaded';
    row.capabilities = {
      offline: 'history',
      send: false,
      busySend: 'none',
      stop: false,
      approve: false,
      resume: false,
      historyPage: row.capabilities.historyPage,
    };
  }
  const view = { ...row, updatedAt: updatedAt.toISOString() };
  if (current) {
    if (offline || !row.capabilities.offline) return view;
    // Previous Web clients reject unknown fields. Show the last snapshot without
    // offering an old-style open or a cursor for an unsupported local reader.
    const capabilities = { ...row.capabilities };
    delete capabilities.offline;
    if (!capabilities.claude) {
      capabilities.resume = false;
      delete capabilities.historyPage;
    }
    return { ...view, capabilities };
  }
  if (!antigravity && !row.capabilities.claude && !row.capabilities.offline) return view;
  return {
    ...view,
    phase: 'unknown',
    turnId: null,
    incomplete: true,
    approvals: [],
    capabilities: {
      ...(row.capabilities.claude && { claude: 'waiting' as const }),
      send: false,
      busySend: 'none',
      stop: false,
      approve: false,
      resume: false,
    },
  };
}
type Update = Extract<DeviceFrame, { type: 'update' | 'skip' }>;
const PAGE_SIZE = 50;
const REPLAY_WINDOW = 2048;
// Native acceptance is an intermediate receipt. Only a matching snapshot can resolve compaction.
const COMPACTION_RESULT = { completed: 'applied', failed: 'rejected', unknown: 'unknown' } as const;
// Match the predicate of idx_remote_turns_outcomes for the bounded tail lookup.
const TERMINAL = "phase IN ('completed','failed','interrupted')";

// Remote Harness §12.46, §12.48. An opened Desktop history has no exposed native turn.
// Keep older leases read-only. Even an opted-in device cannot advertise approvals or tools.
function desktopProjection(lease: Lease, { session: s, turnOutcomes }: SessionUpdate) {
  const c = s.capabilities;
  if (!lease.antigravity || c.resume) return false;
  if (c.offline) return true;
  return (
    !!lease.antigravityInput &&
    s.turnId === null &&
    !s.approvals.length &&
    !s.activity &&
    !turnOutcomes?.length &&
    !s.incomplete &&
    ((s.phase === 'idle' && c.send) || (s.phase === 'unknown' && !c.send)) &&
    c.busySend === 'none' &&
    !c.stop &&
    !c.approve &&
    !c.access &&
    !c.native &&
    !c.controls &&
    c.media?.files === true &&
    (lease.antigravityMedia === true || (!c.media.images && !c.media.fetch))
  );
}

export function advertised(
  workspaces: RemoteWorkspace[],
  target: { installationId: string; workspaceId: string },
): RemoteWorkspace | undefined {
  return workspaces.find(
    (w) => w.installationId === target.installationId && w.workspaceId === target.workspaceId,
  );
}

@Injectable()
export class RemoteSessionsService {
  constructor(
    private readonly store: RemoteStore,
    private readonly signals: RemoteSignals,
    private readonly audit: AuditService,
    private readonly attachments: RemoteAttachmentsService,
  ) {}

  async list(
    ownerId: string,
    offline = true,
    sessionTools = false,
    recovery = false,
    desktopInput = false,
  ): Promise<RemoteSession[]> {
    const directory = recovery ? DIRECTORY_WITH_HISTORY : DIRECTORY_SELECT;
    const rows = await this.store.transaction((tx) =>
      tx.rows<SessionRow>(directory + ' ORDER BY s.updated_at DESC,s.id DESC', [ownerId]),
    );
    return rows.map((row) =>
      visibleSession(row, offline, sessionTools, this.signals, desktopInput),
    );
  }

  async snapshot(
    ownerId: string,
    id: string,
    cursor?: string,
    offline = true,
    sessionTools = false,
    recovery = false,
    desktopInput = false,
  ): Promise<RemoteSnapshot> {
    return this.store.transaction(async (tx) => {
      // Keep messages and the visible projection at one committed point, including concurrent clear/revoke.
      await tx.rows('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const select = recovery ? SESSION_WITH_HISTORY : SESSION_SELECT;
      const [session] = await tx.rows<SessionRow>(select + ' AND s.id=$2', [ownerId, id]);
      if (!session) throw new NotFoundException('Remote session not found');
      if (cursor) {
        const [anchor] = await tx.rows(
          'SELECT id FROM remote_messages WHERE session_id=$1 AND id=$2',
          [id, cursor],
        );
        if (!anchor) throw new BadRequestException('Invalid history cursor');
      }
      const page = await tx.rows<{ id: string; message: RemoteMessage }>(
        `
        SELECT id,message-'textPart' AS message FROM remote_messages WHERE session_id=$1
        ${cursor ? 'AND (sent_at,first_seq,frame_offset) < (SELECT sent_at,first_seq,frame_offset FROM remote_messages WHERE session_id=$1 AND id=$2)' : ''}
        ORDER BY sent_at DESC,first_seq DESC,frame_offset DESC LIMIT ${PAGE_SIZE + 1}`,
        cursor ? [id, cursor] : [id],
      );
      const messages = page
        .slice(0, PAGE_SIZE)
        .reverse()
        .map((m) => m.message);
      await resolveCopies(tx, id, messages);
      // Page keys are indexed. The first page also needs a bounded tail independent of
      // messages: stopping before any output may leave no message to carry a turn ID.
      const turnOutcomes = await tx.rows<RemoteTurnOutcome>(
        `SELECT turn_id AS "turnId", phase AS status FROM (
           SELECT turn_id, phase, updated_at FROM remote_turns
           WHERE session_id=$1 AND runtime_id=$2 AND turn_id=ANY($3::text[]) AND ${TERMINAL}
           UNION
           (SELECT turn_id, phase, updated_at FROM remote_turns
            WHERE session_id=$1 AND runtime_id=$2 AND ${TERMINAL}
            ORDER BY updated_at DESC, turn_id DESC LIMIT $4)
         ) AS outcomes ORDER BY updated_at, turn_id`,
        [
          id,
          session.runtimeId,
          messages.map((m) => m.turnId).filter(Boolean),
          cursor ? 0 : PAGE_SIZE,
        ],
      );
      const view = visibleSession(session, offline, sessionTools, this.signals, desktopInput);
      return {
        session: view,
        nextCursor: page.length > PAGE_SIZE ? page[PAGE_SIZE - 1].id : null,
        // §12.10 历史页到达后，用原边界继续读，不把分页请求误当成重新附着。
        ...(session.current &&
        view.capabilities.historyPage &&
        page.length &&
        page.length <= PAGE_SIZE
          ? { historyAnchor: page[page.length - 1].id }
          : {}),
        messages,
        turnOutcomes,
      };
    });
  }

  /** ACK only after commit. A removed workspace or cleared session consumes sequence without storing private content. */
  async update(lease: Lease, frame: Update): Promise<void> {
    const { seq } = frame;
    const update = frame.type === 'update' ? frame.update : undefined;
    const streamId = frame.streamId.toLowerCase();
    // A skip can cross a lost ACK in either direction. It never overwrites an accepted event.
    const digest = update
      ? createHash('sha256').update(JSON.stringify(update)).digest('hex')
      : 'skip';
    const changed = await this.store.transaction(async (tx) => {
      const endpoint = await tx.renew(lease);
      const ack = Number(endpoint.ackThrough);
      if ((endpoint.streamId && endpoint.streamId !== streamId) || seq > ack + 1)
        throw new ConflictException('Unexpected remote sequence');
      if (seq <= ack) {
        const [prior] = await tx.rows<{ digest: string }>(
          'SELECT digest FROM remote_session_events WHERE endpoint_id=$1 AND seq=$2',
          [lease.endpointId, seq],
        );
        if (update && prior && prior.digest !== 'skip' && prior.digest !== digest)
          throw new ConflictException('Conflicting remote replay');
        return;
      }

      const workspace = update && advertised(endpoint.workspaces, update.session);
      // Only a Claude installation may claim its permission semantics and explicit resume path.
      if (
        workspace &&
        (workspace.harness === 'claude-code') !== !!update?.session.capabilities.claude
      )
        throw new ConflictException('Session client changed');
      if (workspace?.harness === 'antigravity' && (!update || !desktopProjection(lease, update)))
        throw new ConflictException('Unsupported Antigravity capabilities');
      const nativeBlocks =
        !!workspace && ['deepseek-harness', 'kimi-desktop', 'kimi-web'].includes(workspace.harness);
      if (workspace && !nativeBlocks && update?.messages.some((m) => m.reasoningRanges))
        throw new ConflictException('Unexpected native reasoning');
      const id =
        update && workspace
          ? await this.project(
              tx,
              lease,
              update,
              seq,
              nativeBlocks,
              workspace.harness === 'antigravity',
            )
          : undefined;
      const compaction = update?.session.capabilities.controls?.compaction;
      let result;
      if (id && update && compaction && compaction.status !== 'running') {
        const state = COMPACTION_RESULT[compaction.status];
        const [resolved] = await tx.rows(
          `UPDATE remote_commands SET state=$5,result=$8
           WHERE owner_user_id=$1 AND endpoint_id=$2 AND session_id=$3 AND command_id=$4
           AND lease_id=$6 AND runtime_id=$7
           AND kind='compact' AND state IN ('pending','accepted','unknown') AND state<>$5 RETURNING id`,
          [
            lease.ownerId,
            lease.endpointId,
            id,
            compaction.commandId,
            state,
            lease.leaseId,
            update.session.runtimeId,
            state === COMPACTION_RESULT.failed ? { state, reason: 'COMPACTION_FAILED' } : { state },
          ],
        );
        if (resolved) result = { commandId: compaction.commandId, state };
      }
      await tx.rows(
        'INSERT INTO remote_session_events(endpoint_id,stream_id,seq,digest) VALUES ($1,$2,$3,$4)',
        [lease.endpointId, streamId, seq, digest],
      );
      if (seq > REPLAY_WINDOW)
        await tx.rows('DELETE FROM remote_session_events WHERE endpoint_id=$1 AND seq<=$2', [
          lease.endpointId,
          seq - REPLAY_WINDOW,
        ]);
      await tx.rows('UPDATE remote_endpoints SET stream_id=$2,ack_through=$3 WHERE id=$1', [
        lease.endpointId,
        streamId,
        seq,
      ]);
      return id ? { sessionId: id, result } : undefined;
    });
    if (!changed) return;
    const { sessionId, result } = changed;
    this.signals.refresh(lease.ownerId, {
      endpointId: lease.endpointId,
      sessionId,
      commandId: result?.commandId,
    });
    if (result)
      await this.audit.log({
        actorId: lease.ownerId,
        action: AuditAction.UPDATE,
        entityType: 'remote_command',
        entityId: result.commandId,
        newData: { endpointId: lease.endpointId, kind: 'compact', state: result.state },
      });
  }

  private async project(
    tx: RemoteTransaction,
    lease: Lease,
    update: SessionUpdate,
    seq: number,
    nativeBlocks: boolean,
    antigravity: boolean,
  ): Promise<string | undefined> {
    const { session: s, messages } = update;
    // The endpoint lock serializes updates and clear. Read the old owner of the active
    // turn by key so closing it never scans the entire history of the session.
    const controls = s.capabilities.controls;
    const [prior] = await tx.rows<{
      workspaceId: string;
      runtimeId: string;
      turnId: string | null;
      stale: boolean;
      compactState: string | null;
    }>(
      `SELECT s.workspace_id AS "workspaceId",s.runtime_id AS "runtimeId", s.turn_id AS "turnId",
        (SELECT c.state FROM remote_commands c WHERE c.owner_user_id=$6 AND c.command_id=$7
          AND c.session_id=s.id AND c.endpoint_id=s.endpoint_id AND c.runtime_id=$4
          AND c.lease_id=$8 AND c.kind='compact') AS "compactState",
        EXISTS(SELECT FROM remote_turns WHERE session_id=s.id AND runtime_id=$4 AND turn_id=$5
          AND ${TERMINAL}) AS stale
       FROM remote_sessions s WHERE endpoint_id=$1 AND installation_id=$2 AND native_id=$3`,
      [
        lease.endpointId,
        s.installationId,
        s.nativeId,
        s.runtimeId,
        s.turnId,
        lease.ownerId,
        controls?.compaction?.commandId ?? null,
        lease.leaseId,
      ],
    );
    // Ignore stale targets (including cleared rows) without stalling unrelated frames on the same device.
    if (antigravity && prior && prior.workspaceId !== s.workspaceId) return;
    // A delayed active snapshot cannot reopen a finished turn, including its approvals.
    if (prior?.stale) return;
    // Keep the browser projection scoped as tightly as the receipt. An old running frame
    // cannot make a completed operation look busy again or follow a replacement lease.
    let capabilities = s.capabilities;
    if (controls?.compaction) {
      let compaction = controls.compaction;
      if (prior?.compactState === COMPACTION_RESULT.completed)
        compaction = { ...compaction, status: 'completed' };
      if (prior?.compactState === COMPACTION_RESULT.failed)
        compaction = { ...compaction, status: 'failed' };
      capabilities = {
        ...capabilities,
        controls: { ...controls, compaction: prior?.compactState ? compaction : undefined },
      };
    }
    const [row] = await tx.rows(
      `
      INSERT INTO remote_sessions(endpoint_id,installation_id,native_id,workspace_id,runtime_id,lease_id,title,phase,turn_id,capabilities,incomplete,updated_at,activity,
        directory,synced_at,last_activity_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,clock_timestamp(),$15)
      ON CONFLICT (endpoint_id,installation_id,native_id) DO UPDATE SET
        workspace_id=excluded.workspace_id,runtime_id=excluded.runtime_id,lease_id=excluded.lease_id,title=excluded.title,
        phase=excluded.phase,turn_id=excluded.turn_id,capabilities=excluded.capabilities,incomplete=excluded.incomplete,updated_at=excluded.updated_at,activity=excluded.activity,
        directory=excluded.directory,synced_at=excluded.synced_at,
        last_activity_at=GREATEST(remote_sessions.last_activity_at,excluded.last_activity_at),
        scope_blocked=remote_sessions.scope_blocked OR remote_sessions.workspace_id<>excluded.workspace_id
      WHERE remote_sessions.cleared_at IS NULL AND NOT remote_sessions.retired RETURNING id`,
      [
        lease.endpointId,
        s.installationId,
        s.nativeId,
        s.workspaceId,
        s.runtimeId,
        lease.leaseId,
        s.title,
        s.phase,
        s.turnId,
        capabilities,
        s.incomplete ?? false,
        s.updatedAt,
        s.activity && s.turnId === s.activity.turnId ? s.activity : null,
        s.directory ?? null,
        // Sync and heartbeat timestamps alone say nothing about actual user work.
        s.directory?.lastActivityAt ?? null,
      ],
    );
    if (!row) return;
    const id = row.id;
    // RH-62. A verified replacement history starts a new read-only projection.
    // A catalog alone cannot evict the last readable copy while the device is away.
    if (
      antigravity &&
      prior &&
      s.capabilities.offline === 'history' &&
      prior.runtimeId !== s.runtimeId
    )
      await tx.rows('DELETE FROM remote_messages WHERE session_id=$1', [id]);
    if (prior && prior.workspaceId !== s.workspaceId)
      await tx.rows('DELETE FROM remote_session_bindings WHERE session_id=$1', [id]);
    // A session state transition closes the previous active turn without inferring native success.
    if (prior?.turnId && (prior.runtimeId !== s.runtimeId || prior.turnId !== s.turnId))
      await tx.rows(
        `UPDATE remote_turns SET phase='unknown', updated_at=$4
         WHERE session_id=$1 AND runtime_id=$2 AND turn_id=$3 AND phase IN ('active','approval','input')`,
        [id, prior.runtimeId, prior.turnId, s.updatedAt],
      );
    if (s.turnId)
      await tx.rows(
        `INSERT INTO remote_turns(session_id,runtime_id,turn_id,phase,updated_at) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT(session_id,runtime_id,turn_id) DO UPDATE SET phase=excluded.phase,updated_at=excluded.updated_at`,
        [id, s.runtimeId, s.turnId, s.phase, s.updatedAt],
      );
    if (update.turnOutcomes?.length) {
      // A repeated result must not reorder history. Ignore contradictory evidence in one
      // frame and preserve the first committed terminal status across later frames.
      await tx.rows(
        `INSERT INTO remote_turns(session_id,runtime_id,turn_id,phase,updated_at)
         SELECT $1,$2,v->>'turnId',min(v->>'status'),
           $4::timestamptz - (jsonb_array_length($3::jsonb)-max(pos))*interval '1 microsecond'
         FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS t(v,pos)
         WHERE v->>'turnId' IS DISTINCT FROM $5::text
         GROUP BY v->>'turnId' HAVING min(v->>'status')=max(v->>'status')
         ON CONFLICT(session_id,runtime_id,turn_id) DO UPDATE
           SET phase=excluded.phase,updated_at=excluded.updated_at
           WHERE NOT (remote_turns.${TERMINAL})`,
        [id, s.runtimeId, JSON.stringify(update.turnOutcomes), s.updatedAt, s.turnId],
      );
    }
    // AGENT-CODE-HOOK · Remote Harness §12.11. The first piece goes through the
    // normal upsert (also for a new revision of a streaming message). Subsequent
    // pieces can only extend that exact prefix. A clear, stale replay or missing
    // prefix must never create a row or attach a tail to another message.
    const part = messages[0]?.textPart;
    if (part && part.offset > 0) {
      await tx.rows(
        `UPDATE remote_messages
            SET message = (CASE WHEN $5 THEN message - 'textPart' - 'truncated' ELSE message END)
                        || jsonb_build_object('text',(message->>'text') || $6::text)
                        || CASE WHEN $7 THEN '{"truncated":true}'::jsonb ELSE '{}'::jsonb END
          WHERE session_id=$1 AND message_id=$2
            AND message->'textPart'->>'revision'=$3
            AND octet_length(message->>'text')=$4
            AND message->>'role'=$8 AND message->>'turnId' IS NOT DISTINCT FROM $9::text`,
        [
          id,
          messages[0].messageId,
          part.revision,
          part.offset,
          part.final,
          messages[0].text,
          !!messages[0].truncated,
          messages[0].role,
          messages[0].turnId,
        ],
      );
    } else if (messages.length) {
      // A replay retains its original position. Only a native tie-breaker on the same
      // source timestamp can move an existing row earlier when backfilling missing blocks.
      const unique = [...new Map(messages.map((m) => [m.messageId, m])).values()];
      if (part) unique[0] = { ...unique[0], truncated: true };
      await linkCopies(tx, id, unique);
      await tx.rows(
        `INSERT INTO remote_messages(session_id,message_id,sent_at,first_seq,frame_offset,message)
        SELECT $1,v->>'messageId',COALESCE(v->>'historyOrderAt',v->>'at')::timestamptz,$2,ordinality,v-'historyOrderAt'
        FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS m(v,ordinality)
        ON CONFLICT(session_id,message_id) DO UPDATE SET message=excluded.message,
          sent_at=CASE WHEN $4 AND excluded.sent_at < (excluded.message->>'at')::timestamptz
            AND remote_messages.message->>'at' = excluded.message->>'at'
            THEN LEAST(remote_messages.sent_at,excluded.sent_at) ELSE remote_messages.sent_at END`,
        [id, seq, JSON.stringify(unique), nativeBlocks],
      );
    }
    // The pending set is authoritative. A repeated snapshot cannot reopen a claimed or resolved decision.
    const pending = JSON.stringify(s.approvals);
    await tx.rows(
      `UPDATE remote_approvals SET closed_at=clock_timestamp() WHERE session_id=$1 AND closed_at IS NULL
      AND (runtime_id<>$2 OR NOT EXISTS (SELECT FROM jsonb_array_elements($3::jsonb) p
        WHERE p->>'requestId'=request_id AND p->>'turnId'=turn_id AND p=request))`,
      [id, s.runtimeId, pending],
    );
    if (s.approvals.length)
      await tx.rows(
        `INSERT INTO remote_approvals(session_id,runtime_id,turn_id,request_id,request)
      SELECT $1,$2,p->>'turnId',p->>'requestId',p FROM jsonb_array_elements($3::jsonb) p
      ON CONFLICT(session_id,runtime_id,turn_id,request_id) DO NOTHING`,
        [id, s.runtimeId, pending],
      );
    return id;
  }

  async clear(ownerId: string, id: string): Promise<{ cleared: true }> {
    const { endpointId, removed } = await this.store.transaction(async (tx) => {
      const [session] = await tx.rows<SessionRow>(SESSION_WITH_HISTORY + ' AND s.id=$2', [
        ownerId,
        id,
      ]);
      if (!session) throw new NotFoundException('Remote session not found');
      const endpoint = await tx.lockEndpoint(ownerId, session.endpointId);
      if (!session.archivedWorkspace && !advertised(endpoint.workspaces, session))
        throw new NotFoundException('Remote session not found');
      const [cleared] = await tx.rows(
        `UPDATE remote_sessions SET cleared_at=clock_timestamp(),title='',phase='unknown',
        turn_id=NULL,activity=NULL,directory=NULL,last_activity_at=NULL,synced_at=NULL,archived_workspace=NULL,capabilities='{}'::jsonb,runtime_id='',workspace_id='' WHERE id=$1 AND cleared_at IS NULL
        AND workspace_id=$2 AND installation_id=$3 RETURNING id`,
        [id, session.workspaceId, session.installationId],
      );
      if (!cleared) throw new NotFoundException('Remote session not found');
      await tx.rows('DELETE FROM remote_session_bindings WHERE session_id=$1', [id]);
      const removed = await this.attachments.clear(tx, id);
      await tx.rows('DELETE FROM remote_approvals WHERE session_id=$1', [id]);
      await tx.rows('DELETE FROM remote_messages WHERE session_id=$1', [id]);
      await tx.rows('DELETE FROM remote_turns WHERE session_id=$1', [id]);
      // Retain command fingerprints to prevent replay, not the native response or private metadata.
      await tx.rows(
        'UPDATE remote_commands SET result=NULL, creation_target=NULL,runtime_id=NULL WHERE endpoint_id=$1 AND session_id=$2',
        [session.endpointId, id],
      );
      return { endpointId: session.endpointId, removed };
    });
    this.signals.refresh(ownerId, { endpointId, sessionId: id });
    await this.attachments.discard(removed);
    await this.audit.log({
      actorId: ownerId,
      action: AuditAction.DELETE,
      entityType: 'remote_session',
      entityId: id,
    });
    return { cleared: true };
  }
}
