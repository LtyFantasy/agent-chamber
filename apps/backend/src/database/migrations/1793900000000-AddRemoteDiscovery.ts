/** AGENT-CODE-HOOK | Remote Harness §12.18
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md
 * [关键不变量] 旧配对不扩大权限。已启用的设备保留策略和最初的批准快照，不能静默回退。
 */
import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRemoteDiscovery1793900000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    // No backfill. Only a new owner approval or a capable Connector hello creates a policy.
    await runner.query(`
      ALTER TABLE remote_authorizations ADD COLUMN discovery jsonb;
      ALTER TABLE remote_endpoints ADD COLUMN discovery jsonb;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      LOCK TABLE remote_authorizations, remote_endpoints IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT FROM remote_authorizations WHERE discovery IS NOT NULL)
          OR EXISTS (SELECT FROM remote_endpoints WHERE discovery IS NOT NULL)
        THEN RAISE EXCEPTION 'Remote discovery policies exist'; END IF;
      END $$;
      ALTER TABLE remote_endpoints DROP COLUMN discovery;
      ALTER TABLE remote_authorizations DROP COLUMN discovery;
    `);
  }
}
