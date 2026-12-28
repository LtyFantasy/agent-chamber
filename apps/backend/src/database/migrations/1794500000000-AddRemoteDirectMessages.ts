/**
 * AGENT-CODE-HOOK | docs/database.md §12.5 · RH-35
 * 直发消息只保留回程和幂等记录。正文随待办投递，终态清空。与 Topic 共用一次投递和回执。
 */
import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRemoteDirectMessages1794500000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query("SET LOCAL lock_timeout = '5s'");
    await runner.query(`
      CREATE TABLE remote_direct_messages (
        id uuid PRIMARY KEY,
        sender_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        source_session_id uuid NOT NULL REFERENCES remote_sessions(id) ON DELETE CASCADE,
        source_scope uuid NOT NULL,
        source_lease uuid NOT NULL,
        source_runtime text NOT NULL,
        reply_to uuid REFERENCES remote_direct_messages(id) ON DELETE SET NULL,
        request_hash text NOT NULL,
        client_request_id varchar(64) NOT NULL,
        UNIQUE (sender_id,client_request_id)
      );
      CREATE INDEX idx_remote_direct_source ON remote_direct_messages(source_session_id);
      CREATE INDEX idx_remote_direct_reply ON remote_direct_messages(reply_to) WHERE reply_to IS NOT NULL;
      ALTER TABLE remote_topic_deliveries
        ALTER COLUMN message_id DROP NOT NULL,
        ADD COLUMN direct_message_id uuid UNIQUE REFERENCES remote_direct_messages(id) ON DELETE CASCADE,
        ADD COLUMN direct_payload text,
        ADD CONSTRAINT ck_remote_delivery_payload CHECK (
          (direct_payload IS NOT NULL) = (direct_message_id IS NOT NULL AND state IN ('waiting','claimed'))
        ),
        ADD CONSTRAINT ck_remote_delivery_one_message CHECK (num_nonnulls(message_id,direct_message_id)=1);
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query("SET LOCAL lock_timeout = '5s'");
    await runner.query(
      'LOCK TABLE remote_direct_messages, remote_topic_deliveries IN ACCESS EXCLUSIVE MODE',
    );
    const [used] = await runner.query('SELECT EXISTS(SELECT FROM remote_direct_messages) AS used');
    if (used.used) throw new Error('Cannot remove direct message routes while messages exist');
    await runner.query(`
      ALTER TABLE remote_topic_deliveries DROP CONSTRAINT ck_remote_delivery_one_message,
        DROP CONSTRAINT ck_remote_delivery_payload, DROP COLUMN direct_payload,
        DROP COLUMN direct_message_id, ALTER COLUMN message_id SET NOT NULL;
      DROP TABLE remote_direct_messages;
    `);
  }
}
