/** AGENT-CODE-HOOK | Remote Harness §3.2–4、§8.2、§12.15
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md
 * [关键不变量] 只在原生调用证实来源后向锁定的原绑定投递一次。帖子与回执、已读分别维护。
 */
import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Old grants stay presence-only. Nulling a binding is permanent even after re-binding. */
export class AddRemoteCollaboration1793800000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE remote_sessions ADD COLUMN activity jsonb;
      ALTER TABLE remote_session_bindings ADD COLUMN paused boolean NOT NULL DEFAULT false,
        ADD COLUMN bound_at timestamptz NOT NULL DEFAULT clock_timestamp();
      ALTER TABLE remote_presence_grants
        ADD COLUMN activity boolean NOT NULL DEFAULT false,
        ADD COLUMN message_limit smallint NOT NULL DEFAULT 0 CHECK(message_limit BETWEEN 0 AND 100),
        ADD COLUMN notify boolean NOT NULL DEFAULT false,
        ADD COLUMN wake boolean NOT NULL DEFAULT false,
        ADD COLUMN steer boolean NOT NULL DEFAULT false,
        ADD COLUMN topic_ids uuid[] NOT NULL DEFAULT '{}' CHECK(cardinality(topic_ids)<=10),
        ADD CONSTRAINT ck_remote_grant_delivery CHECK(notify OR NOT (wake OR steer));
      CREATE TABLE remote_post_origins (
        message_id uuid PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        proof uuid DEFAULT uuid_generate_v4(),
        binding_version uuid REFERENCES remote_session_bindings(version) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        verified_at timestamptz
      );
      CREATE INDEX idx_remote_post_binding ON remote_post_origins(binding_version);
      -- Exactly one recipient per post. The device fences by this same stable UUID.
      CREATE TABLE remote_topic_deliveries (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        message_id uuid NOT NULL UNIQUE REFERENCES remote_post_origins(message_id) ON DELETE CASCADE,
        recipient_id uuid REFERENCES agents(id) ON DELETE SET NULL,
        binding_version uuid REFERENCES remote_session_bindings(version) ON DELETE SET NULL,
        lease_id uuid, runtime_id text, expected_turn text, endpoint_id uuid,
        mode text NOT NULL CHECK(mode IN ('if_idle','when_idle','immediate')),
        state text NOT NULL CHECK(state IN ('pending_source','waiting','claimed','accepted','queued','applied','skipped','unknown','expired','failed')),
        reason text, delivery text,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL,
        dispatched_at timestamptz, unconfirmed_since timestamptz
      );
      CREATE INDEX idx_remote_delivery_binding ON remote_topic_deliveries(binding_version);
      CREATE INDEX idx_remote_delivery_wait ON remote_topic_deliveries(expires_at)
        WHERE state IN ('pending_source','waiting','claimed');
      CREATE INDEX idx_remote_delivery_rate ON remote_topic_deliveries(recipient_id,created_at);
    `);
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      'LOCK TABLE remote_post_origins,remote_presence_grants,remote_session_bindings IN ACCESS EXCLUSIVE MODE',
    );
    const [used] = await runner.query(`SELECT EXISTS (SELECT FROM remote_post_origins)
      OR EXISTS (SELECT FROM remote_presence_grants WHERE activity OR message_limit>0 OR notify OR cardinality(topic_ids)>0)
      OR EXISTS (SELECT FROM remote_session_bindings WHERE paused)
      OR EXISTS (SELECT FROM remote_sessions WHERE activity IS NOT NULL) AS used`);
    if (used.used) throw new Error('Preserve Remote collaboration decisions and receipts');
    await runner.query(`
      DROP TABLE remote_topic_deliveries,remote_post_origins;
      ALTER TABLE remote_presence_grants DROP COLUMN activity, DROP COLUMN message_limit,
        DROP COLUMN notify, DROP COLUMN wake, DROP COLUMN steer, DROP COLUMN topic_ids;
      ALTER TABLE remote_session_bindings DROP COLUMN paused,DROP COLUMN bound_at;
      ALTER TABLE remote_sessions DROP COLUMN activity;
    `);
  }
}
