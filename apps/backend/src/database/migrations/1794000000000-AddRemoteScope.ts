/** AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.30
 * Scoped addresses are independent of the nullable RH-17 binding FKs. Once
 * retired, neither a membership change nor a re-grant can resurrect an address.
 */
import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRemoteScope1794000000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE remote_endpoints
        ADD COLUMN collaboration jsonb NOT NULL DEFAULT
          '{"paused":false,"defaults":{"directory":true,"activity":false,"messageLimit":0,"wake":false,"steer":false},"projects":[]}'::jsonb,
        ADD COLUMN collaboration_version uuid NOT NULL DEFAULT uuid_generate_v4();
      ALTER TABLE remote_sessions
        ADD COLUMN directory jsonb,
        ADD COLUMN synced_at timestamptz,
        ADD COLUMN last_activity_at timestamptz,
        ADD COLUMN scope_version uuid NOT NULL DEFAULT uuid_generate_v4(),
        ADD COLUMN scope_since timestamptz NOT NULL DEFAULT clock_timestamp(),
        ADD COLUMN scope_blocked boolean NOT NULL DEFAULT false;
      CREATE INDEX idx_remote_directory_activity ON remote_sessions(endpoint_id,last_activity_at DESC NULLS LAST,id)
        WHERE cleared_at IS NULL AND NOT scope_blocked;
      -- Also catches FK cascades and primary-address replacement. Binding and
      -- unbinding are both scope boundaries even if a client misses the change.
      CREATE FUNCTION rotate_remote_session_scope() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          UPDATE remote_sessions SET scope_version=uuid_generate_v4(),scope_since=clock_timestamp()
            WHERE id=CASE WHEN TG_OP='DELETE' THEN OLD.session_id ELSE NEW.session_id END;
          RETURN NULL;
        END;
      $$;
      CREATE TRIGGER rotate_remote_scope AFTER INSERT OR DELETE ON remote_session_bindings
        FOR EACH ROW EXECUTE FUNCTION rotate_remote_session_scope();
      ALTER TABLE remote_post_origins
        ADD COLUMN source_session_id uuid REFERENCES remote_sessions(id) ON DELETE SET NULL,
        ADD COLUMN source_scope uuid,
        ADD COLUMN source_lease uuid,
        ADD COLUMN source_runtime text;
      ALTER TABLE remote_topic_deliveries
        ADD COLUMN explicit_target boolean NOT NULL DEFAULT false,
        ADD COLUMN target_session_id uuid REFERENCES remote_sessions(id) ON DELETE SET NULL,
        ADD COLUMN target_scope uuid,
        ADD COLUMN target_owner_id uuid REFERENCES actors(id) ON DELETE SET NULL;
      CREATE INDEX idx_remote_delivery_owner ON remote_topic_deliveries(target_owner_id,dispatched_at)
        WHERE target_owner_id IS NOT NULL;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      'LOCK TABLE remote_endpoints,remote_sessions,remote_post_origins,remote_topic_deliveries IN ACCESS EXCLUSIVE MODE',
    );
    const [row] = await runner.query(`
      SELECT EXISTS (SELECT FROM remote_post_origins WHERE source_session_id IS NOT NULL)
        OR EXISTS (SELECT FROM remote_topic_deliveries WHERE target_session_id IS NOT NULL)
        OR EXISTS (SELECT FROM remote_sessions WHERE scope_blocked OR directory IS NOT NULL)
        OR EXISTS (SELECT FROM remote_endpoints WHERE collaboration <>
          '{"paused":false,"defaults":{"directory":true,"activity":false,"messageLimit":0,"wake":false,"steer":false},"projects":[]}'::jsonb) AS used`);
    if (row.used) throw new Error('Preserve Remote scope settings and delivery records');
    await runner.query(`
      DROP TRIGGER rotate_remote_scope ON remote_session_bindings;
      DROP FUNCTION rotate_remote_session_scope();
      ALTER TABLE remote_topic_deliveries DROP COLUMN explicit_target, DROP COLUMN target_session_id, DROP COLUMN target_scope, DROP COLUMN target_owner_id;
      ALTER TABLE remote_post_origins DROP COLUMN source_session_id, DROP COLUMN source_scope, DROP COLUMN source_lease, DROP COLUMN source_runtime;
      ALTER TABLE remote_sessions DROP COLUMN directory, DROP COLUMN synced_at, DROP COLUMN last_activity_at,
        DROP COLUMN scope_version, DROP COLUMN scope_since, DROP COLUMN scope_blocked;
      ALTER TABLE remote_endpoints DROP COLUMN collaboration, DROP COLUMN collaboration_version;
    `);
  }
}
