/**
 * Drop `cortex_tool_outputs_thread_idx`. No statement reads the kept outputs by their thread, and each write of an output
 * pays for the index.
 *
 * The `DROP INDEX` takes `ACCESS EXCLUSIVE` on `cortex_tool_outputs` until the commit of the migrator, and the migrator
 * runs in one transaction, thus `CONCURRENTLY` is not possible. The release of this migration has a downtime, thus no
 * write waits for the lock.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const dropTheThreadIndexOfTheToolOutputs: Migration = {
    async up(db) {
        await sql`DROP INDEX IF EXISTS cortex_tool_outputs_thread_idx`.execute(db);
    },
};
