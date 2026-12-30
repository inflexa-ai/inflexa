/**
 * The outputs: the rows of `cortex_outputs`, one for each file and each dataset that a step, a run, or a chat wrote, and
 * the record of the project of each analysis (`cortex_analysis_projects`).
 *
 * The key of a row is the analysis and the path at the time of the write, and the path never changes. `file_key` and
 * `stored_version` say which stored copy holds the bytes that the hash names. No row refers to a listed file.
 *
 * Each write skips each path that breaks the rule of the table ({@link isItemPath}), thus one file with an unusual name
 * costs only its own row. Each accessor takes the querier of the caller and opens no transaction, except
 * {@link replaceStepOutputs}, which takes a pool.
 *
 * Order of the row locks of {@link recordStoredFiles} (`unlisted-keys.ts` gives the order of each writer): the outputs
 * by path, the profile row of the drive, its listed rows, the words, those on keys before those on outputs, the left
 * files, then the kept keys. PostgreSQL promises no order of the data-changing parts of a statement, thus each step reads
 * a count or the rows of the step before it.
 */

import { okAsync, type ResultAsync } from "neverthrow";
import type { QueryConfig } from "pg";
import { z } from "zod";

import { datasetFileOf, ZARR_FILES } from "../contracts/file-regions.js";
import { isMemberOf, type FolderDatasetKind, type FolderShape } from "../input-scan/datasets.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { presentFirst } from "../lib/present.js";
import { CONVERSATION_SESSIONS_ROOT } from "../lib/session-dirs.js";
import { REPORT_SESSIONS_ROOT } from "../workspace/paths.js";
import type { Querier } from "./db.js";
import {
    cleanText,
    eachPage,
    factsRecord,
    isItemPath,
    keyOrNull,
    ownerIdOf,
    PAGE_FIELDS,
    shapeRecord,
    sumOf,
    writablePaths,
    type AnalysisOwner,
    type DatasetKind,
    type ItemFacts,
    type ItemOwner,
    type Written,
} from "./file-rows.js";
import { keptSql } from "./unlisted-keys.js";
import { NOT_A_RESULT_EXTENSIONS, NOT_A_RESULT_NAMES } from "./result-files.js";
import { ArtifactTemplateSchema, type ArtifactOwnerKind, type ArtifactRole, type ArtifactTemplate } from "./schema.js";

/** The shape of the output of a step: a file, or a folder that is one dataset. The path of the folder is the path of the output. */
export type StepOutputShape = { readonly kind: "file" } | ({ readonly kind: "dataset"; readonly members: number } & FolderShape);

export type OutputOrigin =
    | {
          readonly by: "step";
          readonly runId: string;
          readonly stepId: string;
          readonly stepTitle: string;
          readonly role: "output" | "summary";
          readonly hash: string;
          readonly artifactType: string;
          readonly template: ArtifactTemplate | null;
          /** The path of the target below the analysis, for a result that is a link. */
          readonly linkTarget: string | null;
      }
    | { readonly by: "run"; readonly runId: string; readonly role: "synthesis" }
    | { readonly by: "thread"; readonly threadId: string; readonly hash: string };

/** A file that the harness wrote for an analysis. */
export type WrittenOutput = ItemFacts & { readonly origin: OutputOrigin };

/** A written output of one kind of writer. */
export type OutputOf<By extends OutputOrigin["by"]> = ItemFacts & { readonly origin: Extract<OutputOrigin, { readonly by: By }> } & (By extends "step"
        ? StepOutputShape
        : unknown);

/**
 * A file of an analysis that the host stored: its path below the analysis, and the version, the size, and the key of the
 * stored copy.
 */
export type StoredFile = { readonly path: string; readonly version: string; readonly sizeBytes: number; readonly fileKey: string | null };

/**
 * The record of the project of an analysis, `$1` the analysis and `$2` its project, only when it has none. Thus a
 * writer whose scope started before a move never moves the analysis back.
 */
export const RECORD_OF_ANALYSIS = `record AS (INSERT INTO cortex_analysis_projects (analysis_id, project_id) VALUES ($1, $2) ON CONFLICT (analysis_id) DO NOTHING)`;

/**
 * The nearest output of the asked file `k.path`, for {@link namesFile}: the output at the path, else the folder dataset of
 * a step with the longest path above it. `analysisIdSql` is SQL text, for example `$1` or the name of a column, and never a
 * value, because it goes into the statement as it is.
 *
 * The folders of a dataset are the prefixes of the path, and a running `string_agg` builds them: a slice for each prefix
 * costs the square of the count of segments. The read asks for one prefix at a time, the longest first, and stops at an
 * output. With the prefixes as one array, the planner can read each output of the analysis for each file, because the
 * index of the runs also starts with the analysis.
 */
export function nearestOutputSql(analysisIdSql: string): string {
    return `SELECT o.*
            FROM (SELECT p.n, string_agg(p.part, '/') OVER (ORDER BY p.n) AS path
                  FROM unnest(string_to_array(k.path, '/')) WITH ORDINALITY AS p(part, n) ORDER BY p.n DESC) AS at
            CROSS JOIN LATERAL (
                SELECT path, shape, any_slice_name, run_id, step_id, size_bytes, hash, stored_version FROM cortex_outputs
                WHERE analysis_id = ${analysisIdSql} AND path = at.path
                  AND (path = k.path OR (origin = 'step' AND shape IN ('zarr', '10x', 'dicom')))
                LIMIT 1
            ) AS o
            ORDER BY at.n DESC LIMIT 1`;
}

/**
 * Whether the row of the nearest output names the asked file: the output is at the path, or the file is a member of the
 * folder of the output.
 */
export function namesFile(row: { path: string; item: string; shape: "file" | DatasetKind; any_slice_name: boolean }): boolean {
    if (row.item === row.path) return true;
    if (row.shape === "file" || row.shape === "indexed") return false;
    const shape: FolderShape = row.shape === "dicom" ? { dataset: row.shape, anySliceName: row.any_slice_name } : { dataset: row.shape };
    return isMemberOf(shape, row.path.slice(row.item.length + 1));
}

const UPSERT_STEP_OUTPUTS = `WITH ${RECORD_OF_ANALYSIS}
    INSERT INTO cortex_outputs AS o (analysis_id, path, origin, shape, members, any_slice_name, size_bytes, format, columns, hash, run_id, step_id, step_title, role, artifact_type, template, link_target)
    SELECT $1, r.path, 'step', r.shape, r.members, r.any_slice_name, r.size_bytes, r.format, r.columns, r.hash, r.run_id, r.step_id, r.step_title, r.role, r.artifact_type, r.template, r.link_target
    FROM json_to_recordset($3::json)
        AS r(${PAGE_FIELDS}, shape text, members int, any_slice_name boolean, hash text, run_id text, step_id text, step_title text, role text, artifact_type text, template jsonb, link_target text)
    ORDER BY r.path COLLATE "C"
    ON CONFLICT (analysis_id, path) DO UPDATE SET
        origin = 'step', shape = EXCLUDED.shape, members = EXCLUDED.members, any_slice_name = EXCLUDED.any_slice_name, thread_id = NULL,
        stored_version = CASE WHEN o.hash = EXCLUDED.hash THEN o.stored_version END,
        size_bytes = EXCLUDED.size_bytes, format = EXCLUDED.format, columns = EXCLUDED.columns, hash = EXCLUDED.hash,
        run_id = EXCLUDED.run_id, step_id = EXCLUDED.step_id, step_title = EXCLUDED.step_title, role = EXCLUDED.role,
        artifact_type = EXCLUDED.artifact_type, template = EXCLUDED.template, link_target = EXCLUDED.link_target,
        artifact_id = CASE WHEN EXCLUDED.shape = 'file' THEN o.artifact_id END,
        -- A path that changed its shape is another file, thus the key of the earlier one is not its key.
        file_key = CASE WHEN o.shape = EXCLUDED.shape THEN o.file_key END`;

/**
 * Write the outputs of the files and the folder datasets of a step. An output of a session at the same path becomes the
 * output of the step, and an output keeps the time of its first write. A file keeps its external id, and a dataset has
 * none.
 */
export function upsertStepOutputs(q: TransactionQuerier, owner: AnalysisOwner, outputs: readonly OutputOf<"step">[]): ResultAsync<Written, DbError> {
    const { kept, refused } = writablePaths(outputs);
    return eachPage(kept, (page) =>
        tryMutation("outputs.upsertStep", async () => {
            const rows = page.map((output) => ({
                ...factsRecord(output),
                ...shapeRecord(output),
                hash: output.origin.hash,
                run_id: output.origin.runId,
                step_id: output.origin.stepId,
                step_title: cleanText(output.origin.stepTitle),
                role: output.origin.role,
                artifact_type: output.origin.artifactType,
                template: output.origin.template,
                link_target: output.origin.linkTarget,
            }));
            const { rowCount } = await q.query({ text: UPSERT_STEP_OUTPUTS, values: [owner.analysisId, owner.projectId, JSON.stringify(rows)] });
            return rowCount ?? 0;
        }),
    ).map((counts) => ({ written: sumOf(counts), refused }));
}

/** Delete the outputs of a step whose path is not in `paths`. A note that hangs on such an output goes by cascade. */
function deleteOtherStepOutputs(
    q: TransactionQuerier,
    owner: AnalysisOwner,
    step: { readonly runId: string; readonly stepId: string },
    paths: readonly string[],
): ResultAsync<void, DbError> {
    return tryMutation("outputs.deleteOtherStep", async () => {
        await q.query({
            // The list is not in pages, because each page alone would delete the rows of the other pages.
            text: `DELETE FROM cortex_outputs AS o
                   WHERE o.analysis_id = $1 AND o.run_id = $2 AND o.step_id = $3 AND o.origin = 'step'
                     AND NOT EXISTS (SELECT FROM unnest($4::text[]) AS k(path) WHERE k.path = o.path)`,
            // A path that breaks the rule has no output, and a NUL or a lone surrogate fails the statement.
            values: [owner.analysisId, step.runId, step.stepId, paths.filter(isItemPath)],
        });
    });
}

/**
 * Make `outputs` the outputs of a step, in one transaction: write them with {@link upsertStepOutputs}, and delete each
 * other output of the step. A second registration of a step can give a folder another shape, thus the rows of the first
 * one stay without the delete. The caller must not register one step two times at once.
 */
export function replaceStepOutputs(
    pool: Connectable,
    owner: AnalysisOwner,
    step: { readonly runId: string; readonly stepId: string },
    outputs: readonly OutputOf<"step">[],
): ResultAsync<Written, DbError> {
    const paths = outputs.map((output) => output.path);
    return withTransaction(pool, "outputs.replaceStep", (client) =>
        upsertStepOutputs(client, owner, outputs).andThen((written) => deleteOtherStepOutputs(client, owner, step, paths).map(() => written)),
    );
}

/** Write the output of the synthesis of a run. A path that breaks the rule writes nothing. */
export function upsertSynthesisOutput(q: Querier, owner: AnalysisOwner, output: OutputOf<"run">): ResultAsync<void, DbError> {
    if (!isItemPath(output.path)) return okAsync(undefined);
    return tryMutation("outputs.upsertSynthesis", async () => {
        const facts = factsRecord(output);
        await q.query({
            text: `WITH ${RECORD_OF_ANALYSIS}
                   INSERT INTO cortex_outputs (analysis_id, path, origin, shape, size_bytes, format, columns, run_id, role)
                   VALUES ($1, $3, 'run', 'file', $4, $5, $6, $7, 'synthesis')
                   ON CONFLICT (analysis_id, path) DO UPDATE SET
                       size_bytes = EXCLUDED.size_bytes, format = EXCLUDED.format, columns = EXCLUDED.columns, run_id = EXCLUDED.run_id,
                       stored_version = NULL
                   WHERE cortex_outputs.origin = 'run'`,
            values: [owner.analysisId, owner.projectId, output.path, facts.size_bytes, facts.format, facts.columns, output.origin.runId],
        });
    });
}

/** The origins of a file that a session wrote outside a run. */
const OF_A_SESSION = "origin IN ('thread', 'analysis')";

/**
 * Write the output of a file that a session wrote. An output of a step or of a run at the same path does not change, and
 * an output keeps the time and the thread of its first write. A path that breaks the rule writes nothing.
 */
export function upsertSessionOutput(q: Querier, owner: AnalysisOwner, output: OutputOf<"thread">): ResultAsync<void, DbError> {
    if (!isItemPath(output.path)) return okAsync(undefined);
    return tryMutation("outputs.upsertSession", async () => {
        const facts = factsRecord(output);
        await q.query({
            text: `WITH ${RECORD_OF_ANALYSIS}
                   INSERT INTO cortex_outputs (analysis_id, path, origin, shape, size_bytes, format, columns, hash, thread_id, first_thread_id)
                   VALUES ($1, $3, 'thread', 'file', $4, $5, $6, $7, $8, $8)
                   ON CONFLICT (analysis_id, path) DO UPDATE SET
                       origin = EXCLUDED.origin, size_bytes = EXCLUDED.size_bytes, format = EXCLUDED.format,
                       columns = EXCLUDED.columns, hash = EXCLUDED.hash, thread_id = EXCLUDED.thread_id,
                       stored_version = CASE WHEN cortex_outputs.hash = EXCLUDED.hash THEN cortex_outputs.stored_version END
                   WHERE cortex_outputs.${OF_A_SESSION}`,
            values: [owner.analysisId, owner.projectId, output.path, facts.size_bytes, facts.format, facts.columns, output.origin.hash, output.origin.threadId],
        });
    });
}

/** Delete the session outputs at a list of paths of an analysis. A note that hangs on such an output goes by cascade. */
export function deleteSessionOutputs(q: Querier, analysisId: string, paths: readonly string[]): ResultAsync<void, DbError> {
    return eachPage(paths, (page) =>
        tryMutation("outputs.deleteSession", async () => {
            await q.query({
                text: `DELETE FROM cortex_outputs WHERE analysis_id = $1 AND path = ANY($2::text[]) AND ${OF_A_SESSION}`,
                values: [analysisId, page],
            });
        }),
    ).map(() => undefined);
}

/**
 * The move of the words that hang on the outputs of `$1` in `source` (`path`, `file_key`) to the keys. The newest note
 * of a key moves, and it replaces the note that the key has, also one that a write commits while this statement runs.
 * The rows on keys are locked first, by key, and then the rows on outputs, by path: the order of each writer of words.
 * Each step reads the one before it. `after` names a part of the statement whose row locks come before the first word.
 */
function moveWordsSql(source: string, after?: string): string {
    return `words AS (
        SELECT n.path, m.file_key, row_number() OVER (PARTITION BY m.file_key ORDER BY n.updated_at DESC, n.path) AS rank
        FROM ${source} m JOIN cortex_file_notes n ON n.analysis_id = $1 AND n.path = m.path
        WHERE m.file_key IS NOT NULL${after === undefined ? "" : ` AND (SELECT count(*) FROM ${after}) >= 0`}),
    held_keys AS (
        SELECT k.file_key FROM cortex_file_notes k
        WHERE k.file_key = ANY(ARRAY(SELECT file_key FROM words WHERE rank = 1)) AND (SELECT count(*) FROM words) >= 0
        ORDER BY k.file_key COLLATE "C" FOR UPDATE),
    held_paths AS (
        SELECT u.path FROM cortex_file_notes u
        WHERE u.analysis_id = $1 AND u.path = ANY(ARRAY(SELECT path FROM words)) AND (SELECT count(*) FROM held_keys) >= 0
        ORDER BY u.path COLLATE "C" FOR UPDATE),
    taken AS (
        DELETE FROM cortex_file_notes AS n USING words w
        WHERE n.analysis_id = $1 AND n.path = w.path AND (SELECT count(*) FROM held_paths) >= 0
        RETURNING w.file_key AS to_key, w.rank, ${MOVED_FIELDS.map((field) => `n.${field}`).join(", ")}),
    moved AS (
        INSERT INTO cortex_file_notes (file_key, ${MOVED_FIELDS.join(", ")})
        SELECT to_key, ${MOVED_FIELDS.join(", ")} FROM taken WHERE rank = 1
        ORDER BY to_key COLLATE "C"
        ON CONFLICT (file_key) DO UPDATE SET
            index_root_id = NULL, generation = NULL, ${MOVED_FIELDS.map((field) => `${field} = EXCLUDED.${field}`).join(", ")}
        RETURNING 1)`;
}

/** The columns that a note keeps when it moves from an output to a key. */
const MOVED_FIELDS = ["analysis_id", "target", "title", "words", "kind", "watch_out", "embedding", "text_digest", "updated_at"] as const;

/**
 * The second statement of a page: `$1` the analysis, `$2` its paths. A write of words holds the row of an output while
 * it puts them on the output. The first statement waits for that row, but it reads the notes with the snapshot from
 * before the wait. This statement has a new one.
 */
const MOVE_LATE_WORDS = `WITH keyed AS (SELECT path, file_key FROM cortex_outputs WHERE analysis_id = $1 AND path = ANY($2::text[])),
    ${moveWordsSql("keyed")}
    SELECT 1`;

/** A listed row of a file at the place of an output that is a folder dataset. */
const BECOMES_DATASET = "l.shape = 'file' AND EXCLUDED.shape <> 'file'";

function ofNewDataset(column: string): string {
    return `CASE WHEN ${BECOMES_DATASET} THEN EXCLUDED.${column} ELSE l.${column} END`;
}

/**
 * One page of {@link recordStoredFiles}: `$1` the analysis, `$2` the index root, `$3` the entries, `$4` the folder of the
 * analysis in the index root. An entry is a stored file, or a folder with `entry`, which stands for a dataset. One
 * statement, thus the key of an output, its words, and its listed row change together.
 *
 * - `matched`: a file matches an output of its size. The matched outputs are locked in the order of the paths. A folder matches a dataset only when the call proves its entry
 *   file: a Zarr store by the metadata of its root, and a series by each of its files. A part of a series can have
 *   another first name than the whole, and a call with a part changes no key.
 * - The words of an output that has a key now move to the key: see {@link moveWordsSql}.
 * - `targets` are the rows of the listing. A dataset that is listed keeps its facts, and gets only the key of a dataset
 *   entry, not that of a file. A listed file of another version and no key loses its key. A listed row of a file whose
 *   output is a dataset now takes the shape and the facts of the output.
 * - With `$4` `''`, the written rows are outside of the output folders, and the key of each one loses its left file.
 *   With a folder, each row is in it, and no left file goes. A path too long below the folder gets no row.
 * - `listed` locks the rows in the order of the paths, and it gives the key that each row had before it, also a key that
 *   another write committed after the snapshot. Such a key that no written row has is kept.
 */
const RECORD_STORED_PAGE = `WITH input AS (
        SELECT * FROM json_to_recordset($3::json) AS r(path text, version text, size_bytes bigint, file_key text, entry boolean, metadata boolean, files int)),
    matched AS (
        SELECT o.path, r.version, COALESCE(r.file_key, o.file_key) AS file_key, o.shape, o.members, o.any_slice_name, o.size_bytes, o.format, o.columns
        FROM input r JOIN cortex_outputs o ON o.analysis_id = $1 AND o.path = r.path
        WHERE CASE WHEN NOT r.entry THEN o.shape = 'file' AND o.size_bytes = r.size_bytes
                   WHEN o.shape = 'zarr' THEN r.metadata OR r.files >= o.members
                   ELSE o.shape <> 'file' AND r.files >= o.members END
        ORDER BY o.path FOR NO KEY UPDATE OF o),
    written AS (
        UPDATE cortex_outputs AS o SET file_key = m.file_key, stored_version = CASE WHEN o.shape = 'file' THEN m.version END
        FROM matched m
        WHERE o.analysis_id = $1 AND o.path = m.path
          AND (o.file_key IS DISTINCT FROM m.file_key OR (o.shape = 'file' AND o.stored_version IS DISTINCT FROM m.version))
        RETURNING 1),
    root AS (
        SELECT FROM cortex_index_root_profiles
        WHERE index_root_id = $2 AND (SELECT count(*) FROM written) >= 0 FOR KEY SHARE),
    targets AS (
        SELECT CASE WHEN $4 = '' THEN path ELSE $4 || '/' || path END AS path, file_key, version, shape, members, any_slice_name, size_bytes, format, columns
        FROM matched WHERE EXISTS (SELECT FROM root)),
    listed AS (
        INSERT INTO cortex_listed_files AS l (index_root_id, path, file_key, version, shape, members, any_slice_name, size_bytes, format, columns, modified_at)
        SELECT $2, t.path, t.file_key, t.version, t.shape, t.members, t.any_slice_name, t.size_bytes, t.format, t.columns, clock_timestamp()
        FROM targets t WHERE octet_length(t.path) <= 1024
        ORDER BY t.path COLLATE "C"
        ON CONFLICT (index_root_id, path) DO UPDATE SET
            file_key = CASE WHEN l.shape = 'file' THEN COALESCE(EXCLUDED.file_key, CASE WHEN l.version = EXCLUDED.version THEN l.file_key END)
                WHEN EXCLUDED.shape = 'file' THEN l.file_key ELSE COALESCE(EXCLUDED.file_key, l.file_key) END,
            shape = ${ofNewDataset("shape")},
            members = ${ofNewDataset("members")},
            any_slice_name = ${ofNewDataset("any_slice_name")},
            format = ${ofNewDataset("format")},
            columns = CASE WHEN ${BECOMES_DATASET} THEN EXCLUDED.columns
                ELSE COALESCE(EXCLUDED.columns, CASE WHEN l.version = EXCLUDED.version OR l.shape <> 'file' THEN l.columns END) END,
            version = CASE WHEN l.shape = 'file' THEN EXCLUDED.version ELSE l.version END,
            size_bytes = CASE WHEN l.shape = 'file' THEN EXCLUDED.size_bytes ELSE l.size_bytes END,
            changed_at = CASE WHEN l.shape = 'file' AND (l.version <> EXCLUDED.version OR EXCLUDED.shape <> 'file') THEN clock_timestamp()
                ELSE l.changed_at END
        RETURNING new.path, new.file_key, old.file_key AS old_key),
    ${moveWordsSql("matched", "listed")},
    held_left AS (
        SELECT file_key FROM cortex_left_files
        WHERE index_root_id = $2 AND file_key = ANY(ARRAY(SELECT file_key FROM listed WHERE $4 = '')) AND (SELECT count(*) FROM moved) >= 0
        ORDER BY file_key COLLATE "C" FOR UPDATE),
    relisted AS (
        DELETE FROM cortex_left_files
        WHERE index_root_id = $2 AND file_key = ANY(ARRAY(SELECT file_key FROM held_left)) AND (SELECT count(*) FROM held_left) >= 0
        RETURNING 1),
    keyed_again AS (
        SELECT path, old_key AS file_key FROM listed
        WHERE old_key <> ALL(ARRAY(SELECT file_key FROM listed WHERE file_key IS NOT NULL))),
    ${keptSql("$2", "keyed_again", "relisted")}
    SELECT count(*)::int AS changed FROM written`;

/** An entry of {@link RECORD_STORED_PAGE}: a stored file, or the folder of a dataset with its entry file. */
type StoredEntry = {
    readonly path: string;
    readonly version: string;
    readonly size_bytes: number | null;
    readonly file_key: string | null;
    readonly entry: boolean;
    readonly metadata: boolean;
    /** The count of the files of the call directly in the folder, 0 for a file. */
    readonly files: number;
};

/** The last segment of a path and the folder that holds it, `""` for the top. */
function splitPath(path: string): { readonly folder: string; readonly name: string } {
    const slash = path.lastIndexOf("/");
    return { folder: path.slice(0, Math.max(slash, 0)), name: path.slice(slash + 1) };
}

/**
 * One entry for each folder of the files: the file that stands for the folder as a dataset, which is the one that holds
 * its regions, else the first one by name. It is computed over all the files, because a page holds only a part of a
 * folder. An entry whose file has no key gives no entry, because a `null` key removes no key.
 */
function entriesOfFolders(files: readonly StoredFile[]): StoredEntry[] {
    const folders = new Map<string, Map<string, StoredFile>>();
    for (const file of files) {
        const { folder, name } = splitPath(file.path);
        if (folder === "") continue;
        const names = folders.get(folder) ?? new Map<string, StoredFile>();
        folders.set(folder, names.set(name, file));
    }
    return [...folders].flatMap(([path, names]) => {
        const sorted = [...names.keys()].sort();
        const name = datasetFileOf(sorted) ?? sorted[0] ?? "";
        const file = names.get(name);
        const fileKey = file === undefined ? null : keyOrNull(file.fileKey);
        if (file === undefined || fileKey === null) return [];
        // `.zattrs` is the entry file of an array store only, which `.zarray` shows: a group store has `.zgroup`.
        const metadata = name === "zarr.json" || name === ".zgroup" || (ZARR_FILES.includes(name) && names.has(".zarray"));
        return [{ path, version: file.version, size_bytes: null, file_key: fileKey, entry: true, metadata, files: sorted.length }];
    });
}

/**
 * Record the version and the key of each stored copy of an analysis file, and give the count of changed outputs. Each
 * copy is in the same index root, and `folder` is the folder of the analysis in it, `""` for the top. The size of an
 * output must match the size of its copy. A dataset gets the key of its entry file, when the call proves which file that
 * is (see `RECORD_STORED_PAGE`). A `null` key removes no key.
 *
 * The words of an output go to its key. Each file is also listed at its place in the index root, with the columns of its
 * output, until the next look replaces the row. An index root with no profile row gets no listed file. A key that a
 * listed row loses here is kept.
 */
export function recordStoredFiles(
    q: Querier,
    place: { readonly analysisId: string; readonly indexRootId: string; readonly folder: string },
    files: readonly StoredFile[],
): ResultAsync<number, DbError> {
    const { kept } = writablePaths(files);
    const entries = [
        ...kept.map((file) => ({
            path: file.path,
            version: file.version,
            size_bytes: file.sizeBytes,
            file_key: keyOrNull(file.fileKey),
            entry: false,
            metadata: false,
            files: 0,
        })),
        ...entriesOfFolders(kept),
    ];
    return eachPage(entries, (page) =>
        tryMutation("outputs.recordStoredFiles", async () => {
            const { rows } = await q.query<{ changed: number }>({
                text: RECORD_STORED_PAGE,
                values: [place.analysisId, place.indexRootId, JSON.stringify(page), place.folder],
            });
            const paths = page.filter((entry) => entry.file_key !== null).map((entry) => entry.path);
            if (paths.length > 0) await q.query({ text: MOVE_LATE_WORDS, values: [place.analysisId, paths] });
            return presentFirst(rows, "the count of a record of stored files").changed;
        }),
    ).map(sumOf);
}

/** The names that are an analysis with a record. */
export function knownAnalyses(q: Querier, names: readonly string[]): ResultAsync<ReadonlySet<string>, DbError> {
    return eachPage([...new Set(names)], (page) =>
        tryQuery("outputs.knownAnalyses", async () => {
            const { rows } = await q.query<{ analysis_id: string }>({
                text: "SELECT analysis_id FROM cortex_analysis_projects WHERE analysis_id = ANY($1::text[])",
                values: [page],
            });
            return rows.map((row) => row.analysis_id);
        }),
    ).map((pages) => new Set(pages.flat()));
}

/**
 * The hash of each file whose output holds `version` as its stored version. A file with no such output has no entry, and
 * the order of the entries is not defined. An empty list gives `[]` and sends no statement.
 */
export function readHashesOfStored(
    q: Querier,
    files: readonly { readonly analysisId: string; readonly path: string; readonly version: string }[],
): ResultAsync<{ analysisId: string; path: string; hash: string }[], DbError> {
    // A path that breaks the rule has no output, and a NUL or a lone surrogate fails the statement.
    const asked = files.filter((file) => isItemPath(file.path));
    const unique = [...new Map(asked.map((file) => [JSON.stringify([file.analysisId, file.path, file.version]), file] as const)).values()];
    return eachPage(unique, (page) =>
        tryQuery("outputs.readHashesOfStored", async () => {
            const { rows } = await q.query<{ analysis_id: string; path: string; hash: string }>({
                // The join is on the whole primary key, thus each asked entry gives at most one row.
                text: `SELECT k.analysis_id, k.path, o.hash
                       FROM unnest($1::text[], $2::text[], $3::text[]) AS k(analysis_id, path, version)
                       JOIN cortex_outputs o ON o.analysis_id = k.analysis_id AND o.path = k.path
                       WHERE o.stored_version = k.version AND o.shape = 'file' AND o.hash <> ''`,
                values: [page.map((file) => file.analysisId), page.map((file) => file.path), page.map((file) => file.version)],
            });
            return rows.map((row) => ({ analysisId: row.analysis_id, path: row.path, hash: row.hash }));
        }),
    ).map((pages) => pages.flat());
}

/** A folder dataset. `otherFiles`: the owner has another file below the folder. */
export type Dataset = {
    readonly kind: FolderDatasetKind;
    readonly files: number;
    readonly sizeBytes: number;
    readonly otherFiles: boolean;
};

/** The table of the files of an owner, and its column of the owner. */
function tableOf(kind: ItemOwner["kind"]): { readonly table: string; readonly owner: string } {
    return kind === "analysis" ? { table: "cortex_outputs", owner: "analysis_id" } : { table: "cortex_listed_files", owner: "index_root_id" };
}

/**
 * Whether `path` is below `folder`, each as SQL. The paths below a folder are the key range from `folder/` to `folder0`:
 * `0` follows `/` in the collation `C`. An index on the path reads only that range.
 */
function belowSql(path: string, folder: string): string {
    return `${path} >= ${folder} || '/' AND ${path} < ${folder} || '0'`;
}

/** Whether the owner of the row `d` has another file below the path of `d`. */
function otherFilesSql(kind: ItemOwner["kind"]): string {
    const { table, owner } = tableOf(kind);
    return `EXISTS (SELECT FROM ${table} i WHERE i.${owner} = d.${owner} AND ${belowSql("i.path", "d.path")})`;
}

/** The columns of a folder dataset in a row of a read. `pg` delivers the bigint of the size as a string. */
type DatasetRow = { shape: FolderDatasetKind; members: number; size: string; other_files: boolean };

function datasetOf(row: DatasetRow): Dataset {
    return { kind: row.shape, files: row.members, sizeBytes: Number(row.size), otherFiles: row.other_files };
}

/** The folder datasets of an owner among a list of paths, by path. A path that is no folder dataset has no entry. */
export function queryDatasets(q: Querier, owner: ItemOwner, paths: readonly string[]): ResultAsync<ReadonlyMap<string, Dataset>, DbError> {
    return eachPage(paths, (page) =>
        tryQuery("outputs.queryDatasets", async () => {
            const { table, owner: column } = tableOf(owner.kind);
            const { rows } = await q.query<DatasetRow & { path: string }>({
                text: `SELECT d.path, d.shape, d.members, d.size_bytes AS size, ${otherFilesSql(owner.kind)} AS other_files
                       FROM ${table} d
                       WHERE d.${column} = $1 AND d.path = ANY($2::text[]) AND d.shape IN ('zarr', '10x', 'dicom')`,
                values: [ownerIdOf(owner), page],
            });
            return rows.map((row): [string, Dataset] => [row.path, datasetOf(row)]);
        }),
    ).map((pages) => new Map(pages.flat()));
}

/** The paths of the outputs of each run of a list, or of one step of it. */
export function pathsOfRuns(
    q: Querier,
    analysisId: string,
    runs: readonly { readonly runId: string; readonly stepId: string | null }[],
): ResultAsync<string[], DbError> {
    return eachPage(runs, (page) =>
        tryQuery("outputs.pathsOfRuns", async () => {
            const { rows } = await q.query<{ path: string }>({
                text: `SELECT DISTINCT o.path
                       FROM unnest($2::text[], $3::text[]) AS r(run_id, step_id)
                       JOIN cortex_outputs o ON o.analysis_id = $1 AND o.run_id = r.run_id AND (r.step_id IS NULL OR o.step_id = r.step_id)`,
                values: [analysisId, page.map((run) => run.runId), page.map((run) => run.stepId)],
            });
            return rows.map((row) => row.path);
        }),
    ).map((pages) => [...new Set(pages.flat())]);
}

/**
 * Move an analysis to `projectId`: set the record of its project, in one statement on the key of the record. Gives
 * `true` when the project of the analysis changed or the analysis got its first record, and `false` when the record
 * names the project already. No output and no note changes, because the search finds them through the record.
 *
 * The move runs at each open of a message, and nearly each call changes nothing. Then the `NOT EXISTS` gives the
 * insert no row, and the statement reads the record and writes nothing: no lock, no transaction id, and no WAL. With
 * no guard, `ON CONFLICT DO UPDATE ... WHERE` locks the record also when its condition is false.
 */
export function setAnalysisProject(q: Querier, analysisId: string, projectId: string): ResultAsync<boolean, DbError> {
    return tryMutation("outputs.setAnalysisProject", async () => {
        const { rowCount } = await q.query({
            text: `INSERT INTO cortex_analysis_projects (analysis_id, project_id)
                   SELECT $1::text, $2::text
                   WHERE NOT EXISTS (SELECT FROM cortex_analysis_projects WHERE analysis_id = $1::text AND project_id = $2::text)
                   ON CONFLICT (analysis_id) DO UPDATE SET project_id = EXCLUDED.project_id
                   WHERE cortex_analysis_projects.project_id IS DISTINCT FROM EXCLUDED.project_id`,
            values: [analysisId, projectId],
        });
        return (rowCount ?? 0) > 0;
    });
}

const AnalysisProjectRowSchema = z.object({ project_id: z.string() });

export function getAnalysisProject(q: Querier, analysisId: string): ResultAsync<string | null, DbError> {
    return tryQuery("outputs.getAnalysisProject", async () => {
        const { rows } = await q.query("SELECT project_id FROM cortex_analysis_projects WHERE analysis_id = $1", [analysisId]);
        const row = rows[0];
        return row === undefined ? null : AnalysisProjectRowSchema.parse(row).project_id;
    });
}

// ── The reads of the files of an analysis ────────────────────────────

const ROLE_SQL = "CASE role WHEN 'summary' THEN 'step_summary' WHEN 'synthesis' THEN 'synthesis' ELSE 'step_output' END";

const OWNER_KIND_SQL = "CASE WHEN origin IN ('step', 'run') THEN 'run' WHEN origin = 'thread' THEN 'thread' ELSE 'analysis' END";

/** The order of the paths that a person reads, in the collation of the database. The key of the table has byte order. */
const BY_PATH = 'path COLLATE "default"';

/** One registered step output, as a downstream consumer needs to name it. */
export type StepArtifactRef = {
    /** Workspace-root-relative path (`runs/{runId}/{stepId}/output/de.csv`). */
    path: string;
    fileType: string | null;
};

/**
 * The outputs of a completed step, most consequential first. Ordered by artifact type (outputs, then figures,
 * notebooks, scripts, logs) and then by path, so a `limit` truncates the tail of the list rather than an arbitrary
 * slice of it — and so the same call replays to the same rows.
 */
export function queryStepArtifactPaths(
    pool: Querier,
    resourceId: string,
    runId: string,
    stepId: string,
    limit: number,
): ResultAsync<StepArtifactRef[], DbError> {
    return tryQuery("outputs.queryStepArtifactPaths", async () => {
        if (limit <= 0) return [];
        const result = await pool.query<{ path: string; artifact_type: string }>({
            text: `SELECT path, artifact_type FROM cortex_outputs
                   WHERE analysis_id = $1 AND run_id = $2 AND step_id = $3 AND role = 'output'
                   ORDER BY CASE artifact_type WHEN 'output' THEN 0 WHEN 'figure' THEN 1 WHEN 'notebook' THEN 2 WHEN 'script' THEN 3 ELSE 4 END,
                            ${BY_PATH}
                   LIMIT $4`,
            values: [resourceId, runId, stepId, limit],
        });
        return result.rows.map((row) => ({ path: row.path, fileType: row.artifact_type }));
    });
}

/** One file of a step of an analysis, as a reader of the full set names it. */
export type AnalysisArtifactRef = {
    /** Workspace-root-relative path (`runs/{runId}/{stepId}/output/de.csv`). */
    path: string;
    hash: string;
    fileType: string | null;
};

/**
 * The files of the steps of one analysis, ordered by path so the same call gives the same rows. A dataset of a step is
 * not in the set, because a report binds a block to a file only.
 */
export function queryAnalysisArtifacts(pool: Querier, analysisId: string): ResultAsync<AnalysisArtifactRef[], DbError> {
    return tryQuery("outputs.queryAnalysisArtifacts", async () => {
        const result = await pool.query<{ path: string; hash: string; artifact_type: string }>({
            text: `SELECT path, hash, artifact_type FROM cortex_outputs
                   WHERE analysis_id = $1 AND origin = 'step' AND shape = 'file'
                   ORDER BY ${BY_PATH}`,
            values: [analysisId],
        });
        return result.rows.map((row) => ({ path: row.path, hash: row.hash, fileType: row.artifact_type }));
    });
}

/** The sort of {@link queryArtifactPage}: `path` is path order, `recent` is the newest first write first. */
export type ArtifactPageSort = "path" | "recent";

/** The file name of `path`: the part after the last `/`. */
const NAME_SQL = `regexp_replace(${BY_PATH}, '^.*/', '')`;

/**
 * The extension of `path` in lower case: the text after the last dot of the file name, which is the part after the
 * last `/`. The pattern needs one character or more before that dot and one or more after it, thus a name with no dot,
 * a name whose only dot is its first character, and a name that ends with a dot give `NULL`.
 */
const EXTENSION_SQL = `lower(substring(${NAME_SQL} from '^.+\\.([^.]+)$'))`;

/** The words of a constant list as SQL literals. No word holds a quote. */
function literalsSql(words: readonly string[]): string {
    return words.map((word) => `'${word}'`).join(", ");
}

/**
 * The parts of a `WITH` that {@link IS_RESULT_SQL} reads: `named` holds each path that a finding of the analysis `$1`
 * names with a `file` link, as a key of one `jsonb` object. A replaced or refuted finding also names its paths. A
 * `deliverable` link does not count, because it also names the script and the log that support a finding.
 *
 * The two sets are `jsonb` objects and not joins, because a join that the planner expects to be small can run as a nested
 * loop, which costs the rows times the links. A lookup of a key is a search of the object, thus the cost stays near linear
 * with each estimate.
 */
const NAMED_PATHS_SQL = `findings AS (
    SELECT COALESCE(jsonb_object_agg(id, true), '{}') AS ids FROM cortex_memory_entries WHERE analysis_id = $1 AND type = 'finding'),
named AS (
    SELECT COALESCE(jsonb_object_agg(target, true), '{}') AS paths FROM cortex_memory_links
    WHERE analysis_id = $1 AND relation = 'file' AND (SELECT ids FROM findings) ? source_id)`;

/**
 * Whether the row of `cortex_outputs` is a result: `true` or `false`, never `NULL`. A folder dataset is one, and so is a
 * file that a finding of the analysis names. Each other file is one, unless its extension, its name, or the `scripts` or
 * `derived` folder of a session says that it is a working file.
 *
 * The statement must hold {@link NAMED_PATHS_SQL}. The findings come last, thus only a row that the other parts refuse
 * asks for them, and one statement reads the links of the analysis one time at most.
 */
const IS_RESULT_SQL = `(shape IN ('zarr', '10x', 'dicom')
    OR ((${EXTENSION_SQL} IN (${literalsSql(NOT_A_RESULT_EXTENSIONS)})) IS NOT TRUE
        AND lower(${NAME_SQL}) NOT IN (${literalsSql(NOT_A_RESULT_NAMES)})
        AND path !~ '^(${CONVERSATION_SESSIONS_ROOT}|${REPORT_SESSIONS_ROOT})/[^/]+/(scripts|derived)/')
    OR (SELECT paths FROM named) ? path)`;

/** The filters, the sort, and the window of {@link queryArtifactPage}. A filter that is absent selects each row. */
export type ArtifactPageQuery = {
    runId?: string;
    stepId?: string;
    fileType?: string;
    /** A part of the path, with no regard to case. Each character matches only itself. */
    q?: string;
    /** The whole path, with case. It selects the one row of that path. */
    path?: string;
    /**
     * The path of a folder, with case and with no `/` at its end, which the caller makes sure of. It selects each file
     * below it at any depth, for example the files of a dataset.
     */
    under?: string;
    /** The role of the row. `step_output` selects the outputs of the steps but their summaries, and each session file. */
    role?: ArtifactRole;
    /**
     * Extensions in lower case, with no dot. A row is selected when the extension of its path is a member. A row with
     * no extension never matches, and an empty list selects each row. The read compares the members as they are.
     */
    extensions?: readonly string[];
    sort: ArtifactPageSort;
    limit: number;
    offset: number;
};

/** One file of {@link queryArtifactPage}. */
export type ArtifactPageEntry = {
    /** Workspace-root-relative path (`runs/{runId}/{stepId}/output/de.csv`). */
    path: string;
    /** The key of the file in the storage of the host. `null` before the host stored it. */
    fileKey: string | null;
    /** Bytes. `null` for a synthesis whose size nobody recorded. */
    size: number | null;
    fileType: string | null;
    role: ArtifactRole;
    ownerKind: ArtifactOwnerKind;
    runId: string | null;
    stepId: string | null;
    /** The thread that owns the file. `null` for each owner but a thread. */
    threadId: string | null;
    createdAt: string;
    /** The template that rendered the file: a script that `run_template` wrote. `null` for every other file. */
    template: ArtifactTemplate | null;
    /** The folder dataset that the entry is. `null` for a file, and for an `indexed` item. */
    readonly dataset: Dataset | null;
    /** The path of the target below the analysis. `null` for each file but a link of a step. */
    linkTarget: string | null;
    /** Whether a person opens the file as a result. A script, a log, or a working file that no finding names is none. */
    isResult: boolean;
};

/** The count of the selected rows that have one extension. */
export type ArtifactExtensionCount = {
    /** The extension in lower case with no dot, or `null` for the rows that have no extension. */
    extension: string | null;
    count: number;
};

/** One page of the files, and the count of the rows that the filters select. */
export type ArtifactPage = {
    entries: ArtifactPageEntry[];
    total: number;
    /** The count of the selected rows that are results. */
    results: number;
    /** The selected rows by extension, in the order of the extension with `null` last. The counts sum to `total`. */
    extensionCounts: ArtifactExtensionCount[];
};

/**
 * One page of the files of an analysis, and the counts of the rows that the filters select. One statement reads the two,
 * thus they are of one snapshot and they always agree. The statement gives one row for each entry of the page, and only
 * the first of them has the counts by extension. A page with no entry gives one row with the counts only. `total` and
 * `results` are sums over the extensions. The cost grows with the outputs of the one analysis, because the counts read
 * each filtered row.
 */
export function queryArtifactPage(pool: Querier, analysisId: string, query: ArtifactPageQuery): ResultAsync<ArtifactPage, DbError> {
    return tryQuery("outputs.queryArtifactPage", async () => {
        const values: unknown[] = [analysisId];
        const conditions = ["analysis_id = $1"];
        const bind = (value: unknown): string => {
            values.push(value);
            return `$${values.length}`;
        };
        if (query.runId !== undefined) conditions.push(`run_id = ${bind(query.runId)}`);
        if (query.stepId !== undefined) conditions.push(`step_id = ${bind(query.stepId)}`);
        if (query.fileType !== undefined) conditions.push(`artifact_type = ${bind(query.fileType)}`);
        // `LIKE` would turn `%` and `_` of the input into wildcards.
        if (query.q !== undefined) conditions.push(`strpos(lower(${BY_PATH}), lower(${bind(query.q)}::text)) > 0`);
        if (query.path !== undefined) conditions.push(`path = ${bind(query.path)}`);
        // The cast gives `||` a type: PostgreSQL cannot resolve it between a parameter and a literal.
        if (query.under !== undefined) conditions.push(belowSql("path", `${bind(query.under)}::text`));
        if (query.role !== undefined) conditions.push(`${ROLE_SQL} = ${bind(query.role)}`);
        if (query.extensions !== undefined && query.extensions.length > 0) {
            conditions.push(`${EXTENSION_SQL} = ANY(${bind([...query.extensions])}::text[])`);
        }
        const where = conditions.join(" AND ");
        // `path` is unique in one analysis, thus it breaks each tie and two pages never overlap.
        const order = query.sort === "recent" ? `created_at DESC, ${BY_PATH}` : BY_PATH;

        const { rows } = await pool.query<
            { extension_counts: (ArtifactExtensionCount & { results: number })[] | null } & (
                | { path: null }
                | ({
                      path: string;
                      file_key: string | null;
                      artifact_type: string | null;
                      role: ArtifactRole;
                      run_id: string | null;
                      step_id: string | null;
                      owner_kind: ArtifactOwnerKind;
                      thread_id: string | null;
                      created_at: Date;
                      template: unknown;
                      link_target: string | null;
                      is_result: boolean;
                  } & (DatasetRow | { shape: "file" | "indexed"; size: string | null; other_files: null }))
            )
        >({
            // The counts come from a subquery and not from a column of the join, thus the sort does not copy them on each row.
            text: `WITH ${NAMED_PATHS_SQL},
                   counts AS (
                       SELECT json_agg(json_build_object('extension', extension, 'count', n, 'results', results) ORDER BY extension) AS extension_counts
                       FROM (SELECT ${EXTENSION_SQL} AS extension, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE ${IS_RESULT_SQL})::int AS results
                             FROM cortex_outputs WHERE ${where} GROUP BY 1) AS by_extension)
                   SELECT CASE WHEN row_number() OVER (ORDER BY ${order}) = 1 THEN (SELECT extension_counts FROM counts) END AS extension_counts,
                          path, file_key, size_bytes AS size, artifact_type, ${ROLE_SQL} AS role, ${OWNER_KIND_SQL} AS owner_kind,
                          run_id, step_id, thread_id, created_at, template, link_target, shape, members, ${IS_RESULT_SQL} AS is_result,
                          CASE WHEN shape IN ('zarr', '10x', 'dicom') THEN ${otherFilesSql("analysis")} END AS other_files
                   FROM counts
                   LEFT JOIN (SELECT * FROM cortex_outputs WHERE ${where} ORDER BY ${order} LIMIT ${bind(query.limit)} OFFSET ${bind(query.offset)}) AS d ON true
                   ORDER BY ${order}`,
            values,
        });
        const counts = rows[0]?.extension_counts ?? [];
        return {
            entries: rows.flatMap((r) =>
                r.path === null
                    ? []
                    : [
                          {
                              path: r.path,
                              fileKey: r.file_key,
                              size: r.size === null ? null : Number(r.size),
                              fileType: r.artifact_type,
                              role: r.role,
                              ownerKind: r.owner_kind,
                              runId: r.run_id,
                              stepId: r.step_id,
                              threadId: r.thread_id,
                              createdAt: r.created_at.toISOString(),
                              // A row that no schema of a template admits is a file with no template, as `queryStepTemplateArtifacts` reads it.
                              template: ArtifactTemplateSchema.safeParse(r.template).data ?? null,
                              dataset: r.other_files === null ? null : datasetOf(r),
                              linkTarget: r.link_target,
                              isResult: r.is_result,
                          },
                      ],
            ),
            total: sumOf(counts.map((c) => c.count)),
            results: sumOf(counts.map((c) => c.results)),
            extensionCounts: counts.map((c) => ({ extension: c.extension, count: c.count })),
        };
    });
}

/** The run and the step that wrote one path. Both are `null` for a file of a session, and the step for a synthesis. */
export type ArtifactOrigin = {
    /** Workspace-root-relative path (`runs/{runId}/{stepId}/output/de.csv`). */
    path: string;
    runId: string | null;
    stepId: string | null;
    /** Bytes. `null` for a member of a folder dataset, and for a synthesis whose size nobody recorded. */
    size: number | null;
};

/**
 * The run, the step, and the size of each path of a list that has a file of the analysis. A path below a folder dataset
 * of a step gives the run and the step of the dataset, and no size, only when it is a member of the dataset. A path with
 * no file and a text that is no path of a file have no entry, and the order of the entries is not defined. A list with no
 * path gives `[]` and sends no statement.
 */
export function queryArtifactOrigins(pool: Querier, analysisId: string, paths: readonly string[]): ResultAsync<ArtifactOrigin[], DbError> {
    return eachPage([...new Set(paths.filter(isItemPath))], (page) =>
        tryQuery("outputs.queryArtifactOrigins", async () => {
            const result = await pool.query<{
                path: string;
                item: string;
                shape: "file" | DatasetKind;
                any_slice_name: boolean;
                run_id: string | null;
                step_id: string | null;
                size: string | null;
            }>({
                text: `SELECT k.path, i.path AS item, i.shape, i.any_slice_name, i.run_id, i.step_id, i.size_bytes AS size
                       FROM unnest($2::text[]) AS k(path)
                       CROSS JOIN LATERAL (${nearestOutputSql("$1")}) AS i`,
                values: [analysisId, page],
            });
            return result.rows.filter(namesFile).map((r) => ({
                path: r.path,
                runId: r.run_id,
                stepId: r.step_id,
                size: r.item === r.path && r.size !== null ? Number(r.size) : null,
            }));
        }),
    ).map((pages) => pages.flat());
}

/** The count of the outputs of one run. */
export type RunArtifactCount = {
    runId: string;
    count: number;
    /** The count of those outputs that are results. */
    results: number;
};

/**
 * The count of the outputs of each run of a list: the `total` of {@link queryArtifactPage} for that run and `role`. A run
 * with none has no entry, and a caller reads it as 0. The run-completed card and a list of runs count `step_output`.
 */
export function countArtifactsByRuns(
    pool: Querier,
    analysisId: string,
    runIds: readonly string[],
    role: ArtifactRole | undefined,
): ResultAsync<RunArtifactCount[], DbError> {
    return eachPage([...new Set(runIds)], (page) =>
        tryQuery("outputs.countArtifactsByRuns", async () => {
            const result = await pool.query<{ run_id: string; n: number; results: number }>({
                text: `WITH ${NAMED_PATHS_SQL}
                       SELECT run_id, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE ${IS_RESULT_SQL})::int AS results FROM cortex_outputs
                       WHERE analysis_id = $1 AND run_id = ANY($2::text[]) AND ($3::text IS NULL OR ${ROLE_SQL} = $3)
                       GROUP BY run_id`,
                values: [analysisId, page, role ?? null],
            });
            return result.rows.map((r) => ({ runId: r.run_id, count: r.n, results: r.results }));
        }),
    ).map((pages) => pages.flat());
}

/** Write the external id of each file of a list that has an output of a file. The last entry of a path wins. */
export function setArtifactIds(
    pool: Querier,
    analysisId: string,
    ids: readonly { readonly path: string; readonly artifactId: string }[],
): ResultAsync<void, DbError> {
    // One statement can change a row only once.
    const lastOfPath = [...new Map(ids.map((id) => [id.path, id] as const)).values()];
    return eachPage(lastOfPath, (page) =>
        tryMutation("outputs.setArtifactIds", async () => {
            await pool.query({
                text: `UPDATE cortex_outputs AS i SET artifact_id = c.artifact_id
                       FROM unnest($2::text[], $3::text[]) AS c(path, artifact_id)
                       WHERE i.analysis_id = $1 AND i.path = c.path AND i.origin IN ('step', 'thread', 'analysis')
                         AND i.shape = 'file'`,
                values: [analysisId, page.map((id) => id.path), page.map((id) => id.artifactId)],
            });
        }),
    ).map(() => undefined);
}

/** A querier with untyped rows: the pool of a tool that reads its rows by name. */
type RowQuerier = { query(queryTextOrConfig: string | QueryConfig, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };

/** The summary of each step of a run, by step id. A step with no summary has no entry. */
export function queryStepSummaryPaths(pool: RowQuerier, resourceId: string, runId: string): ResultAsync<Map<string, string>, DbError> {
    return tryQuery("outputs.queryStepSummaryPaths", async () => {
        const result = await pool.query({
            text: `SELECT step_id, path FROM cortex_outputs WHERE analysis_id = $1 AND run_id = $2 AND role = 'summary'`,
            values: [resourceId, runId],
        });
        return new Map(
            result.rows.flatMap((row) => (typeof row.step_id === "string" && typeof row.path === "string" ? [[row.step_id, row.path] as const] : [])),
        );
    });
}

/** One script of a step that a template rendered, with the template. */
export type StepTemplateArtifact = {
    /** Workspace-root-relative path of the script. */
    readonly path: string;
    readonly template: ArtifactTemplate;
};

/** The scripts of a step that `run_template` wrote, in path order. A row whose template does not parse is left out. */
export function queryStepTemplateArtifacts(pool: Querier, resourceId: string, runId: string, stepId: string): ResultAsync<StepTemplateArtifact[], DbError> {
    return tryQuery("outputs.queryStepTemplateArtifacts", async () => {
        const result = await pool.query<{ path: string; template: unknown }>({
            text: `SELECT path, template FROM cortex_outputs
                   WHERE analysis_id = $1 AND run_id = $2 AND step_id = $3 AND template IS NOT NULL
                   ORDER BY ${BY_PATH}`,
            values: [resourceId, runId, stepId],
        });
        return result.rows.flatMap((row) => {
            const template = ArtifactTemplateSchema.safeParse(row.template);
            return template.success ? [{ path: row.path, template: template.data }] : [];
        });
    });
}
