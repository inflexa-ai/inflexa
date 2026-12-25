/**
 * Drop `cortex_regulatory_chunks`, the chunks of the guidance documents of the FDA and the ICH. No tool and no agent
 * reads them. The indexes of the table go with it. There is no `down` and no copy of the rows. The documents are public.
 *
 * The `DROP TABLE` names `current_schema()`, because an unqualified name can resolve to the table of a later schema of the
 * `search_path`.
 *
 * The `DROP TABLE` takes `ACCESS EXCLUSIVE` on `cortex_regulatory_chunks` until the commit of the migrator. No foreign
 * key names the table, and it names none, thus the drop locks no other table. In a local measurement on an idle database
 * (Postgres 18.6, 50,000 chunks, 1,061 MB), the drop and its commit took less than 40 ms together, which is no claim for
 * a loaded database.
 *
 * A replica of an earlier release that still runs gets an error from each statement on the table, and only the code of
 * its corpus sends one. The drop waits for an open transaction of that code, and the migration fails if the wait passes
 * its lock timeout. An earlier release cannot start on this database, because its migrator does not know this migration.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const dropTheGuidanceCorpus: Migration = {
    async up(db) {
        await sql`DO $$
            BEGIN
                EXECUTE format('DROP TABLE IF EXISTS %I.cortex_regulatory_chunks', current_schema());
            END
            $$`.execute(db);
    },
};
