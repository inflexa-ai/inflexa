/**
 * Make each row of `cortex_sandbox_leases` one lease of the object `sandboxlease`: the row has one id for the life of
 * the lease, and the name of its current machine. The last part of the id is random, thus no column holds a salt for
 * the exec ids.
 *
 * The release of this migration has a downtime. Each stored row becomes `released` with no machine, and it keeps its
 * id: a machine of an earlier lease has that id in its label, and the sweep of the reconciler removes it.
 *
 * The first statement, `DROP INDEX`, takes `ACCESS EXCLUSIVE` on the table, and the lock stays until the commit of the
 * migrator transaction. The update writes each row, and each new check reads each row, thus the duration grows with the
 * count of the rows.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const guardTheLeasesWithAnObject: Migration = {
    async up(db) {
        await sql`DROP INDEX idx_cortex_sandbox_leases_index_root`.execute(db);
        await sql`UPDATE cortex_sandbox_leases SET state = 'released', machine = NULL, last_used_at = now()`.execute(db);
        await sql`ALTER TABLE cortex_sandbox_leases RENAME COLUMN lease_workflow_id TO lease_id`.execute(db);
        await sql`ALTER TABLE cortex_sandbox_leases
            ADD COLUMN sandbox_id TEXT,
            DROP COLUMN generation,
            DROP COLUMN machine_generation,
            DROP COLUMN granted_at,
            DROP COLUMN release_reason,
            DROP COLUMN released_at,
            DROP COLUMN exec_salt,
            ALTER COLUMN last_used_at SET DEFAULT now(),
            ALTER COLUMN last_used_at SET NOT NULL,
            ADD CONSTRAINT cortex_sandbox_leases_state_check CHECK (state IN ('requested', 'granted', 'idle', 'released')),
            ADD CONSTRAINT cortex_sandbox_leases_grant_check CHECK (state <> 'granted' OR granted IS NOT NULL),
            ADD CONSTRAINT cortex_sandbox_leases_machine_check CHECK (
                machine IS NULL OR (state = 'granted' AND sandbox_id IS NOT NULL AND machine->>'sandboxId' IS NOT DISTINCT FROM sandbox_id)
            )`.execute(db);
    },
};
