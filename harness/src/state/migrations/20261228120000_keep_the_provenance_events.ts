/**
 * A row of `cortex_prov_events` holds one provenance fact, from the act that made it until the log of the host has it,
 * and after that the memory of its name and of its number. It has no foreign key, because it stays when its analysis
 * goes.
 *
 * The state of a fact is in its columns, and the checks permit only these states: a fact with a content (`delta`) or a
 * gap (`gap`), and a sent fact (`appended_at`), which has its number and, if it is no gap, no content. The check of `gap`
 * is the rule of the log for a reason: the first reason of a row stays, thus one that the log refuses could never go out.
 *
 * `delta` is `text` and not `jsonb`, because `jsonb` changes a number and refuses U+0000, and the signed content must be
 * the one of the act.
 *
 * A sent row stays for ever, thus its size counts. The columns of a fixed length come first, thus no padding is between
 * them. The two texts of the keys have the collation `C`: the keys compare by bytes, and an upgrade of the locale library
 * of the server cannot corrupt them. The key of the numbers holds the rows with no number too, because the numbering finds
 * them there and not among the waiting rows, which can be many.
 *
 * The column `analysis_id` has no statistics. They are always older than a new analysis, and from them the planner expects
 * one row for it. It then reads each row of the analysis for each row that it numbers or marks.
 *
 * The migration makes a new table and reads no other table, thus it blocks no statement of the earlier release, and its
 * duration does not grow with the size of the database.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepTheProvenanceEvents: Migration = {
    async up(db) {
        await sql`CREATE TABLE IF NOT EXISTS cortex_prov_events (
            analysis_id UUID NOT NULL,
            seq BIGINT GENERATED ALWAYS AS IDENTITY,
            appended_at TIMESTAMPTZ,
            ord INTEGER CONSTRAINT cortex_prov_events_ord_check CHECK (ord >= 0),
            event_id TEXT COLLATE "C" NOT NULL,
            scope TEXT COLLATE "C" NOT NULL,
            delta TEXT,
            gap TEXT CONSTRAINT cortex_prov_events_gap_check CHECK (gap ~ '^[a-z]([a-z-]{0,62}[a-z])?$'),
            CONSTRAINT cortex_prov_events_pkey PRIMARY KEY (analysis_id, event_id),
            CONSTRAINT cortex_prov_events_ord_key UNIQUE (analysis_id, scope, ord),
            CONSTRAINT cortex_prov_events_state_check CHECK (
                CASE WHEN appended_at IS NULL THEN delta IS NOT NULL OR gap IS NOT NULL
                     ELSE ord IS NOT NULL AND (delta IS NULL OR gap IS NOT NULL)
                END
            )
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS cortex_prov_events_waiting_idx ON cortex_prov_events (analysis_id, seq)
            WHERE appended_at IS NULL`.execute(db);
        await sql`ALTER TABLE cortex_prov_events ALTER COLUMN analysis_id SET STATISTICS 0`.execute(db);
    },
};
