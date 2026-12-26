/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 增量建会话投影、事件去重窗口、审批和命令表。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §2、§5、§6、§12.4
 * [关键不变量] 控制的用户、端点与会话由复合外键共同约束；不重写旧业务表。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRemoteSessions1793200000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE remote_sessions (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        endpoint_id uuid NOT NULL,
        installation_id text NOT NULL,
        native_id text NOT NULL,
        workspace_id text NOT NULL,
        runtime_id text NOT NULL,
        lease_id uuid NOT NULL,
        title text NOT NULL,
        phase text NOT NULL,
        turn_id text,
        capabilities jsonb NOT NULL,
        incomplete boolean NOT NULL,
        updated_at timestamptz NOT NULL,
        cleared_at timestamptz,
        CONSTRAINT fk_remote_sessions_endpoint FOREIGN KEY(endpoint_id) REFERENCES remote_endpoints(id)
      );
      CREATE UNIQUE INDEX uq_remote_sessions_native ON remote_sessions(endpoint_id,installation_id,native_id);
      CREATE UNIQUE INDEX uq_remote_sessions_endpoint ON remote_sessions(endpoint_id,id);
      CREATE INDEX idx_remote_sessions_activity ON remote_sessions(endpoint_id,updated_at,id) WHERE cleared_at IS NULL;

      CREATE TABLE remote_turns (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        session_id uuid NOT NULL,
        runtime_id text NOT NULL,
        turn_id text NOT NULL,
        phase text NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT fk_remote_turns_session FOREIGN KEY(session_id) REFERENCES remote_sessions(id)
      );
      CREATE UNIQUE INDEX uq_remote_turns_native ON remote_turns(session_id,runtime_id,turn_id);

      CREATE TABLE remote_messages (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        session_id uuid NOT NULL,
        message_id text NOT NULL,
        sent_at timestamptz NOT NULL,
        first_seq bigint NOT NULL,
        frame_offset smallint NOT NULL,
        message jsonb NOT NULL,
        CONSTRAINT fk_remote_messages_session FOREIGN KEY(session_id) REFERENCES remote_sessions(id)
      );
      CREATE UNIQUE INDEX uq_remote_messages_native ON remote_messages(session_id,message_id);
      CREATE INDEX idx_remote_messages_history ON remote_messages(session_id,sent_at,first_seq,frame_offset);

      CREATE TABLE remote_session_events (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        endpoint_id uuid NOT NULL,
        stream_id uuid NOT NULL,
        seq bigint NOT NULL,
        digest varchar(64) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT fk_remote_events_endpoint FOREIGN KEY(endpoint_id) REFERENCES remote_endpoints(id)
      );
      CREATE UNIQUE INDEX uq_remote_events_position ON remote_session_events(endpoint_id,seq);

      CREATE TABLE remote_commands (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        owner_user_id uuid NOT NULL,
        endpoint_id uuid NOT NULL,
        command_id uuid NOT NULL,
        session_id uuid,
        lease_id uuid NOT NULL,
        kind text NOT NULL,
        digest varchar(64) NOT NULL,
        creation_target jsonb,
        state text NOT NULL,
        result jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        CONSTRAINT fk_remote_commands_owner FOREIGN KEY(owner_user_id,endpoint_id)
          REFERENCES remote_endpoints(owner_user_id,id),
        CONSTRAINT fk_remote_commands_session FOREIGN KEY(endpoint_id,session_id)
          REFERENCES remote_sessions(endpoint_id,id),
        CONSTRAINT chk_remote_command_target CHECK (kind='create' OR session_id IS NOT NULL),
        CONSTRAINT chk_remote_command_state CHECK (state IN ('pending','accepted','applied','queued','rejected','unknown'))
      );
      CREATE UNIQUE INDEX uq_remote_commands_owner ON remote_commands(owner_user_id,command_id);
      CREATE INDEX idx_remote_commands_session ON remote_commands(endpoint_id,session_id);

      CREATE TABLE remote_approvals (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        session_id uuid NOT NULL,
        runtime_id text NOT NULL,
        turn_id text NOT NULL,
        request_id text NOT NULL,
        request jsonb NOT NULL,
        command_id uuid,
        closed_at timestamptz,
        CONSTRAINT fk_remote_approvals_session FOREIGN KEY(session_id) REFERENCES remote_sessions(id)
      );
      CREATE UNIQUE INDEX uq_remote_approvals_native ON remote_approvals(session_id,runtime_id,turn_id,request_id);
      CREATE INDEX idx_remote_approvals_pending ON remote_approvals(session_id) WHERE closed_at IS NULL;
    `);
  }

  /** Never destroy user history on a code rollback. */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      LOCK TABLE remote_sessions, remote_commands, remote_session_events IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT FROM remote_sessions) OR EXISTS (SELECT FROM remote_commands)
          OR EXISTS (SELECT FROM remote_session_events)
        THEN RAISE EXCEPTION 'Remote history exists. Preserve tables on application rollback.'; END IF;
      END $$;
      DROP TABLE remote_approvals, remote_commands, remote_session_events, remote_messages, remote_turns, remote_sessions;
    `);
  }
}
