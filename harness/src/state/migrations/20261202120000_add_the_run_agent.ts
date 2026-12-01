/**
 * Add the run agent of a run and the decisions of a run. The run agent is a thread of the type `run` with the id of its
 * run, and its steps are child threads of the type `step`. The run agent thread keeps the outcome that it sent to its
 * run, thus a later turn does not send a second one. The open ask of a run agent keeps its options, its fallback,
 * and the suggestion of a chat in `pending_ask_detail`. A decision row is keyed by the tool call that made it, thus a
 * replay of the call writes no second row. The table carries no analysis column: a row reaches its analysis through
 * its run, and the purge of an analysis removes the rows of its runs.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const addTheRunAgent: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_analysis_threads ADD COLUMN IF NOT EXISTS run_id TEXT`.execute(db);
        await sql`ALTER TABLE cortex_analysis_threads ADD COLUMN IF NOT EXISTS run_outcome TEXT`.execute(db);
        await sql`ALTER TABLE cortex_analysis_threads ADD COLUMN IF NOT EXISTS pending_ask_detail JSONB`.execute(db);
        await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_cortex_analysis_threads_run ON cortex_analysis_threads(run_id) WHERE thread_type = 'run'`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_analysis_threads_run_handle ON cortex_analysis_threads(analysis_id, instance_key)
            WHERE thread_type = 'run'`.execute(db);
        await sql`CREATE TABLE IF NOT EXISTS cortex_run_decisions (
            seq BIGSERIAL PRIMARY KEY,
            run_id TEXT NOT NULL,
            call_key TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL,
            step_id TEXT,
            actor TEXT NOT NULL,
            latitude TEXT NOT NULL CHECK (latitude IN ('fixed', 'adapt')),
            detail JSONB NOT NULL,
            at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_run_decisions_run ON cortex_run_decisions(run_id, seq)`.execute(db);
    },
};
