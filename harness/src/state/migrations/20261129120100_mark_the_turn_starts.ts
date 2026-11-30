/**
 * Keep the origin of each turn-start row in a column beside its envelope. The boundary reads find the first marked
 * row of a thread through the partial index, thus the fallback for an older thread costs one index probe and no read
 * of an envelope.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const markTheTurnStarts: Migration = {
    async up(db) {
        await sql`ALTER TABLE messages ADD COLUMN IF NOT EXISTS turn_origin TEXT`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_messages_turn_starts ON messages(thread_id, seq) WHERE turn_origin IS NOT NULL`.execute(db);
        await sql`ALTER TABLE cortex_thread_turns ADD COLUMN IF NOT EXISTS origin TEXT`.execute(db);
    },
};
