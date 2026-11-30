/**
 * Keep the id of the turn workflow on its turn record, thus a reader of a thread maps a record to the stream of its
 * turn. A record of a turn stored before this column has no id.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const nameTheTurnOfATurnRecord: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_thread_turns ADD COLUMN IF NOT EXISTS turn_id TEXT`.execute(db);
    },
};
