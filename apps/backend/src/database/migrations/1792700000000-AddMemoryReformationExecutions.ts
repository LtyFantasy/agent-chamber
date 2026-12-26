/** Explicit reformation: additive durable operation and append-only weak telemetry association.
 * Authority: DocSpace docs/spec.md §3.2.32 / docs/api-definition.md §19.12.
 */
import { MigrationInterface, QueryRunner } from 'typeorm';

/** No historic proofs are fabricated or backfilled. */
export class AddMemoryReformationExecutions1792700000000 implements MigrationInterface {
  /** Monotonic migration-chain identity. */
  name = 'AddMemoryReformationExecutions1792700000000';
  /** Expand schema; bounded locks prevent a migration queue from blocking production indefinitely. */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`SET LOCAL lock_timeout = '5s'`);
    await runner.query(`ALTER TABLE memory_nominations ADD COLUMN admission_proof jsonb`);
    await runner.query(
      `ALTER TABLE memory_formation_events ADD COLUMN execution_id uuid, ADD COLUMN action_kind varchar(32)`,
    );
    await runner.query(`CREATE TABLE memory_reformation_executions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL, canonical_ledger_id uuid NOT NULL,
      engine_namespace varchar(512) NOT NULL, workspace_id varchar(128) NOT NULL, actor_id varchar(128) NOT NULL,
      scope varchar(32) NOT NULL, canonical_parent_id varchar(128) NOT NULL, operation_key varchar(128) NOT NULL,
      credential_ref varchar(128) NOT NULL, confirmed_by uuid NOT NULL, confirmed_at timestamptz NOT NULL,
      memory_namespace_id varchar(128) NOT NULL, phase varchar(32) NOT NULL, version int NOT NULL DEFAULT 0,
      parent_snapshot jsonb NOT NULL, source_digest varchar(64) NOT NULL, admission_proof jsonb NOT NULL,
      parent_event_id uuid, child_nomination_id varchar(128), child_job_id varchar(128), child_snapshot jsonb,
      accepted_event_id uuid, latest_attempt_event_id uuid, latest_attempt jsonb, created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_memory_reformation_child_not_parent CHECK (child_nomination_id IS NULL OR child_nomination_id <> canonical_parent_id)
    )`);
    await runner.query(`CREATE UNIQUE INDEX uq_memory_reformation_parent ON memory_reformation_executions
      (engine_namespace, workspace_id, actor_id, scope, canonical_parent_id)`);
    await runner.query(
      `CREATE UNIQUE INDEX uq_memory_reformation_key ON memory_reformation_executions (operation_key)`,
    );
    await runner.query(`CREATE UNIQUE INDEX uq_memory_reformation_child ON memory_reformation_executions
      (engine_namespace, child_nomination_id) WHERE child_nomination_id IS NOT NULL`);
    // Database-level guard complements CAS: parent/key identity and an accepted child cannot drift.
    await runner.query(`CREATE FUNCTION guard_memory_reformation_identity() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF ROW(NEW.project_id, NEW.canonical_ledger_id, NEW.engine_namespace, NEW.workspace_id, NEW.actor_id, NEW.scope,
          NEW.canonical_parent_id, NEW.operation_key, NEW.parent_snapshot, NEW.source_digest, NEW.admission_proof,
          NEW.confirmed_by, NEW.confirmed_at, NEW.parent_event_id, NEW.memory_namespace_id)
        IS DISTINCT FROM ROW(OLD.project_id, OLD.canonical_ledger_id, OLD.engine_namespace, OLD.workspace_id, OLD.actor_id, OLD.scope,
          OLD.canonical_parent_id, OLD.operation_key, OLD.parent_snapshot, OLD.source_digest, OLD.admission_proof,
          OLD.confirmed_by, OLD.confirmed_at, OLD.parent_event_id, OLD.memory_namespace_id)
        OR (OLD.child_nomination_id IS NOT NULL AND NEW.child_nomination_id IS DISTINCT FROM OLD.child_nomination_id)
        OR (OLD.child_job_id IS NOT NULL AND NEW.child_job_id IS DISTINCT FROM OLD.child_job_id)
      THEN RAISE EXCEPTION 'immutable reformation execution identity' USING ERRCODE = '23514'; END IF;
      RETURN NEW; END $$`);
    await runner.query(`CREATE TRIGGER guard_memory_reformation_identity BEFORE UPDATE ON memory_reformation_executions
      FOR EACH ROW EXECUTE FUNCTION guard_memory_reformation_identity()`);
  }
  /** Rollback is allowed only before durable operations or their telemetry exist. */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`SET LOCAL lock_timeout = '5s'`);
    await runner.query(
      `LOCK TABLE memory_reformation_executions, memory_formation_events, memory_nominations IN ACCESS EXCLUSIVE MODE`,
    );
    await runner.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM memory_reformation_executions)
      OR EXISTS (SELECT 1 FROM memory_formation_events WHERE execution_id IS NOT NULL)
      OR EXISTS (SELECT 1 FROM memory_nominations WHERE admission_proof IS NOT NULL)
      THEN RAISE EXCEPTION 'reformation history exists; refusing destructive down'; END IF; END $$`);
    await runner.query(`DROP TABLE memory_reformation_executions`);
    await runner.query(`DROP FUNCTION guard_memory_reformation_identity()`);
    await runner.query(
      `ALTER TABLE memory_formation_events DROP COLUMN execution_id, DROP COLUMN action_kind`,
    );
    await runner.query(`ALTER TABLE memory_nominations DROP COLUMN admission_proof`);
  }
}
