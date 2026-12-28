/**
 * Keep the listing of the last look (`cortex_listed_files`) apart from what the harness wrote (`cortex_outputs`), and
 * hang the words about one file on its key. `cortex_file_notes` takes the words about one file or one dataset,
 * `cortex_group_notes` the words about a group or a dimension, `cortex_downloads` gets one row for each key, and
 * `cortex_gone_files` holds the marks of the cleanup. A host stops each replica of the earlier release before a replica
 * of this release starts, and there is no way back.
 *
 * - A listed row of an index root becomes a listed file, and each other row becomes an output.
 * - A note of an output goes to its key, or to the output. A note of a profile of an index root on a file with a key
 *   goes to the key. One on a file with no key goes, and the last attempt of that index root is cleared, thus the next
 *   profile writes it again from the stored result. The newest note of a key stays.
 * - A download row takes the key of the listed file at its place, and a row with no key goes.
 * - The target of each file and dataset item of a stored result gets the key of the listed file at its path, else `null`.
 * - A `file_id` that no file can have as a key, and an empty version of a listed row, are older than each check of them.
 *   The first becomes `null`. The second becomes `unknown`, thus the row keeps its file until the next look.
 * - `cortex_analysis_projects.notes_generation` goes.
 * - `cortex_left_files` starts empty: the files that left an index root since its words were written. A profile row gets
 *   `protected`, which is false until the next look.
 *
 * A second run finds no `cortex_items`, and it changes nothing.
 *
 * The migrator holds `ACCESS EXCLUSIVE` on `cortex_items`, `cortex_file_notes`, `cortex_downloads`,
 * `cortex_analysis_projects`, and `cortex_index_root_profiles` until its commit, thus each read and each write of them
 * waits. The new column of the profiles has a constant default, thus it rewrites no row. It comes before the first write
 * of a profile, thus no lock on that table is raised later. The copies and the index builds grow with the count of the rows: about 2.5 s for
 * 100,000 listed files, 100,000 outputs, 50,000 notes with vectors of 1536 numbers, and 10,000 download rows.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

type Database = Parameters<Migration["up"]>[0];

// The rule of the path of an item, as `cortex_items_path_check` has it.
const REFUSED_CHARACTERS = String.raw`[\u0001-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff\\]`;
const BAD_SEGMENT = String.raw`(^|/)(\.{1,2})?(/|$)`;

function isPathSql(column: string): string {
    return `octet_length(${column}) <= 1024 AND ${column} !~ '${BAD_SEGMENT}' AND ${column} !~ '${REFUSED_CHARACTERS}'`;
}

function isSafeIdSql(column: string): string {
    return `${column} ~ '^[A-Za-z0-9_.-]+$' AND ${column} NOT IN ('.', '..')`;
}

function isFileKeySql(column: string): string {
    return `char_length(${column}) BETWEEN 1 AND 200`;
}

/** The key of a row of `cortex_items`, whose check of `file_id` is `NOT VALID`. */
function keyOfSql(column: string): string {
    return `CASE WHEN ${isFileKeySql(column)} THEN ${column} END`;
}

async function execute(db: Database, statement: string): Promise<void> {
    await sql.raw(statement).execute(db);
}

/** The names of the indexes are unique in a schema, thus the old tables give them up before the new tables take them. */
async function setAsideTheOldTables(db: Database): Promise<void> {
    await execute(db, "ALTER TABLE cortex_file_notes DROP CONSTRAINT cortex_file_notes_item_fkey, DROP CONSTRAINT cortex_file_notes_pkey");
    await execute(db, "DROP INDEX idx_cortex_file_notes_item, idx_cortex_file_notes_index_root");
    await execute(db, "ALTER TABLE cortex_file_notes RENAME TO cortex_notes_before_the_split");
    await execute(db, "ALTER TABLE cortex_downloads DROP CONSTRAINT cortex_downloads_pkey");
    await execute(db, "DROP INDEX idx_cortex_downloads_request");
    await execute(db, "ALTER TABLE cortex_downloads RENAME TO cortex_downloads_before_the_split");
}

const SHAPE_COLUMNS = `shape TEXT NOT NULL CHECK (shape IN ('file', 'zarr', '10x', 'indexed', 'dicom')),
    members INTEGER,
    any_slice_name BOOLEAN NOT NULL DEFAULT false CHECK (shape = 'dicom' OR NOT any_slice_name)`;

async function createTheTables(db: Database): Promise<void> {
    await execute(db, "ALTER TABLE cortex_index_root_profiles ADD COLUMN protected BOOLEAN NOT NULL DEFAULT false");
    await execute(
        db,
        `CREATE TABLE cortex_listed_files (
            index_root_id TEXT NOT NULL CHECK (${isSafeIdSql("index_root_id")} AND index_root_id <> 'project'),
            path TEXT COLLATE "C" NOT NULL CONSTRAINT cortex_listed_files_path_check CHECK (${isPathSql("path")}),
            file_key TEXT CONSTRAINT cortex_listed_files_file_key_check CHECK (${isFileKeySql("file_key")}),
            version TEXT NOT NULL CONSTRAINT cortex_listed_files_version_check CHECK (version <> ''),
            size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
            format TEXT,
            columns TEXT[],
            ${SHAPE_COLUMNS},
            modified_at TIMESTAMPTZ NOT NULL,
            changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            group_key TEXT,
            CONSTRAINT cortex_listed_files_members_check CHECK ((shape = 'file') = (members IS NULL) AND members > 0)
        )`,
    );
    await execute(
        db,
        `CREATE TABLE cortex_outputs (
            analysis_id TEXT NOT NULL CHECK (${isSafeIdSql("analysis_id")} AND analysis_id <> 'project'),
            path TEXT COLLATE "C" NOT NULL CONSTRAINT cortex_outputs_path_check CHECK (${isPathSql("path")}),
            origin TEXT NOT NULL,
            ${SHAPE_COLUMNS},
            size_bytes BIGINT CHECK (size_bytes >= 0),
            format TEXT,
            columns TEXT[],
            hash TEXT,
            run_id TEXT CHECK (${isSafeIdSql("run_id")}),
            step_id TEXT CHECK (${isSafeIdSql("step_id")}),
            step_title TEXT,
            thread_id TEXT,
            first_thread_id TEXT,
            role TEXT,
            artifact_type TEXT,
            template JSONB CHECK (jsonb_typeof(template) = 'object'),
            link_target TEXT CONSTRAINT cortex_outputs_link_target_check
                CHECK (link_target IS NULL OR (origin = 'step' AND shape = 'file' AND ${isPathSql("link_target")})),
            artifact_id TEXT,
            group_key TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            file_key TEXT CONSTRAINT cortex_outputs_file_key_check CHECK (${isFileKeySql("file_key")}),
            stored_version TEXT CHECK (stored_version <> ''),
            CONSTRAINT cortex_outputs_members_check CHECK ((shape = 'file') = (members IS NULL) AND members > 0),
            CONSTRAINT cortex_outputs_kind_check CHECK (CASE origin
                WHEN 'step' THEN shape IN ('file', 'zarr', '10x', 'dicom') AND size_bytes IS NOT NULL
                    AND num_nulls(hash, run_id, step_id, step_title, role, artifact_type) = 0 AND role IN ('output', 'summary')
                    AND (shape = 'file' OR (role = 'output' AND num_nonnulls(template, artifact_id) = 0))
                    AND thread_id IS NULL
                -- The synthesis of an earlier release has no size, because no table held it.
                WHEN 'run' THEN shape = 'file' AND run_id IS NOT NULL AND role IS NOT DISTINCT FROM 'synthesis'
                    AND num_nonnulls(hash, step_id, step_title, thread_id, artifact_type, template, artifact_id) = 0
                WHEN 'thread' THEN shape = 'file' AND size_bytes IS NOT NULL AND hash IS NOT NULL AND thread_id IS NOT NULL
                    AND num_nonnulls(run_id, step_id, step_title, role, artifact_type, template) = 0
                WHEN 'analysis' THEN shape = 'file' AND size_bytes IS NOT NULL AND hash IS NOT NULL
                    AND num_nonnulls(run_id, step_id, step_title, thread_id, role, artifact_type, template) = 0
                ELSE false
            END)
        )`,
    );
    // A row is about one file key, or about one output with no key. Its writer is one analysis, or the profile of one
    // index root. It has no foreign key to the index root: the words stay while another index root lists the file.
    await execute(
        db,
        `CREATE TABLE cortex_file_notes (
            file_key TEXT CONSTRAINT cortex_file_notes_file_key_check CHECK (${isFileKeySql("file_key")}),
            analysis_id TEXT CHECK (${isSafeIdSql("analysis_id")} AND analysis_id <> 'project'),
            path TEXT COLLATE "C",
            index_root_id TEXT CHECK (${isSafeIdSql("index_root_id")} AND index_root_id <> 'project'),
            generation BIGINT,
            target TEXT NOT NULL,
            title TEXT,
            words TEXT NOT NULL,
            kind TEXT,
            watch_out TEXT,
            embedding vector,
            text_digest TEXT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            CONSTRAINT cortex_file_notes_about_check CHECK (num_nonnulls(file_key, path) = 1),
            CONSTRAINT cortex_file_notes_writer_check CHECK (
                num_nonnulls(analysis_id, index_root_id) = 1 AND (index_root_id IS NULL) = (generation IS NULL)
                AND (path IS NULL OR analysis_id IS NOT NULL)
            ),
            CONSTRAINT cortex_file_notes_target_check CHECK (CASE target
                WHEN 'item' THEN kind IS NOT NULL
                WHEN 'text' THEN index_root_id IS NULL AND num_nonnulls(title, kind, watch_out) = 0
                ELSE false
            END)
        ) WITH (toast_tuple_target = 8160)`,
    );
    await execute(
        db,
        `CREATE TABLE cortex_group_notes (
            owner_id TEXT NOT NULL CHECK (${isSafeIdSql("owner_id")} AND owner_id <> 'project'),
            owner_kind TEXT NOT NULL CHECK (owner_kind IN ('analysis', 'index_root')),
            target TEXT NOT NULL,
            key TEXT COLLATE "C" NOT NULL CONSTRAINT cortex_group_notes_key_check CHECK (${isPathSql("key")}),
            words TEXT,
            kind TEXT,
            watch_out TEXT,
            name TEXT,
            pattern TEXT,
            files INTEGER CHECK (files > 0),
            header_path TEXT,
            header_columns TEXT[],
            seen_in JSONB CHECK (jsonb_typeof(seen_in) = 'array'),
            run_id TEXT CHECK (${isSafeIdSql("run_id")}),
            step_id TEXT CHECK (${isSafeIdSql("step_id")}),
            step_title TEXT,
            embedding vector,
            text_digest TEXT,
            generation BIGINT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            index_root_id TEXT GENERATED ALWAYS AS (CASE WHEN owner_kind = 'index_root' THEN owner_id END) STORED,
            CONSTRAINT cortex_group_notes_target_check CHECK (CASE target
                WHEN 'group' THEN num_nulls(name, pattern, files) = 0 AND seen_in IS NULL
                    AND (words IS NULL) = (kind IS NULL) AND (watch_out IS NULL OR words IS NOT NULL)
                    AND (header_path IS NULL) = (header_columns IS NULL)
                    AND num_nonnulls(run_id, step_id, step_title) IN (0, 3) AND (run_id IS NULL OR owner_kind = 'analysis')
                WHEN 'dimension' THEN num_nulls(name, seen_in) = 0
                    AND num_nonnulls(words, kind, watch_out, pattern, files, header_path, header_columns, run_id, step_id, step_title) = 0
                ELSE false
            END),
            CONSTRAINT cortex_group_notes_generation_check CHECK (generation IS NULL OR run_id IS NULL)
        ) WITH (toast_tuple_target = 8160)`,
    );
    // The rank of a search reads the embedding of each note of its reach, thus the vector stays in the row.
    await execute(db, "ALTER TABLE cortex_file_notes ALTER COLUMN embedding SET STORAGE MAIN");
    await execute(db, "ALTER TABLE cortex_group_notes ALTER COLUMN embedding SET STORAGE MAIN");
    // No foreign key to an index root: a row stays while another index root lists its file.
    await execute(
        db,
        `CREATE TABLE cortex_downloads (
            file_key TEXT NOT NULL CONSTRAINT cortex_downloads_file_key_check CHECK (${isFileKeySql("file_key")}),
            index_root_id TEXT NOT NULL,
            path TEXT COLLATE "C" NOT NULL CONSTRAINT cortex_downloads_path_check CHECK (${isPathSql("path")}),
            version TEXT NOT NULL CONSTRAINT cortex_downloads_version_check CHECK (version <> ''),
            size_bytes BIGINT NOT NULL CONSTRAINT cortex_downloads_size_check CHECK (size_bytes >= 0),
            request_key TEXT NOT NULL CONSTRAINT cortex_downloads_request_key_check CHECK (request_key <> ''),
            request_path TEXT NOT NULL,
            request_files INTEGER NOT NULL CONSTRAINT cortex_downloads_request_files_check CHECK (request_files > 0),
            source JSONB NOT NULL CONSTRAINT cortex_downloads_source_check CHECK (jsonb_typeof(source) = 'object'),
            analysis_id TEXT NOT NULL,
            downloaded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            reason TEXT CONSTRAINT cortex_downloads_reason_check CHECK (reason <> '')
        )`,
    );
    // One database can hold many organizations, and a mark belongs to the one that asked. The key leads with the file
    // key, because a look deletes each mark of the keys that it lists.
    await execute(
        db,
        `CREATE TABLE cortex_gone_files (
            organization_id TEXT NOT NULL CHECK (organization_id <> ''),
            file_key TEXT NOT NULL CHECK (${isFileKeySql("file_key")}),
            gone_since TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (file_key, organization_id)
        )`,
    );
    // It starts empty, thus its keys are here and not in `addTheKeys`.
    await execute(
        db,
        `CREATE TABLE cortex_left_files (
            index_root_id TEXT NOT NULL CHECK (${isSafeIdSql("index_root_id")} AND index_root_id <> 'project'),
            file_key TEXT NOT NULL CONSTRAINT cortex_left_files_file_key_check CHECK (${isFileKeySql("file_key")}),
            group_key TEXT,
            any_group BOOLEAN NOT NULL,
            rewrite_id TEXT CONSTRAINT cortex_left_files_rewrite_id_check CHECK (rewrite_id <> ''),
            CONSTRAINT cortex_left_files_pkey PRIMARY KEY (index_root_id, file_key),
            CONSTRAINT cortex_left_files_index_root_fkey FOREIGN KEY (index_root_id)
                REFERENCES cortex_index_root_profiles (index_root_id) ON DELETE CASCADE
        )`,
    );
    await execute(db, "CREATE INDEX idx_cortex_left_files_key ON cortex_left_files (file_key)");
}

async function copyTheFiles(db: Database): Promise<void> {
    await execute(
        db,
        `INSERT INTO cortex_listed_files (index_root_id, path, file_key, version, size_bytes, format, columns, shape, members, any_slice_name, modified_at, changed_at, group_key)
         SELECT owner_id, path, ${keyOfSql("file_id")}, COALESCE(NULLIF(version, ''), 'unknown'), size_bytes, format, columns, shape, members, any_slice_name, modified_at, changed_at, group_key
         FROM cortex_items WHERE origin = 'listed' AND owner_kind = 'index_root'`,
    );
    await execute(
        db,
        `INSERT INTO cortex_outputs (analysis_id, path, origin, shape, members, any_slice_name, size_bytes, format, columns, hash, run_id, step_id, step_title,
                                     thread_id, first_thread_id, role, artifact_type, template, link_target, artifact_id, group_key, created_at, file_key, stored_version)
         SELECT owner_id, path, origin, shape, members, any_slice_name, size_bytes, format, columns, hash, run_id, step_id, step_title,
                thread_id, first_thread_id, role, artifact_type, template, link_target, artifact_id, group_key, created_at, ${keyOfSql("file_id")}, stored_version
         FROM cortex_items WHERE origin <> 'listed'`,
    );
}

/** The old notes about one file, each with the key of its item and whether the item is an output. */
const OLD_FILE_NOTES = `cortex_notes_before_the_split n
    JOIN cortex_items i ON i.owner_id = n.owner_id AND i.owner_kind = n.owner_kind AND i.path = n.item_path
     AND (i.owner_kind = 'index_root') = (i.origin = 'listed')`;

const NOTE_WRITER = `CASE WHEN n.owner_kind = 'analysis' THEN n.owner_id END,
    CASE WHEN n.owner_kind = 'index_root' THEN n.owner_id END,
    CASE WHEN n.owner_kind = 'index_root' THEN COALESCE(n.generation, 0) END,
    n.target, n.title, n.words, n.kind, n.watch_out, n.embedding, n.text_digest, n.updated_at`;

const NOTE_WRITER_COLUMNS = "analysis_id, index_root_id, generation, target, title, words, kind, watch_out, embedding, text_digest, updated_at";

async function copyTheNotes(db: Database): Promise<void> {
    await execute(
        db,
        `INSERT INTO cortex_file_notes (file_key, ${NOTE_WRITER_COLUMNS})
         SELECT DISTINCT ON (i.file_id) i.file_id, ${NOTE_WRITER}
         FROM ${OLD_FILE_NOTES}
         WHERE ${keyOfSql("i.file_id")} IS NOT NULL
         ORDER BY i.file_id, n.updated_at DESC, n.owner_kind, n.owner_id, n.key`,
    );
    await execute(
        db,
        `INSERT INTO cortex_file_notes (path, ${NOTE_WRITER_COLUMNS})
         SELECT n.key, ${NOTE_WRITER}
         FROM ${OLD_FILE_NOTES}
         WHERE ${keyOfSql("i.file_id")} IS NULL AND n.owner_kind = 'analysis'`,
    );
    await execute(
        db,
        `UPDATE cortex_index_root_profiles SET attempt_digest = NULL, attempt_failures = NULL, attempt_at = NULL, attempt_error = NULL
         WHERE index_root_id IN (SELECT n.owner_id FROM ${OLD_FILE_NOTES} WHERE ${keyOfSql("i.file_id")} IS NULL AND n.owner_kind = 'index_root')`,
    );
    const columns = `owner_id, owner_kind, target, key, words, kind, watch_out, name, pattern, files, header_path, header_columns, seen_in,
        run_id, step_id, step_title, embedding, text_digest, generation, updated_at`;
    await execute(
        db,
        `INSERT INTO cortex_group_notes (${columns})
         SELECT ${columns} FROM cortex_notes_before_the_split WHERE target IN ('group', 'dimension')`,
    );
}

async function copyTheDownloads(db: Database): Promise<void> {
    await execute(
        db,
        `INSERT INTO cortex_downloads (file_key, index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id, downloaded_at, reason)
         SELECT DISTINCT ON (i.file_id) i.file_id, d.index_root_id, d.path, d.version, d.size_bytes, d.request_key, d.request_path, d.request_files, d.source,
                d.analysis_id, d.downloaded_at, d.reason
         FROM cortex_downloads_before_the_split d
         JOIN cortex_items i ON i.owner_id = d.index_root_id AND i.owner_kind = 'index_root' AND i.path = d.path AND i.origin = 'listed'
         WHERE ${keyOfSql("i.file_id")} IS NOT NULL
         ORDER BY i.file_id, d.downloaded_at DESC, d.index_root_id, d.path`,
    );
}

/**
 * A stored path starts with `/project/{indexRootId}/`, and a listed one is below it. Runs after {@link addTheKeys} and
 * `ANALYZE`: each item is one probe of the primary key of the listed files.
 */
async function giveEachStoredTargetAKey(db: Database): Promise<void> {
    await sql`UPDATE cortex_index_root_profiles AS p
              SET result = jsonb_set(p.result, '{items}', (
                  SELECT COALESCE(jsonb_agg(
                             CASE WHEN e.item #>> '{target,kind}' IN ('file', 'dataset') THEN jsonb_set(e.item, '{target,fileKey}', COALESCE(
                                 (SELECT to_jsonb(l.file_key) FROM cortex_listed_files l
                                  WHERE l.index_root_id = p.index_root_id
                                    AND l.path = substr(e.item #>> '{target,path}', length('/project/' || p.index_root_id || '/') + 1)
                                    AND starts_with(e.item #>> '{target,path}', '/project/' || p.index_root_id || '/')), 'null'))
                             ELSE e.item END
                             ORDER BY e.position), '[]')
                  FROM jsonb_array_elements(p.result -> 'items') WITH ORDINALITY AS e(item, position)))
              WHERE jsonb_typeof(p.result -> 'items') = 'array'`.execute(db);
}

/** Built after the copy, because a build over the whole table costs less than an entry for each row. */
async function addTheKeys(db: Database): Promise<void> {
    await execute(
        db,
        `ALTER TABLE cortex_listed_files
             ADD CONSTRAINT cortex_listed_files_pkey PRIMARY KEY (index_root_id, path),
             ADD CONSTRAINT cortex_listed_files_index_root_fkey FOREIGN KEY (index_root_id)
                 REFERENCES cortex_index_root_profiles (index_root_id) ON DELETE CASCADE`,
    );
    await execute(db, "CREATE INDEX idx_cortex_listed_files_key ON cortex_listed_files (file_key) WHERE file_key IS NOT NULL");
    await execute(db, "ALTER TABLE cortex_outputs ADD CONSTRAINT cortex_outputs_pkey PRIMARY KEY (analysis_id, path)");
    await execute(db, "CREATE INDEX idx_cortex_outputs_run ON cortex_outputs (analysis_id, run_id, step_id)");
    await execute(db, "CREATE INDEX idx_cortex_outputs_key ON cortex_outputs (file_key) WHERE file_key IS NOT NULL");
    // Neither unique constraint refuses two rows with `NULL`, thus each one binds only the rows of its own kind.
    await execute(
        db,
        `ALTER TABLE cortex_file_notes
             ADD CONSTRAINT cortex_file_notes_file_key_key UNIQUE (file_key),
             ADD CONSTRAINT cortex_file_notes_output_key UNIQUE (analysis_id, path),
             ADD CONSTRAINT cortex_file_notes_output_fkey FOREIGN KEY (analysis_id, path)
                 REFERENCES cortex_outputs (analysis_id, path) ON DELETE CASCADE`,
    );
    await execute(db, "CREATE INDEX idx_cortex_file_notes_index_root ON cortex_file_notes (index_root_id) WHERE index_root_id IS NOT NULL");
    await execute(
        db,
        `ALTER TABLE cortex_group_notes
             ADD CONSTRAINT cortex_group_notes_pkey PRIMARY KEY (owner_id, owner_kind, target, key),
             ADD CONSTRAINT cortex_group_notes_index_root_fkey FOREIGN KEY (index_root_id)
                 REFERENCES cortex_index_root_profiles (index_root_id) ON DELETE CASCADE`,
    );
    await execute(db, "CREATE INDEX idx_cortex_group_notes_index_root ON cortex_group_notes (index_root_id) WHERE index_root_id IS NOT NULL");
    await execute(db, "ALTER TABLE cortex_downloads ADD CONSTRAINT cortex_downloads_pkey PRIMARY KEY (file_key)");
    await execute(db, "CREATE INDEX idx_cortex_downloads_request ON cortex_downloads (md5(request_key), index_root_id, path)");
    await execute(db, "CREATE INDEX idx_cortex_downloads_place ON cortex_downloads (index_root_id, path)");
}

export const splitTheListingAndTheOutputs: Migration = {
    async up(db) {
        const { rows } = await sql<{ items: boolean }>`SELECT to_regclass(format('%I.cortex_items', current_schema())) IS NOT NULL AS items`.execute(db);
        if (rows[0]?.items !== true) return;

        await setAsideTheOldTables(db);
        await createTheTables(db);
        await copyTheFiles(db);
        await copyTheNotes(db);
        await copyTheDownloads(db);
        await execute(db, "DROP TABLE cortex_notes_before_the_split, cortex_downloads_before_the_split, cortex_items");
        await execute(db, "ALTER TABLE cortex_analysis_projects DROP COLUMN notes_generation");
        await addTheKeys(db);
        await execute(db, "ANALYZE cortex_listed_files, cortex_outputs, cortex_file_notes, cortex_group_notes, cortex_downloads");
        await giveEachStoredTargetAKey(db);
    },
};
