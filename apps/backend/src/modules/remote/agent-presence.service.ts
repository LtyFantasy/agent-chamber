/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness · Agent 状态共享
 * [代码职责] 从有效授权集合生成最小只读投影。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §3.2、§3.3、§8.2、§12.14、§12.30
 * [关键不变量] 先校验同属与授权，再计数和分页。不得调用 open、snapshot、投递或翻页命令。缺少当前原生证据时只给最后状态。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { ConflictException, Injectable } from '@nestjs/common';
import { phaseSchema, type RemoteObservation } from '@agent-chamber/remote-protocol';
import { buildPaginatedResponse } from '../../common/utils/pagination';
import { AuditAction } from '@agent-chamber/shared';
import { AuditService } from '../audit/audit.service';
import { RemoteStore } from './remote.store';
import { RemoteSignals } from './remote.signals';
import { readRemoteDirectory, type parseDirectoryQuery } from './remote-directory';
import { boundGrantJoins } from './remote-collaboration.scope';

type Projection = Omit<RemoteObservation, 'observedAt'> & {
  agentId: string;
  sessionId: string;
  primary: boolean;
  endpoint: string;
  lease: string | null;
  lastActivityAt: Date | null;
};
const SESSION_PAGE_SIZE = 50;

@Injectable()
export class AgentPresenceService {
  constructor(
    private readonly store: RemoteStore,
    private readonly signals: RemoteSignals,
    private readonly audit: AuditService,
  ) {}

  /** Deliberately separate from presence grants, which never authorize paths. */
  async directory(reader: string, query: ReturnType<typeof parseDirectoryQuery>) {
    let outcome = 'error';
    let returned = 0;
    try {
      const page = await this.store.transaction((tx) =>
        readRemoteDirectory(tx, this.signals, reader, query),
      );
      outcome = 'ok';
      returned = page.items.length;
      return page;
    } catch (error) {
      if (error instanceof ConflictException) outcome = 'expired';
      throw error;
    } finally {
      // Do not persist paths, search criteria, cursor contents or titles in the log.
      await this.audit.log({
        actorId: reader,
        action: AuditAction.CREATE,
        entityType: 'remote_presence_view',
        entityId: reader,
        newData: { operation: 'list_remote_sessions', returned, outcome },
      });
    }
  }

  /** Do not select capabilities, approvals, title, message or attachment data. */
  private async visible(reader: string, targets: string[], page?: number) {
    const rows = await this.store.transaction((tx) =>
      tx.rows<Projection & { total: string }>(
        `
      WITH granted AS (
      SELECT b.agent_id AS "agentId",s.id AS "sessionId", b.is_primary AS "primary",
        s.endpoint_id AS endpoint,s.installation_id AS "installationId",s.native_id AS "nativeId",
        s.workspace_id AS "workspaceId", s.runtime_id AS "runtimeId", s.turn_id AS "turnId",
        s.phase, s.last_activity_at AS "lastActivityAt",
        CASE WHEN e.lease_id=s.lease_id AND e.last_seen_at>clock_timestamp()-interval '60 seconds'
          THEN e.lease_id END AS lease
      FROM remote_presence_grants p ${boundGrantJoins}
      WHERE p.reader_id=$1 AND b.agent_id=ANY($2::uuid[])
        AND EXISTS (SELECT FROM remote_endpoint_credentials c WHERE c.endpoint_id=e.id
          AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp())
        AND EXISTS (SELECT FROM jsonb_array_elements(e.workspaces) w
          WHERE w->>'installationId'=s.installation_id AND w->>'workspaceId'=s.workspace_id)
      )
      SELECT visible.*,summary.total FROM (SELECT count(*) AS total FROM granted) summary
      LEFT JOIN (
        SELECT * FROM granted ORDER BY "agentId","primary" DESC,"sessionId"
        LIMIT $3 OFFSET $4
      ) visible ON true
      ORDER BY visible."agentId",visible."primary" DESC,visible."sessionId"`,
        [
          reader,
          targets,
          page ? SESSION_PAGE_SIZE : null,
          page ? (page - 1) * SESSION_PAGE_SIZE : 0,
        ],
      ),
    );
    // Count and slice share a single authorization snapshot. An empty page has a count-only row.
    const total = Number(rows[0].total);
    const visible = rows
      .filter((row) => row.sessionId !== null)
      .map((row) => {
        const confirmedAt = row.lease && this.signals.confirmedAt(row.endpoint, row.lease, row);
        return {
          agentId: row.agentId,
          sessionId: row.sessionId,
          primary: row.primary,
          phase: confirmedAt ? row.phase : phaseSchema.enum.unknown,
          confirmedAt,
          lastKnownPhase: row.phase,
          lastActivityAt: row.lastActivityAt,
        };
      });
    // Record issuance of a restricted view, not the phase, identifiers of hidden sessions or content.
    await this.audit.log({
      actorId: reader,
      action: AuditAction.CREATE,
      entityType: 'remote_presence_view',
      entityId: targets[0],
      newData: {
        targets,
        operation: page ? 'list_agent_sessions' : 'get_agent_presence',
        returned: visible.length,
      },
    });
    return { visible, total };
  }

  async list(reader: string, target: string, page: number) {
    const { visible, total } = await this.visible(reader, [target], page);
    return buildPaginatedResponse(visible, total, page, SESSION_PAGE_SIZE);
  }

  async summary(reader: string, targets: string[]) {
    const { visible: all } = await this.visible(reader, targets);
    return {
      items: targets.map((agentId) => {
        const sessions = all.filter((x) => x.agentId === agentId);
        return {
          agentId,
          primary: sessions.find((x) => x.primary) ?? null,
          visible: sessions.length,
          busy: sessions.filter((x) => x.phase === phaseSchema.enum.active).length,
          waiting: sessions.filter(
            (x) => x.phase === phaseSchema.enum.input || x.phase === phaseSchema.enum.approval,
          ).length,
          unknown: sessions.filter((x) => x.phase === phaseSchema.enum.unknown).length,
          confirmedAt:
            sessions
              .map((x) => x.confirmedAt)
              .filter((x): x is string => !!x)
              .sort()
              .at(-1) ?? null,
        };
      }),
    };
  }
}
