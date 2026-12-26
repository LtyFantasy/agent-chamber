/** AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.34
 * Existing credentials keep working. Identity enrollment is opt-in, and an
 * approved replacement occupies endpoint_id so an older claim cannot create a duplicate.
 */
import type { MigrationInterface, QueryRunner } from 'typeorm';

const state = (replacement: boolean) => `
  ADD CONSTRAINT chk_remote_authorization_state CHECK (
    ((status='pending' AND owner_user_id IS NULL)
      OR (status IN ('approved','denied','claimed') AND owner_user_id IS NOT NULL))
    AND (approval_id IS NOT NULL) = (status IN ('approved','claimed'))
    AND (endpoint_id IS NOT NULL) = (status='claimed'${replacement ? " OR (status='approved' AND replacement_revision IS NOT NULL)" : ''})
    AND (NOT confirm_on_device OR approval_id IS NOT NULL)
  )`;

export class AddRemoteDeviceIdentity1794100000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE remote_endpoints ADD COLUMN identity_key varchar(43);
      CREATE UNIQUE INDEX uq_remote_owner_identity ON remote_endpoints(owner_user_id,identity_key)
        WHERE identity_key IS NOT NULL AND revoked_at IS NULL;
      ALTER TABLE remote_authorizations
        ADD COLUMN identity_key varchar(43),
        ADD COLUMN replacement_revision varchar(64),
        ADD CONSTRAINT chk_remote_replacement CHECK (replacement_revision IS NULL OR
          (identity_key IS NOT NULL AND status IN ('approved','claimed') AND endpoint_id IS NOT NULL)),
        DROP CONSTRAINT chk_remote_authorization_state, ${state(true)};
      -- Only previously visible workspaces receive an owner-readable archive label.
      ALTER TABLE remote_sessions ADD COLUMN retired boolean NOT NULL DEFAULT false,
        ADD COLUMN archived_workspace jsonb,
        ADD CONSTRAINT chk_remote_archive CHECK (archived_workspace IS NULL OR retired);
      ALTER TABLE remote_commands ADD COLUMN retired boolean NOT NULL DEFAULT false;
      CREATE TABLE remote_retired_installations (
        endpoint_id uuid NOT NULL REFERENCES remote_endpoints(id) ON DELETE CASCADE,
        installation_id text NOT NULL,
        PRIMARY KEY (endpoint_id,installation_id)
      );
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      LOCK TABLE remote_endpoints,remote_authorizations,remote_sessions,remote_commands,
        remote_retired_installations IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT FROM remote_endpoints WHERE identity_key IS NOT NULL)
          OR EXISTS (SELECT FROM remote_authorizations WHERE identity_key IS NOT NULL)
          OR EXISTS (SELECT FROM remote_sessions WHERE retired)
          OR EXISTS (SELECT FROM remote_commands WHERE retired)
          OR EXISTS (SELECT FROM remote_retired_installations)
        THEN RAISE EXCEPTION 'Keep the device identity ledger on application rollback.'; END IF;
      END $$;
      DROP TABLE remote_retired_installations;
      ALTER TABLE remote_commands DROP COLUMN retired;
      ALTER TABLE remote_sessions DROP COLUMN archived_workspace, DROP COLUMN retired;
      ALTER TABLE remote_authorizations DROP CONSTRAINT chk_remote_authorization_state,
        DROP COLUMN replacement_revision, DROP COLUMN identity_key, ${state(false)};
      ALTER TABLE remote_endpoints DROP COLUMN identity_key;
    `);
  }
}
