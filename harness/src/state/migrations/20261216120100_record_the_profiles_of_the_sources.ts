/**
 * Record the data profile of each source: one row for each source, keyed by the source, apart from the profile of an
 * analysis in `cortex_analysis_state`, because each reader of that table keys on an analysis.
 *
 * The checks keep the invariants of the lifecycle: a `running` row names its workflow and its start, and a `completed`
 * row has its completion time. A source id obeys the rule of a safe id, and it is not the id `project`, because an
 * embedder writes source ids with no `Scope` that the harness checks.
 *
 * The table is new, thus its index locks nothing that a host writes. The partial index holds only the `running` rows,
 * thus the orphan reconcile of each source reads those rows and no other.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const recordTheProfilesOfTheSources: Migration = {
    async up(db) {
        await sql`CREATE TABLE IF NOT EXISTS cortex_source_profiles (
            source_id TEXT PRIMARY KEY
                CONSTRAINT cortex_source_profiles_source_id_check
                CHECK (source_id ~ '^[A-Za-z0-9_.-]+$' AND source_id NOT IN ('.', '..', 'project')),
            status TEXT NOT NULL
                CONSTRAINT cortex_source_profiles_status_check
                CHECK (status IN ('pending', 'running', 'completed', 'failed')),
            error TEXT,
            started_at TIMESTAMPTZ,
            completed_at TIMESTAMPTZ,
            result JSONB,
            workflow_id TEXT,
            requested BOOLEAN NOT NULL DEFAULT false,
            CONSTRAINT cortex_source_profiles_running_check
                CHECK (status <> 'running' OR (started_at IS NOT NULL AND workflow_id IS NOT NULL)),
            CONSTRAINT cortex_source_profiles_completed_check
                CHECK (status <> 'completed' OR completed_at IS NOT NULL)
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_source_profiles_running ON cortex_source_profiles(source_id) WHERE status = 'running'`.execute(db);
    },
};
