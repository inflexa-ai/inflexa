/**
 * Index the files of the projects in one table: one row for each file that an analysis made or a profile annotated,
 * for each summary and synthesis, and for each pattern of a profile. Each row has one owner: an analysis, with the
 * project of the scope that wrote it, or a source, with no project, because a source profile belongs to no project.
 *
 * The natural key of a row is its owner, its type, and its entry: the path relative to the root of the owner for a
 * file, and the key of the pattern for a pattern. Two partial unique indexes give it, one for each kind of owner. The
 * partial index on the project serves the search of the rows of the other analyses of a project.
 *
 * The embedding has no fixed width, because the width is a fact of the provider that wrote the row, and the search
 * drops each row of another width. A fixed width is necessary only for an approximate index, and the search ranks the
 * rows of one project with no such index. The rank reads the embedding of each row of the reach. Thus the vector stays in
 * the row (`MAIN`), and the row moves no column out until it passes the size of a page (`toast_tuple_target`). A vector
 * of 1536 dimensions then costs one page read and no TOAST read, and a vector wider than a page still moves out.
 *
 * An entry obeys the path rule of a staged file: relative, with no empty, `.`, or `..` segment, at most 1024 bytes,
 * and no control character, line or paragraph separator, bidi format character, byte order mark, or backslash. A hit
 * gives the entry to an agent, and the unique key holds it, thus the bound keeps each key below the limit of a B-tree
 * entry. Each id column obeys the rule of a safe id, and an analysis id and a source id are not the id `project`.
 *
 * The table is new, thus its indexes lock nothing that a host writes. Each statement can run again on a database that
 * has its result, because a test runs each migration again.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

const REFUSED_CHARACTERS = String.raw`[\u0001-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff\\]`;

const BAD_SEGMENT = String.raw`(^|/)(\.{1,2})?(/|$)`;

const SAFE_ID = "~ '^[A-Za-z0-9_.-]+$'";

export const indexTheFilesOfTheProjects: Migration = {
    async up(db) {
        await sql
            .raw(
                `CREATE TABLE IF NOT EXISTS cortex_file_index (
                    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                    project_id TEXT
                        CONSTRAINT cortex_file_index_project_id_check
                        CHECK (project_id ${SAFE_ID} AND project_id NOT IN ('.', '..')),
                    analysis_id TEXT
                        CONSTRAINT cortex_file_index_analysis_id_check
                        CHECK (analysis_id ${SAFE_ID} AND analysis_id NOT IN ('.', '..', 'project')),
                    source_id TEXT
                        CONSTRAINT cortex_file_index_source_id_check
                        CHECK (source_id ${SAFE_ID} AND source_id NOT IN ('.', '..', 'project')),
                    type TEXT NOT NULL
                        CONSTRAINT cortex_file_index_type_check
                        CHECK (type IN ('output', 'summary', 'synthesis', 'input', 'input-group', 'input-dimension', 'input-kind')),
                    entry TEXT COLLATE "C" NOT NULL
                        CONSTRAINT cortex_file_index_entry_check
                        CHECK (octet_length(entry) <= 1024 AND entry !~ '${BAD_SEGMENT}' AND entry !~ '${REFUSED_CHARACTERS}'),
                    owner_kind TEXT
                        CONSTRAINT cortex_file_index_owner_kind_check
                        CHECK (owner_kind IN ('run', 'thread', 'analysis')),
                    run_id TEXT
                        CONSTRAINT cortex_file_index_run_id_check
                        CHECK (run_id ${SAFE_ID} AND run_id NOT IN ('.', '..')),
                    step_id TEXT
                        CONSTRAINT cortex_file_index_step_id_check
                        CHECK (step_id ${SAFE_ID} AND step_id NOT IN ('.', '..')),
                    step_title TEXT,
                    bundle TEXT,
                    bundle_title TEXT,
                    tier TEXT
                        CONSTRAINT cortex_file_index_tier_check
                        CHECK (tier IN ('headline', 'supporting', 'raw')),
                    description TEXT NOT NULL DEFAULT '',
                    data_type TEXT,
                    format TEXT,
                    size_bytes BIGINT
                        CONSTRAINT cortex_file_index_size_check
                        CHECK (size_bytes >= 0),
                    columns TEXT[],
                    details JSONB
                        CONSTRAINT cortex_file_index_details_check
                        CHECK (jsonb_typeof(details) = 'object'),
                    embedding vector NOT NULL,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    CONSTRAINT cortex_file_index_owner_check CHECK (num_nonnulls(analysis_id, source_id) = 1),
                    CONSTRAINT cortex_file_index_project_check CHECK ((analysis_id IS NULL) = (project_id IS NULL)),
                    CONSTRAINT cortex_file_index_source_owner_kind_check CHECK (source_id IS NULL OR owner_kind IS NULL)
                ) WITH (toast_tuple_target = 8160)`,
            )
            .execute(db);
        await sql`ALTER TABLE cortex_file_index ALTER COLUMN embedding SET STORAGE MAIN`.execute(db);
        await sql`CREATE UNIQUE INDEX IF NOT EXISTS cortex_file_index_analysis_key
            ON cortex_file_index (analysis_id, type, entry) WHERE analysis_id IS NOT NULL`.execute(db);
        await sql`CREATE UNIQUE INDEX IF NOT EXISTS cortex_file_index_source_key
            ON cortex_file_index (source_id, type, entry) WHERE source_id IS NOT NULL`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_file_index_project
            ON cortex_file_index (project_id) WHERE project_id IS NOT NULL`.execute(db);
    },
};
