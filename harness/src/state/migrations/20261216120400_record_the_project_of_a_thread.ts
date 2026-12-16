/**
 * Record the project of a thread: the project of the scope of the last turn that a person opened, or of the parent
 * that started an instance thread. A turn that no person opens, for example a wake turn, builds its scope from it. A
 * thread of an earlier release keeps NULL until a person opens a turn of it.
 *
 * The `ALTER TABLE` takes `ACCESS EXCLUSIVE` on the threads until the commit of the migrator transaction, and it is a
 * change of the catalog that reads no row: a nullable column with no default, and a check that is `NOT VALID`. Each
 * stored row holds NULL, thus it satisfies the check.
 *
 * Each statement can run again on a database that has its result, because a test runs each migration again.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const recordTheProjectOfAThread: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_analysis_threads ADD COLUMN IF NOT EXISTS project_id TEXT`.execute(db);
        await sql`DO $$
            BEGIN
                IF NOT EXISTS (SELECT FROM pg_constraint
                                WHERE conrelid = 'cortex_analysis_threads'::regclass AND conname = 'cortex_analysis_threads_project_id_check') THEN
                    ALTER TABLE cortex_analysis_threads ADD CONSTRAINT cortex_analysis_threads_project_id_check
                        CHECK (project_id ~ '^[A-Za-z0-9_.-]+$' AND project_id NOT IN ('.', '..')) NOT VALID;
                END IF;
            END
            $$`.execute(db);
    },
};
