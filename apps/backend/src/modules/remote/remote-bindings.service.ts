/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness · Agent 状态共享
 * [代码职责] 人类管理已有会话的主地址与逐 Agent 状态共享。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §3.2、§3.3、§8.2、§12.14
 * [关键不变量] 绑定对象和全部读者必须同属设备所有者。锁序为所有者、设备、绑定。旧代次授权不得恢复。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { SessionBinding } from '@agent-chamber/remote-protocol';
import { AuditAction, TopicKind } from '@agent-chamber/shared';
import { AuditService } from '../audit/audit.service';
import { RemoteStore, type RemoteTransaction } from './remote.store';

const unbound = (): SessionBinding => ({
  version: null,
  agentId: null,
  primary: false,
  readerIds: [],
});

@Injectable()
export class RemoteBindingsService {
  constructor(
    private readonly store: RemoteStore,
    private readonly audit: AuditService,
  ) {}

  private async scope(tx: RemoteTransaction, owner: string, id: string) {
    const [row] = await tx.rows<{ endpoint: string }>(
      `SELECT e.id AS endpoint FROM remote_sessions s JOIN remote_endpoints e ON e.id=s.endpoint_id
        WHERE s.id=$1 AND e.owner_user_id=$2 AND e.revoked_at IS NULL AND s.cleared_at IS NULL AND NOT s.scope_blocked
        AND EXISTS (SELECT FROM jsonb_array_elements(e.workspaces) w WHERE
          w->>'installationId'=s.installation_id AND w->>'workspaceId'=s.workspace_id)`,
      [id, owner],
    );
    if (!row) throw new NotFoundException('Remote session not found');
    return row.endpoint;
  }

  private async current(tx: RemoteTransaction, id: string) {
    const [item] = await tx.rows<SessionBinding>(
      `
      SELECT b.version,subject.id AS "agentId",b.is_primary AND subject.id IS NOT NULL AS "primary",
        b.paused AND subject.id IS NOT NULL AS paused,visible.permissions,visible."readerIds"
      FROM remote_session_bindings b
      LEFT JOIN agents subject ON subject.id=b.agent_id AND subject.owner_id=b.owner_user_id
      -- Preserve the version even for stale bindings so the owner can clear them.
      CROSS JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('readerId',reader_id,'activity',activity,'messageLimit',message_limit,
           'notify',notify,'wake',wake,'steer',steer,'topicIds',topic_ids) ORDER BY reader_id)
          FILTER (WHERE activity OR message_limit>0 OR notify OR cardinality(topic_ids)>0) AS permissions,
          coalesce(array_agg(reader_id ORDER BY reader_id),'{}'::uuid[]) AS "readerIds"
        FROM remote_presence_grants p JOIN agents reader ON reader.id=p.reader_id AND reader.owner_id=subject.owner_id
        WHERE p.binding_version=b.version
      ) visible WHERE b.session_id=$1`,
      [id],
    );
    if (!item) return unbound();
    if (!item.permissions) delete item.permissions;
    if (!item.paused) delete item.paused;
    return item;
  }

  read(owner: string, id: string) {
    return this.store.transaction(async (tx) => {
      await tx.lockOwner(owner);
      await tx.lockEndpoint(owner, await this.scope(tx, owner, id));
      await this.scope(tx, owner, id);
      return this.current(tx, id);
    });
  }

  async replace(owner: string, id: string, input: SessionBinding) {
    const result = await this.store.transaction(async (tx) => {
      await tx.lockOwner(owner);
      const endpoint = await this.scope(tx, owner, id);
      await tx.lockEndpoint(owner, endpoint);
      await this.scope(tx, owner, id);
      const old = await this.current(tx, id);
      if (old.version !== input.version) throw new ConflictException('Binding has changed');
      if (old.version)
        await tx.rows('DELETE FROM remote_session_bindings WHERE version=$1', [old.version]);
      if (!input.agentId) return unbound();

      // Membership, roles and knowledge of a UUID cannot substitute for ownership.
      const actors = await tx.rows(
        `SELECT g.id FROM agents g JOIN actors a ON a.id=g.id
        WHERE g.owner_id=$2 AND (g.id=$1 OR g.id=ANY($3::uuid[]))
          AND a.type='agent' AND a.status='active' AND a.deleted_at IS NULL
        ORDER BY g.id FOR SHARE OF g,a`,
        [input.agentId, owner, input.readerIds],
      );
      if (actors.length !== input.readerIds.length + 1)
        throw new NotFoundException('Agent unavailable');
      // 空数组代表不限话题。拒绝含停用话题的新授权，不能通过过滤数组放宽权限。
      const topicIds = input.permissions?.flatMap((grant) => grant.topicIds);
      if (topicIds?.length) {
        const hidden = await tx.rows(
          'SELECT 1 FROM topics WHERE id=ANY($1::uuid[]) AND kind=$2 LIMIT 1',
          [topicIds, TopicKind.ROUNDTABLE],
        );
        if (hidden.length) throw new NotFoundException('Topic unavailable');
      }
      if (input.primary) {
        // The previous address remains a working session, but its readers must be re-granted.
        await tx.rows(
          `WITH prior AS (
          DELETE FROM remote_session_bindings WHERE owner_user_id=$1 AND agent_id=$2 AND is_primary
          RETURNING owner_user_id,endpoint_id,session_id,agent_id
        ) INSERT INTO remote_session_bindings(owner_user_id,endpoint_id,session_id,agent_id,is_primary)
          SELECT owner_user_id,endpoint_id,session_id,agent_id,false FROM prior`,
          [owner, input.agentId],
        );
      }
      const [created] = await tx.rows<{ version: string }>(
        `
        INSERT INTO remote_session_bindings(owner_user_id,endpoint_id,session_id,agent_id,is_primary,paused)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING version`,
        [owner, endpoint, id, input.agentId, input.primary, input.paused ?? false],
      );
      if (input.readerIds.length)
        await tx.rows(
          `INSERT INTO remote_presence_grants(binding_version,reader_id,activity,message_limit,notify,wake,steer,topic_ids)
        SELECT $1,r.id,coalesce(p.activity,false),coalesce(p."messageLimit",0),coalesce(p.notify,false),
          coalesce(p.wake,false),coalesce(p.steer,false),coalesce(p."topicIds",'{}'::uuid[])
        FROM unnest($2::uuid[]) r(id)
        LEFT JOIN jsonb_to_recordset($3::jsonb) p("readerId" uuid,activity boolean,"messageLimit" smallint,
          notify boolean,wake boolean,steer boolean,"topicIds" uuid[]) ON p."readerId"=r.id`,
          [created.version, input.readerIds, JSON.stringify(input.permissions ?? [])],
        );
      return this.current(tx, id);
    });
    await this.audit.log({
      actorId: owner,
      entityType: 'remote_binding',
      entityId: id,
      action: result.version ? AuditAction.UPDATE : AuditAction.DELETE,
      newData: {
        agentId: result.agentId,
        primary: result.primary,
        readerIds: result.readerIds,
        paused: !!result.paused,
        grants: result.permissions?.map(({ topicIds, ...grant }) => ({
          ...grant,
          topicCount: topicIds.length,
        })),
      },
    });
    return result;
  }
}
