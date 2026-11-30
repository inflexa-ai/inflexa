/**
 * Give each change of an inbox item and of a background call a value of one sequence, thus a reader of a thread
 * continues after the last change that it gave. The index on the thread and the value serves that read. An item that a
 * stop returned to the inbox keeps the time of the return, and a withdrawn item keeps the cause of its withdraw.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const orderTheEventsOfAThread: Migration = {
    async up(db) {
        await sql`CREATE SEQUENCE IF NOT EXISTS cortex_thread_event_seq`.execute(db);
        await sql`ALTER TABLE cortex_inbox_items ADD COLUMN IF NOT EXISTS updated_seq BIGINT NOT NULL DEFAULT nextval('cortex_thread_event_seq')`.execute(db);
        await sql`ALTER TABLE cortex_background_calls ADD COLUMN IF NOT EXISTS updated_seq BIGINT NOT NULL DEFAULT nextval('cortex_thread_event_seq')`.execute(
            db,
        );
        await sql`ALTER TABLE cortex_inbox_items ADD COLUMN IF NOT EXISTS returned_at TIMESTAMPTZ`.execute(db);
        await sql`ALTER TABLE cortex_inbox_items ADD COLUMN IF NOT EXISTS withdrawn_cause TEXT`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_inbox_items_events ON cortex_inbox_items(thread_id, updated_seq)`.execute(db);
        // The attention of a thread reads the paused work of the thread.
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_paused_work_thread ON cortex_paused_work(thread_id) WHERE thread_id IS NOT NULL`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_background_calls_events ON cortex_background_calls(thread_id, updated_seq)`.execute(db);
    },
};
