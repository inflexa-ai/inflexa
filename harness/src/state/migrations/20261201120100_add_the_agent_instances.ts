/**
 * Add the agent instances of a thread. An instance is a child thread with the type of its kind and a key. It counts
 * its reports in its generation, with the turn and the reference of its last report, and it keeps its open question
 * until the parent answers it. A send that the strict
 * tree refuses lands in the dead letters, keyed by the thread that sent it, and the purge of an analysis removes the
 * rows of its threads.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const addTheAgentInstances: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_analysis_threads ADD COLUMN IF NOT EXISTS instance_key TEXT`.execute(db);
        await sql`ALTER TABLE cortex_analysis_threads ADD COLUMN IF NOT EXISTS instance_generation INTEGER NOT NULL DEFAULT 0`.execute(db);
        await sql`ALTER TABLE cortex_analysis_threads ADD COLUMN IF NOT EXISTS pending_ask_id TEXT`.execute(db);
        await sql`ALTER TABLE cortex_analysis_threads ADD COLUMN IF NOT EXISTS pending_ask_question TEXT`.execute(db);
        await sql`ALTER TABLE cortex_analysis_threads ADD COLUMN IF NOT EXISTS instance_last_report_turn TEXT`.execute(db);
        await sql`ALTER TABLE cortex_analysis_threads ADD COLUMN IF NOT EXISTS instance_last_report_ref TEXT`.execute(db);
        await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_cortex_analysis_threads_instance ON cortex_analysis_threads(parent_thread_id, thread_type, instance_key)
            WHERE instance_key IS NOT NULL`.execute(db);
        await sql`CREATE TABLE IF NOT EXISTS cortex_agent_dead_letters (
            id BIGSERIAL PRIMARY KEY,
            thread_id TEXT NOT NULL,
            handle TEXT NOT NULL,
            kind TEXT NOT NULL,
            reason TEXT NOT NULL,
            payload JSONB NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_agent_dead_letters_thread ON cortex_agent_dead_letters(thread_id)`.execute(db);
    },
};
