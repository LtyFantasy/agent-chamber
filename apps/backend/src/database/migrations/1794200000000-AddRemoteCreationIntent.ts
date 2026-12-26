/** AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.34
 * Persist the owner's choice across approval and claim. Pre-upgrade requests
 * have no consent to create a second device with the same display name.
 */
import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRemoteCreationIntent1794200000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      `ALTER TABLE remote_authorizations
         ADD COLUMN create_another boolean NOT NULL DEFAULT false,
         ADD CONSTRAINT chk_remote_create_another CHECK (
           NOT create_another OR (identity_key IS NOT NULL AND status IN ('approved','claimed') AND replacement_revision IS NULL)
         )`,
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    // Never downgrade a pending explicit choice into an unconditional approval.
    await runner.query(`
      LOCK TABLE remote_authorizations IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT FROM remote_authorizations
                   WHERE create_another AND status='approved' AND expires_at>clock_timestamp())
        THEN RAISE EXCEPTION 'Wait for outstanding device approvals to finish or expire.'; END IF;
      END $$;
      ALTER TABLE remote_authorizations DROP COLUMN create_another;
    `);
  }
}
