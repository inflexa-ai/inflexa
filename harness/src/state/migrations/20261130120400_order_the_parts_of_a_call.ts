/**
 * Give each part of a promoted call its thread and a value of the event sequence of the thread, thus a reader of the
 * thread gives the parts in order with the items and the calls. The index on the thread and the value serves that read.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const orderThePartsOfACall: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_call_parts ADD COLUMN IF NOT EXISTS thread_id TEXT`.execute(db);
        await sql`ALTER TABLE cortex_call_parts ADD COLUMN IF NOT EXISTS updated_seq BIGINT NOT NULL DEFAULT nextval('cortex_thread_event_seq')`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_call_parts_events ON cortex_call_parts(thread_id, updated_seq) WHERE thread_id IS NOT NULL`.execute(db);
    },
};
