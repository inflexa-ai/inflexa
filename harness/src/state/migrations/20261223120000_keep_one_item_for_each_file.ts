/**
 * Keep one item for each file (`cortex_items`), and keep the words of agents apart from it (`cortex_file_notes`). The
 * two tables take the place of `cortex_artifacts`, `cortex_file_index`, and `cortex_index_root_files`. A host stops
 * each replica of the earlier release before a replica of this release starts, and there is no way back.
 *
 * - Each ledger row but an `input` row becomes an item, with the facts of its row of the index. The row of the index of
 *   a synthesis becomes its item, because the ledger held none. An `output` row of the index with no ledger row goes.
 *   A ledger row that no item can hold is left out, and its file stays on the disk. A warning for each of the
 *   first 100 steps counts such rows and gives the first of their paths, and one more warning counts the rest.
 * - The `output`, `summary`, `synthesis`, and `output-group` rows of the analyses become notes, with their embeddings.
 *   A row with no description gives no note. `details.memberOf` becomes `group_key`.
 * - The next trigger lists each drive again. The migration clears stored profiles, resets completed and running
 *   profiles, and cancels in-flight profile workflows of this schema.
 * - Each `file-index-move` workflow of this schema goes, with its rows in the tables of the engine.
 * - `cortex_downloads` is made again with no row: no release held it.
 * - The record of the project of an analysis gets the name `cortex_analysis_projects`, and the generation of the
 *   replace of the notes gets the name `notes_generation`. The sequence keeps its value.
 * - Each `search_*` table of an old release goes. Its columns prove that it is one.
 *
 * A second run finds no ledger, and it changes nothing.
 *
 * The migrator holds `ACCESS EXCLUSIVE` on each dropped and renamed table, including `cortex_index_root_profiles`,
 * until commit. One legacy search table with its HNSW index uses 15 relation and object locks. At 64 locks per
 * transaction and 100 connections, the nominal budget fits 426 such drops before the other migration locks and
 * concurrent work. Raise `max_locks_per_transaction` before an upgrade near that count.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

import { visibleJson } from "../../contracts/turn-references.js";
import type { Logger } from "../../lib/logger.js";

type Database = Parameters<Migration["up"]>[0];

const REFUSED_CHARACTERS = String.raw`[\u0001-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff\\]`;

const BAD_SEGMENT = String.raw`(^|/)(\.{1,2})?(/|$)`;

const SAFE_ID = "'^[A-Za-z0-9_.-]+$'";

/** The kinds of a note at this release. An old row of the index can hold another data type. */
const NOTE_KINDS = [
    "reads",
    "alignment",
    "variant-calls",
    "copy-number",
    "structural-variants",
    "association-results",
    "regions-signal",
    "count-matrix",
    "expression-matrix",
    "single-cell",
    "methylation",
    "proteomics",
    "metabolomics",
    "cytometry",
    "chemical-structures",
    "imaging",
    "measurements",
    "clinical-table",
    "sample-sheet",
    "result-table",
    "figure",
    "model",
    "reference",
    "document",
    "code",
    "manifest",
    "other",
];

function isItemPathSql(column: string): string {
    return `octet_length(${column}) <= 1024 AND ${column} !~ '${BAD_SEGMENT}' AND ${column} !~ '${REFUSED_CHARACTERS}'`;
}

function isSafeIdSql(column: string): string {
    return `${column} ~ ${SAFE_ID} AND ${column} NOT IN ('.', '..')`;
}

/** The extension of a path in lower case, or `NULL` for a name with none. */
function extensionSql(column: string): string {
    return `lower(substring(regexp_replace(${column}, '^.*/', '') from '^.+\\.([^.]+)$'))`;
}

async function execute(db: Database, statement: string): Promise<void> {
    await sql.raw(statement).execute(db);
}

/** The tables of the engine whose rows of a workflow no foreign key reaches. An earlier SDK lacks some of them. */
const UNKEYED_ENGINE_TABLES = ["operation_outputs", "workflow_input", "workflow_output"];

/**
 * Delete each workflow that moved an old index, ended or not, thus no code must know its name. The record of the
 * project of its analysis names the schema of a move. The other rows of a workflow go with its status row by cascade.
 */
async function deleteTheIndexMoves(db: Database): Promise<void> {
    const { rows } = await sql<{ name: string }>`
        SELECT t.name FROM unnest(${UNKEYED_ENGINE_TABLES}::text[]) AS t(name) WHERE to_regclass('dbos.' || t.name) IS NOT NULL`.execute(db);
    const payloads = rows.map(({ name }) => `, of_${name} AS (DELETE FROM dbos.${name} d USING moves m WHERE d.workflow_uuid = m.workflow_uuid)`);
    await execute(
        db,
        `WITH moves AS (
             DELETE FROM dbos.workflow_status
             WHERE name = 'file-index-move'
               AND substring(workflow_uuid FROM '^file-index-move:(.*):[0-9]+$') IN (SELECT analysis_id FROM cortex_file_index_projects)
             RETURNING workflow_uuid
         )${payloads.join("")}
         SELECT`,
    );
}

async function cancelProfiles(db: Database): Promise<void> {
    await sql`WITH RECURSIVE chain AS (
                  SELECT workflow_uuid AS running_id, workflow_uuid AS ancestor_id, parent_workflow_id
                  FROM dbos.workflow_status
                  WHERE status IN ('PENDING', 'ENQUEUED', 'DELAYED') AND name IN ('data-profile', 'index-root-profile')
                  UNION ALL
                  SELECT chain.running_id, parent.workflow_uuid, parent.parent_workflow_id
                  FROM chain JOIN dbos.workflow_status parent ON parent.workflow_uuid = chain.parent_workflow_id
              )
              UPDATE dbos.workflow_status
              SET status = 'CANCELLED', updated_at = (extract(epoch FROM clock_timestamp()) * 1000)::bigint
              WHERE workflow_uuid IN (
                  SELECT running_id FROM chain
                  WHERE EXISTS (SELECT FROM cortex_analysis_state a WHERE starts_with(chain.ancestor_id, 'dataprofile:' || a.analysis_id || ':'))
                     OR EXISTS (SELECT FROM cortex_index_root_profiles i
                                WHERE i.workflow_id = chain.ancestor_id OR starts_with(chain.ancestor_id, 'indexrootprofile:' || i.index_root_id || ':'))
                     OR EXISTS (SELECT FROM cortex_runs r WHERE r.run_id = chain.ancestor_id)
                     OR EXISTS (SELECT FROM cortex_step_executions s WHERE s.child_workflow_id = chain.ancestor_id)
                     OR EXISTS (SELECT FROM cortex_sandbox_leases l WHERE l.lease_id = chain.ancestor_id OR l.owner_workflow_id = chain.ancestor_id)
                     OR EXISTS (SELECT FROM cortex_paused_work p WHERE p.workflow_id = chain.ancestor_id)
                     OR chain.ancestor_id IN (SELECT data_profile_workflow_id FROM cortex_analysis_state WHERE data_profile_workflow_id IS NOT NULL)
                     OR chain.ancestor_id IN (SELECT active_turn_id FROM cortex_analysis_threads WHERE active_turn_id IS NOT NULL)
                     OR chain.ancestor_id IN (SELECT turn_id FROM cortex_thread_turns WHERE status = 'open' AND turn_id IS NOT NULL))`.execute(db);
}

async function clearProfiles(db: Database): Promise<void> {
    await sql`DELETE FROM cortex_paused_work WHERE work_kind = 'profile'`.execute(db);
    await sql`UPDATE cortex_analysis_state
              SET data_profile_status = CASE WHEN seed_input_count > 0 THEN 'pending' END,
                  seed_input_count = CASE WHEN seed_input_count > 0 THEN seed_input_count END,
                  data_profile_error = NULL, data_profile_started_at = NULL, data_profile_completed_at = NULL,
                  data_profile_result = NULL, data_profile_workflow_id = NULL, data_profile_user_id = NULL
              WHERE data_profile_status IN ('completed', 'running')`.execute(db);
    await sql`UPDATE cortex_analysis_state SET data_profile_result = NULL WHERE data_profile_result IS NOT NULL`.execute(db);
    await sql`UPDATE cortex_index_root_profiles
              SET status = 'pending', error = NULL, started_at = NULL, completed_at = NULL, result = NULL,
                  workflow_id = NULL, requested = false, ended_by = NULL, end_requested = NULL
              WHERE status IN ('completed', 'running')`.execute(db);
    await sql`UPDATE cortex_index_root_profiles SET result = NULL WHERE result IS NOT NULL`.execute(db);
}

async function renameTheRecords(db: Database): Promise<void> {
    await execute(db, "ALTER TABLE cortex_file_index_projects RENAME TO cortex_analysis_projects");
    await execute(db, "ALTER TABLE cortex_analysis_projects RENAME COLUMN index_generation TO notes_generation");
    await execute(db, "ALTER TABLE cortex_index_root_profiles RENAME COLUMN index_generation TO notes_generation");
    await execute(db, "ALTER INDEX idx_cortex_file_index_projects_project RENAME TO idx_cortex_analysis_projects_project");
    await execute(db, "ALTER SEQUENCE cortex_file_index_generation RENAME TO cortex_notes_generation");
    // PostgreSQL 18 also names each NOT NULL constraint after its table and its column.
    await execute(
        db,
        `DO $$
         DECLARE old record;
         BEGIN
             FOR old IN
                 SELECT c.conname, t.relname FROM pg_constraint c
                 JOIN pg_class t ON t.oid = c.conrelid
                 JOIN pg_namespace n ON n.oid = t.relnamespace
                 WHERE n.nspname = current_schema() AND t.relname IN ('cortex_analysis_projects', 'cortex_index_root_profiles')
                   AND (c.conname LIKE '%file\\_index\\_projects%' OR c.conname LIKE '%index\\_generation%')
             LOOP
                 EXECUTE format('ALTER TABLE %I RENAME CONSTRAINT %I TO %I', old.relname, old.conname,
                     replace(replace(old.conname, 'file_index_projects', 'analysis_projects'), 'index_generation', 'notes_generation'));
             END LOOP;
         END
         $$`,
    );
}

async function createTheTables(db: Database): Promise<void> {
    await execute(
        db,
        `CREATE TABLE cortex_items (
            owner_id TEXT NOT NULL CONSTRAINT cortex_items_owner_id_check CHECK (${isSafeIdSql("owner_id")} AND owner_id <> 'project'),
            owner_kind TEXT NOT NULL CONSTRAINT cortex_items_owner_kind_check CHECK (owner_kind IN ('analysis', 'index_root')),
            path TEXT COLLATE "C" NOT NULL CONSTRAINT cortex_items_path_check CHECK (${isItemPathSql("path")}),
            origin TEXT NOT NULL,
            shape TEXT NOT NULL CONSTRAINT cortex_items_shape_check CHECK (shape IN ('file', 'zarr', '10x', 'indexed', 'dicom')),
            members INTEGER,
            size_bytes BIGINT CONSTRAINT cortex_items_size_check CHECK (size_bytes >= 0),
            format TEXT,
            columns TEXT[],
            version TEXT,
            stored_version TEXT,
            stored_index_root_id TEXT,
            modified_at TIMESTAMPTZ,
            hash TEXT,
            run_id TEXT CONSTRAINT cortex_items_run_id_check CHECK (${isSafeIdSql("run_id")}),
            step_id TEXT CONSTRAINT cortex_items_step_id_check CHECK (${isSafeIdSql("step_id")}),
            step_title TEXT,
            thread_id TEXT,
            role TEXT,
            artifact_type TEXT,
            template JSONB CONSTRAINT cortex_items_template_check CHECK (jsonb_typeof(template) = 'object'),
            artifact_id TEXT,
            file_id TEXT,
            group_key TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            index_root_id TEXT GENERATED ALWAYS AS (CASE WHEN owner_kind = 'index_root' THEN owner_id END) STORED,
            CONSTRAINT cortex_items_stored_version_check CHECK (
                (stored_version IS NULL) = (stored_index_root_id IS NULL)
                AND (stored_version IS NULL OR (
                    stored_version <> '' AND origin IN ('step', 'run', 'thread', 'analysis') AND ${isSafeIdSql("stored_index_root_id")}
                ))
            ),
            CONSTRAINT cortex_items_members_check CHECK ((shape = 'file') = (members IS NULL) AND members > 0),
            CONSTRAINT cortex_items_kind_check CHECK (CASE origin
                WHEN 'listed' THEN size_bytes IS NOT NULL AND version IS NOT NULL AND modified_at IS NOT NULL
                    AND num_nonnulls(hash, run_id, step_id, step_title, thread_id, role, artifact_type, template, artifact_id, file_id) = 0
                WHEN 'step' THEN owner_kind = 'analysis' AND shape = 'file' AND size_bytes IS NOT NULL
                    AND num_nulls(hash, run_id, step_id, step_title, role, artifact_type) = 0 AND role IN ('output', 'summary')
                    AND num_nonnulls(version, modified_at, thread_id) = 0
                -- The synthesis of the earlier release has no size, because no table held it.
                WHEN 'run' THEN owner_kind = 'analysis' AND shape = 'file' AND run_id IS NOT NULL AND role IS NOT DISTINCT FROM 'synthesis'
                    AND num_nonnulls(version, modified_at, hash, step_id, step_title, thread_id, artifact_type, template, artifact_id, file_id) = 0
                WHEN 'thread' THEN owner_kind = 'analysis' AND shape = 'file' AND size_bytes IS NOT NULL
                    AND hash IS NOT NULL AND thread_id IS NOT NULL
                    AND num_nonnulls(version, modified_at, run_id, step_id, step_title, role, artifact_type, template) = 0
                WHEN 'analysis' THEN owner_kind = 'analysis' AND shape = 'file' AND size_bytes IS NOT NULL AND hash IS NOT NULL
                    AND num_nonnulls(version, modified_at, run_id, step_id, step_title, thread_id, role, artifact_type, template) = 0
                ELSE false
            END)
        )`,
    );
    await execute(
        db,
        `CREATE TABLE cortex_file_notes (
            owner_id TEXT NOT NULL CONSTRAINT cortex_file_notes_owner_id_check CHECK (${isSafeIdSql("owner_id")} AND owner_id <> 'project'),
            owner_kind TEXT NOT NULL CONSTRAINT cortex_file_notes_owner_kind_check CHECK (owner_kind IN ('analysis', 'index_root')),
            target TEXT NOT NULL,
            key TEXT COLLATE "C" NOT NULL CONSTRAINT cortex_file_notes_key_check CHECK (${isItemPathSql("key")}),
            scope TEXT GENERATED ALWAYS AS (CASE WHEN target IN ('item', 'text') THEN 'item' ELSE target END) STORED,
            words TEXT,
            kind TEXT,
            watch_out TEXT,
            name TEXT,
            pattern TEXT,
            files INTEGER CONSTRAINT cortex_file_notes_files_check CHECK (files > 0),
            header_path TEXT,
            header_columns TEXT[],
            seen_in JSONB CONSTRAINT cortex_file_notes_seen_in_check CHECK (jsonb_typeof(seen_in) = 'array'),
            run_id TEXT CONSTRAINT cortex_file_notes_run_id_check CHECK (${isSafeIdSql("run_id")}),
            step_id TEXT CONSTRAINT cortex_file_notes_step_id_check CHECK (${isSafeIdSql("step_id")}),
            step_title TEXT,
            embedding vector,
            generation BIGINT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            item_path TEXT COLLATE "C" GENERATED ALWAYS AS (CASE WHEN target IN ('item', 'text') THEN key END) STORED,
            index_root_id TEXT GENERATED ALWAYS AS (CASE WHEN owner_kind = 'index_root' THEN owner_id END) STORED,
            CONSTRAINT cortex_file_notes_target_check CHECK (CASE target
                WHEN 'item' THEN words IS NOT NULL AND kind IS NOT NULL
                    AND num_nonnulls(name, pattern, files, header_path, header_columns, seen_in, run_id, step_id, step_title) = 0
                WHEN 'text' THEN words IS NOT NULL
                    AND num_nonnulls(kind, watch_out, name, pattern, files, header_path, header_columns, seen_in, run_id, step_id, step_title) = 0
                WHEN 'group' THEN num_nulls(name, pattern, files) = 0 AND seen_in IS NULL
                    AND (words IS NULL) = (kind IS NULL) AND (watch_out IS NULL OR words IS NOT NULL)
                    AND (header_path IS NULL) = (header_columns IS NULL)
                    AND num_nonnulls(run_id, step_id, step_title) IN (0, 3) AND (run_id IS NULL OR owner_kind = 'analysis')
                WHEN 'dimension' THEN num_nulls(name, seen_in) = 0
                    AND num_nonnulls(words, kind, watch_out, pattern, files, header_path, header_columns, run_id, step_id, step_title) = 0
                ELSE false
            END),
            CONSTRAINT cortex_file_notes_generation_check CHECK (generation IS NULL OR (target <> 'text' AND run_id IS NULL))
        ) WITH (toast_tuple_target = 8160)`,
    );
    // The rank of a search reads the embedding of each note of its reach, thus the vector stays in the row.
    await execute(db, "ALTER TABLE cortex_file_notes ALTER COLUMN embedding SET STORAGE MAIN");
}

async function copyTheItems(db: Database): Promise<void> {
    const extension = extensionSql("a.path");
    await execute(
        db,
        `INSERT INTO cortex_items (owner_id, owner_kind, path, origin, shape, size_bytes, format, columns, hash, run_id, step_id,
                                   step_title, thread_id, role, artifact_type, template, artifact_id, file_id, group_key, created_at)
         SELECT a.analysis_id, 'analysis', a.path,
                CASE WHEN a.source_run IS NOT NULL THEN 'step' WHEN a.owner_kind = 'thread' THEN 'thread' ELSE 'analysis' END,
                'file', a.size, COALESCE(f.format, ${extension}), f.columns, a.hash, a.source_run, a.source_step,
                CASE WHEN a.source_run IS NOT NULL THEN COALESCE(f.step_title, a.source_step) END,
                CASE WHEN a.source_run IS NULL AND a.owner_kind = 'thread' THEN a.owner_id END,
                CASE WHEN a.source_run IS NULL THEN NULL WHEN a.role = 'step_summary' THEN 'summary' ELSE 'output' END,
                -- A row from before the column of the type gets the type of its extension.
                CASE WHEN a.source_run IS NOT NULL THEN COALESCE(a.file_type, CASE
                    WHEN ${extension} IN ('png', 'jpg', 'jpeg', 'gif', 'svg', 'tif', 'tiff', 'webp', 'pdf') THEN 'figure'
                    WHEN ${extension} IN ('py', 'r', 'sh', 'js', 'ts', 'jl') THEN 'script'
                    WHEN ${extension} IN ('ipynb', 'rmd', 'qmd') THEN 'notebook'
                    WHEN ${extension} = 'log' THEN 'log'
                    ELSE 'output' END) END,
                CASE WHEN a.source_run IS NOT NULL AND jsonb_typeof(a.template) = 'object' THEN a.template END,
                a.artifact_id, a.file_id, f.details ->> 'memberOf', a.created_at::timestamptz
         FROM cortex_artifacts a
         LEFT JOIN cortex_file_index f
           ON f.analysis_id = a.analysis_id AND f.entry = a.path
          AND f.type = CASE a.role WHEN 'step_summary' THEN 'summary' ELSE 'output' END
         WHERE a.role <> 'input' AND (a.source_run IS NULL) = (a.source_step IS NULL)
           AND (a.source_run IS NULL OR (${isSafeIdSql("a.source_run")} AND ${isSafeIdSql("a.source_step")}))
           AND ${isSafeIdSql("a.analysis_id")} AND a.analysis_id <> 'project' AND ${isItemPathSql("a.path")}`,
    );
    await execute(
        db,
        `INSERT INTO cortex_items (owner_id, owner_kind, path, origin, shape, size_bytes, format, run_id, role, created_at, changed_at)
         SELECT f.analysis_id, 'analysis', f.entry, 'run', 'file', f.size_bytes, COALESCE(f.format, ${extensionSql("f.entry")}),
                f.run_id, 'synthesis', f.updated_at, f.updated_at
         FROM cortex_file_index f
         WHERE f.type = 'synthesis' AND f.analysis_id IS NOT NULL AND f.run_id IS NOT NULL
           AND NOT EXISTS (SELECT FROM cortex_items i WHERE i.owner_id = f.analysis_id AND i.owner_kind = 'analysis' AND i.path = f.entry)`,
    );
}

async function copyTheNotes(db: Database): Promise<void> {
    await sql`INSERT INTO cortex_file_notes (owner_id, owner_kind, target, key, words, kind, embedding, updated_at)
              SELECT f.analysis_id, 'analysis', CASE f.type WHEN 'output' THEN 'item' ELSE 'text' END, f.entry, f.description,
                     CASE WHEN f.type <> 'output' THEN NULL WHEN f.data_type = ANY(${NOTE_KINDS}::text[]) THEN f.data_type ELSE 'other' END,
                     f.embedding, f.updated_at
              FROM cortex_file_index f
              JOIN cortex_items i ON i.owner_id = f.analysis_id AND i.owner_kind = 'analysis' AND i.path = f.entry
               AND CASE f.type WHEN 'output' THEN i.role IS DISTINCT FROM 'summary' AND i.origin <> 'run' ELSE i.role = f.type END
              WHERE f.type IN ('output', 'summary', 'synthesis') AND f.description <> ''`.execute(db);
    // The description of a group of the earlier release is `<name>: <words> (<count> files, <pattern>)`.
    await sql`WITH groups AS (
                  SELECT f.*, f.details ->> 'name' AS name, f.details ->> 'pathPattern' AS pattern, f.details ->> 'count' AS count
                  FROM cortex_file_index f
                  WHERE f.type = 'output-group' AND f.analysis_id IS NOT NULL AND f.details ? 'name' AND f.details ? 'pathPattern'
                    AND (f.details ->> 'count') ~ '^[1-9][0-9]{0,8}$'
              ), parts AS (
                  SELECT g.*, g.name || ': ' AS head, ' (' || g.count || ' files, ' || g.pattern || ')' AS tail FROM groups g
              )
              INSERT INTO cortex_file_notes (owner_id, owner_kind, target, key, words, kind, name, pattern, files, run_id, step_id,
                                             step_title, embedding, updated_at)
              SELECT p.analysis_id, 'analysis', 'group', p.entry,
                     CASE WHEN starts_with(p.description, p.head) AND right(p.description, length(p.tail)) = p.tail
                               AND length(p.description) > length(p.head) + length(p.tail)
                          THEN substr(p.description, length(p.head) + 1, length(p.description) - length(p.head) - length(p.tail))
                          ELSE p.description END,
                     CASE WHEN p.data_type = ANY(${NOTE_KINDS}::text[]) THEN p.data_type ELSE 'other' END,
                     p.name, p.pattern, p.count::int,
                     CASE WHEN p.step_id IS NOT NULL THEN p.run_id END,
                     CASE WHEN p.run_id IS NOT NULL THEN p.step_id END,
                     CASE WHEN p.run_id IS NOT NULL THEN COALESCE(p.step_title, p.step_id) END,
                     p.embedding, p.updated_at
              FROM parts p`.execute(db);
}

/** Built after the copy, because a build over the whole table costs less than an entry for each row. */
async function addTheKeys(db: Database): Promise<void> {
    await execute(
        db,
        `ALTER TABLE cortex_items
             ADD CONSTRAINT cortex_items_pkey PRIMARY KEY (owner_id, owner_kind, path),
             ADD CONSTRAINT cortex_items_index_root_fkey FOREIGN KEY (index_root_id)
                 REFERENCES cortex_index_root_profiles (index_root_id) ON DELETE CASCADE`,
    );
    await execute(db, "CREATE INDEX idx_cortex_items_run ON cortex_items (owner_id, run_id, step_id) WHERE owner_kind = 'analysis'");
    await execute(db, "CREATE INDEX idx_cortex_items_index_root ON cortex_items (index_root_id) WHERE index_root_id IS NOT NULL");
    await execute(db, "CREATE INDEX idx_cortex_items_artifact ON cortex_items (artifact_id) WHERE artifact_id IS NOT NULL");
    await execute(
        db,
        `ALTER TABLE cortex_file_notes
             ADD CONSTRAINT cortex_file_notes_pkey PRIMARY KEY (owner_id, owner_kind, scope, key),
             ADD CONSTRAINT cortex_file_notes_item_fkey FOREIGN KEY (owner_id, owner_kind, item_path)
                 REFERENCES cortex_items (owner_id, owner_kind, path) ON DELETE CASCADE,
             ADD CONSTRAINT cortex_file_notes_index_root_fkey FOREIGN KEY (index_root_id)
                 REFERENCES cortex_index_root_profiles (index_root_id) ON DELETE CASCADE`,
    );
    // The cascade from an item finds its note by this index.
    await execute(db, "CREATE INDEX idx_cortex_file_notes_item ON cortex_file_notes (owner_id, owner_kind, item_path) WHERE item_path IS NOT NULL");
    await execute(db, "CREATE INDEX idx_cortex_file_notes_index_root ON cortex_file_notes (index_root_id) WHERE index_root_id IS NOT NULL");
}

/**
 * The index holds `md5(request_key)`, not the key: a request key has no length limit, and a btree refuses an entry past
 * about 2,700 bytes. A lookup compares the digest for the index and then the key itself. The path lets a read of the
 * files of a request go in pages.
 */
async function makeTheDownloadLedgerAgain(db: Database): Promise<void> {
    await execute(db, "DROP TABLE cortex_downloads");
    await execute(
        db,
        `CREATE TABLE cortex_downloads (
            index_root_id TEXT NOT NULL,
            path TEXT COLLATE "C" NOT NULL CONSTRAINT cortex_downloads_path_check CHECK (${isItemPathSql("path")}),
            version TEXT NOT NULL CONSTRAINT cortex_downloads_version_check CHECK (version <> ''),
            size_bytes BIGINT NOT NULL CONSTRAINT cortex_downloads_size_check CHECK (size_bytes >= 0),
            request_key TEXT NOT NULL CONSTRAINT cortex_downloads_request_key_check CHECK (request_key <> ''),
            request_path TEXT NOT NULL,
            request_files INTEGER NOT NULL CONSTRAINT cortex_downloads_request_files_check CHECK (request_files > 0),
            source JSONB NOT NULL CONSTRAINT cortex_downloads_source_check CHECK (jsonb_typeof(source) = 'object'),
            analysis_id TEXT NOT NULL,
            downloaded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            CONSTRAINT cortex_downloads_pkey PRIMARY KEY (index_root_id, path),
            CONSTRAINT cortex_downloads_index_root_fkey FOREIGN KEY (index_root_id)
                REFERENCES cortex_index_root_profiles (index_root_id) ON DELETE CASCADE
        )`,
    );
    await execute(db, "CREATE INDEX idx_cortex_downloads_request ON cortex_downloads (md5(request_key), index_root_id, path)");
}

async function dropTheOldSearchTables(db: Database): Promise<void> {
    await execute(
        db,
        `DO $$
         DECLARE old record;
         BEGIN
             FOR old IN
                 SELECT c.relname, n.nspname FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = current_schema() AND c.relkind = 'r' AND starts_with(c.relname, 'search_')
                   AND (SELECT count(*) FROM pg_attribute a
                        WHERE a.attrelid = c.oid AND a.attname IN ('vector_id', 'embedding', 'metadata') AND NOT a.attisdropped) = 3
             LOOP
                 EXECUTE format('DROP TABLE %I.%I', old.nspname, old.relname);
             END LOOP;
         END
         $$`,
    );
}

const LEFT_OUT = "the migration leaves out the records of outputs whose path or id this release refuses, and their files stay on the disk";

// The cut counts code points, thus it never splits a surrogate pair.
function shown(text: string): string {
    const points = Array.from(text);
    return visibleJson(points.length > 200 ? `${points.slice(0, 200).join("")}…` : text).slice(1, -1);
}

/** Warn of the analyses, runs, and steps with a ledger row that has no item, while the ledger still names its paths. */
async function warnOfLeftOutRows(db: Database, logger: Logger): Promise<void> {
    // The array takes the numbered rows only, and the LIMIT bounds the groups, thus the memory does not grow with the rows.
    const { rows } = await sql<{
        analysis_id: string;
        source_run: string | null;
        source_step: string | null;
        rows: number;
        paths: string[];
        all_steps: number;
        all_rows: number;
    }>`
        WITH left_out AS (
            SELECT a.analysis_id, a.source_run, a.source_step, left(a.path, 201) COLLATE "C" AS path
            FROM cortex_artifacts a
            WHERE a.role <> 'input'
              AND NOT EXISTS (SELECT FROM cortex_items i
                              WHERE i.owner_id = a.analysis_id AND i.owner_kind = 'analysis' AND i.path = a.path AND i.origin <> 'run')
        ), numbered AS (
            SELECT l.*, row_number() OVER (PARTITION BY analysis_id, source_run, source_step ORDER BY path) AS at FROM left_out l
        )
        SELECT analysis_id, source_run, source_step, count(*)::int AS rows, array_agg(path ORDER BY at) FILTER (WHERE at <= 10) AS paths,
               count(*) OVER ()::int AS all_steps, sum(count(*)) OVER ()::int AS all_rows
        FROM numbered
        GROUP BY analysis_id, source_run, source_step
        ORDER BY analysis_id, source_run NULLS LAST, source_step
        LIMIT 100`.execute(db);
    for (const group of rows) {
        logger.warn(LEFT_OUT, {
            analysisId: shown(group.analysis_id),
            runId: group.source_run === null ? null : shown(group.source_run),
            stepId: group.source_step === null ? null : shown(group.source_step),
            rows: group.rows,
            paths: group.paths.map(shown),
        });
    }
    const [first] = rows;
    if (first !== undefined && first.all_steps > rows.length) {
        logger.warn(LEFT_OUT, {
            moreSteps: first.all_steps - rows.length,
            moreRows: first.all_rows - rows.reduce((sum, group) => sum + group.rows, 0),
        });
    }
}

export function keepOneItemForEachFile(logger: Logger): Migration {
    return {
        async up(db) {
            const { rows } = await sql<{ ledger: boolean; workflows: string | null }>`
                SELECT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                               WHERE n.nspname = current_schema() AND c.relname = 'cortex_artifacts') AS ledger,
                       to_regclass('dbos.workflow_status')::text AS workflows`.execute(db);
            const [found] = rows;
            if (found === undefined || !found.ledger) return;

            if (found.workflows !== null) {
                await deleteTheIndexMoves(db);
                await cancelProfiles(db);
            }
            await clearProfiles(db);
            await renameTheRecords(db);
            await createTheTables(db);
            await copyTheItems(db);
            await copyTheNotes(db);
            await addTheKeys(db);

            await warnOfLeftOutRows(db, logger);

            await makeTheDownloadLedgerAgain(db);
            await execute(db, "DROP TABLE cortex_index_root_files, cortex_file_index, cortex_artifacts");
            await dropTheOldSearchTables(db);
            await execute(db, "ANALYZE cortex_items, cortex_file_notes");
        },
    };
}
