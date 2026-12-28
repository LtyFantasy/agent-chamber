/** AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.42
 * Store the owner's choice until claim. Only change the default for future
 * inserts, never rewrite existing policies, project exceptions or versions.
 */
import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRemoteCollaborationDefaults1794600000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE remote_authorizations
        ADD COLUMN enable_collaboration boolean,
        ADD CONSTRAINT chk_remote_collaboration_choice CHECK (
          enable_collaboration IS NULL OR status IN ('approved','claimed')
        );
      ALTER TABLE remote_endpoints ALTER COLUMN collaboration SET DEFAULT
        '{"paused":false,"defaults":{"directory":true,"activity":true,"messageLimit":100,"wake":true,"steer":false},"projects":[]}'::jsonb;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    // Do not lose an explicit decision in the gap between approval and claim.
    await runner.query(`
      LOCK TABLE remote_authorizations IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT FROM remote_authorizations
                   WHERE enable_collaboration IS NOT NULL AND status='approved' AND expires_at>clock_timestamp())
        THEN RAISE EXCEPTION 'Wait for outstanding device approvals to finish or expire.'; END IF;
      END $$;
      ALTER TABLE remote_authorizations DROP COLUMN enable_collaboration;
      ALTER TABLE remote_endpoints ALTER COLUMN collaboration SET DEFAULT
        '{"paused":false,"defaults":{"directory":true,"activity":false,"messageLimit":0,"wake":false,"steer":false},"projects":[]}'::jsonb;
    `);
  }
}
