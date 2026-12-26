/** AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.37
 * Only the last owner-visible update observation belongs to an endpoint.
 * Existing and legacy devices have no observation. No default or data rewrite.
 */
import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddConnectorUpdateReport1794300000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`ALTER TABLE remote_endpoints ADD COLUMN connector_update jsonb
      CONSTRAINT chk_remote_connector_update CHECK (jsonb_typeof(connector_update) = 'object')`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE remote_endpoints DROP COLUMN connector_update');
  }
}
