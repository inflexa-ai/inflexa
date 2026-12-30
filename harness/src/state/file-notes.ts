/**
 * The words of agents about files, groups, and dimensions.
 *
 * `cortex_file_notes` holds the words about one file or one dataset: on the key of its file, or on an output that has no
 * key. Its writer is an analysis or the profile of a drive, a key has at most one row, and the last writer wins.
 * `cortex_group_notes` holds the words about a group or a dimension of an analysis or of a drive.
 *
 * Each write goes in pages of at most {@link ITEM_PAGE_ROWS} notes, and each statement commits alone on a pool. A write
 * removes each control, separator, and bidi format character from the free text ({@link cleanText}), because a search
 * gives that text to the agents of the other analyses of a project.
 *
 * A group note of an index root can have no words: the facts of a scan write it ({@link writeFactsGroups}), and so does a
 * profile for a group that no agent described. It has no embedding.
 *
 * A replace of the notes of a profile locks words with more than one statement in one transaction. Thus it first takes
 * each key whose words it can change, also a key with no row, in one statement and in the order below (see
 * `LOCK_REPLACED_WORDS`), and after that statement it waits for no lock of a word. Else the end of a profile can deadlock
 * with another end, or with the words of a step.
 *
 * Order of the row locks. A statement takes: the record of the analysis or the profile row of the drive; then the
 * output rows, by path; then the words, those on keys by `file_key COLLATE "C"` and those on outputs by path; then the
 * group notes, by key; then the listed rows, by path. A removal of a drive locks the profile row first, thus it waits for
 * each statement of a replace of that drive. {@link upsertStepNotes} holds the output row while it selects the place of
 * the words, and `recordStoredFiles` moves the words that such a write put on the output.
 */

import { err, ok, okAsync, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import type { DataProfileVariationPlace } from "../contracts/data-profile.js";
import { FILE_KIND_IDS, type FileNote } from "../contracts/file-notes.js";
import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import { presentFirst } from "../lib/present.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import type { Querier } from "./db.js";
import {
    cleanColumns,
    cleanText,
    eachPage,
    isFileKey,
    isItemPath,
    ITEM_PAGE_ROWS,
    outsideFoldersSql,
    pagesOf,
    sumOf,
    type AnalysisOwner,
    type Written,
} from "./file-rows.js";
import { ROOT_SHARE } from "./listed-files.js";
import { RECORD_OF_ANALYSIS } from "./outputs.js";
import { rightsSql, type ListingSql } from "./word-rights.js";

export type StepRef = { readonly runId: string; readonly stepId: string; readonly stepTitle: string };

export type GroupNote = {
    readonly target: "group";
    readonly key: string;
    readonly name: string;
    readonly pattern: string;
    readonly files: number;
    /** `null`: no agent described the group yet. */
    readonly note: FileNote | null;
    /** The header of one file of the group. `null`: nobody read one. */
    readonly header: { readonly path: string; readonly columns: readonly string[] } | null;
};

export type DimensionNote = {
    readonly target: "dimension";
    readonly key: string;
    readonly name: string;
    readonly seenIn: readonly DataProfileVariationPlace[];
};

/** Words that a step, a run, or a chat wrote. A `path` is that of an output. */
export type StepNote =
    | { readonly target: "item"; readonly path: string; readonly note: FileNote }
    /** The summary of a step or the synthesis of a run. The role is on the output. */
    | { readonly target: "text"; readonly path: string; readonly words: string }
    | (GroupNote & { readonly step: StepRef });

/** Words that the profile of a drive wrote. */
export type ProfileNote = { readonly target: "item"; readonly fileKey: string; readonly note: FileNote } | GroupNote | DimensionNote;

export type NoteWrite<N extends StepNote | ProfileNote = StepNote | ProfileNote> = {
    readonly note: N;
    /** `null`: the embedding failed, or the write sends none. A search finds the file by its path and its columns. */
    readonly embedding: readonly number[] | null;
    /** The digest of the embedded text. `null`: the note has no text to embed, or its writer keeps no digest. */
    readonly textDigest: string | null;
};

/** The place of the row of a note: the path or the file key of an item, else the key of the group or the dimension. */
function placeOf(note: StepNote | ProfileNote): string {
    if (note.target === "group" || note.target === "dimension") return note.key;
    return "fileKey" in note ? note.fileKey : note.path;
}

function identityOf(target: string, place: string): string {
    return `${target}\u0000${place}`;
}

/** The identity of a note as one string, the key of {@link queryEmbeddedDigests}. */
export function noteKeyOf(note: StepNote | ProfileNote): string {
    return identityOf(note.target === "text" ? "item" : note.target, placeOf(note));
}

/** Each text of the facts of a dimension, keys and values, at each depth. */
function cleanFacts(value: unknown): unknown {
    if (typeof value === "string") return cleanText(value);
    if (isUnknownArray(value)) return value.map(cleanFacts);
    const record = parseUnknownRecord(value);
    if (record !== undefined) return Object.fromEntries(Object.entries(record).map(([key, inner]) => [cleanText(key), cleanFacts(inner)]));
    return value;
}

function wordsOf(note: FileNote | null): Record<string, unknown> {
    if (note === null) return {};
    return { words: cleanText(note.description), kind: note.kind, watch_out: note.watchOut === undefined ? null : cleanText(note.watchOut) };
}

/** The row of a note. A column that the target does not have is absent, thus it is `NULL`. */
function recordOf({ note, embedding, textDigest }: NoteWrite): Record<string, unknown> {
    const shared = { target: note.target, embedding, text_digest: textDigest };
    switch (note.target) {
        case "item":
            return {
                ...shared,
                ...wordsOf(note.note),
                title: cleanText(note.note.title ?? "").trim() || null,
                file_key: "fileKey" in note ? note.fileKey : undefined,
                path: "fileKey" in note ? undefined : note.path,
            };
        case "text":
            return { ...shared, path: note.path, words: cleanText(note.words) };
        case "group": {
            const columns = note.header === null ? null : cleanColumns(note.header.columns);
            const header = note.header !== null && columns !== null && isItemPath(note.header.path) ? { path: note.header.path, columns } : null;
            const step = "step" in note ? note.step : undefined;
            return {
                ...shared,
                ...wordsOf(note.note),
                key: note.key,
                name: cleanText(note.name),
                pattern: cleanText(note.pattern),
                files: note.files,
                header_path: header?.path,
                header_columns: header?.columns,
                run_id: step?.runId,
                step_id: step?.stepId,
                step_title: step === undefined ? undefined : cleanText(step.stepTitle),
            };
        }
        case "dimension":
            return { ...shared, key: note.key, name: cleanText(note.name), seen_in: cleanFacts(note.seenIn) };
        default: {
            const unhandled: never = note;
            throw new Error(`unhandled target of a note: ${JSON.stringify(unhandled)}`);
        }
    }
}

/** The last write of each place, because one statement can change a row only once. A file key has its own rule. */
function writableNotes<W extends NoteWrite>(writes: readonly W[]): { readonly kept: W[]; readonly refused: number } {
    const accepted = writes.filter(({ note }) => ("fileKey" in note ? isFileKey(note.fileKey) : isItemPath(placeOf(note))));
    const latest = new Map(accepted.map((write) => [noteKeyOf(write.note), write] as const));
    return { kept: [...latest.values()], refused: writes.length - accepted.length };
}

const WORD_FIELDS = ["target", "title", "words", "kind", "watch_out", "text_digest"];

const WORD_RECORD = "target text, title text, words text, kind text, watch_out text, text_digest text, embedding real[]";

const GROUP_FIELDS = [
    "target",
    "key",
    "words",
    "kind",
    "watch_out",
    "name",
    "pattern",
    "files",
    "header_path",
    "header_columns",
    "seen_in",
    "run_id",
    "step_id",
    "step_title",
    "text_digest",
];

const GROUP_RECORD = `target text, key text, words text, kind text, watch_out text, name text, pattern text, files int,
    header_path text, header_columns text[], seen_in jsonb, run_id text, step_id text, step_title text, text_digest text, embedding real[]`;

/** A row with no embedding keeps the stored vector when the two digests are equal. A `NULL` digest equals nothing. */
function setsOf(table: string, fields: readonly string[]): string {
    return `${fields.map((field) => `${field} = EXCLUDED.${field}`).join(", ")},
        embedding = CASE WHEN EXCLUDED.embedding IS NULL AND EXCLUDED.text_digest = ${table}.text_digest
            THEN ${table}.embedding ELSE EXCLUDED.embedding END,
        generation = EXCLUDED.generation, updated_at = now()`;
}

/**
 * The condition of a write of the replace `generation` of the drive `$1`: the profile row holds no newer generation. It
 * holds a share lock on the row for the rest of the statement, thus the start of a newer replace waits for the
 * statement, and each statement that begins after that start writes nothing.
 */
function generationHeld(generation: string): string {
    return `EXISTS (SELECT FROM cortex_index_root_profiles WHERE index_root_id = $1 AND notes_generation <= ${generation} FOR SHARE)`;
}

/**
 * The write of one page of the words of the steps: `$1` the analysis, `$2` its project, `$3` the rows. One statement
 * reads the key of each output under the lock of its row, and it writes on the key, else on the output.
 * The array gives the planner a page-sized index condition when it lacks statistics for the outputs.
 */
const UPSERT_STEP_WORDS = `WITH ${RECORD_OF_ANALYSIS},
    input AS (SELECT * FROM json_to_recordset($3::json) AS r(path text, ${WORD_RECORD})),
    held AS (
        SELECT o.path, o.file_key FROM cortex_outputs o
        WHERE o.analysis_id = $1 AND o.path = ANY(ARRAY(SELECT path FROM input))
        ORDER BY o.path FOR NO KEY UPDATE),
    keyed AS (
        INSERT INTO cortex_file_notes AS n (file_key, analysis_id, ${WORD_FIELDS.join(", ")}, embedding)
        SELECT DISTINCT ON (h.file_key COLLATE "C") h.file_key, $1, ${WORD_FIELDS.map((field) => `r.${field}`).join(", ")}, r.embedding::vector
        FROM input r JOIN held h ON h.path = r.path
        WHERE h.file_key IS NOT NULL
        ORDER BY h.file_key COLLATE "C", r.path COLLATE "C"
        ON CONFLICT (file_key) DO UPDATE SET
            analysis_id = EXCLUDED.analysis_id, index_root_id = NULL, ${setsOf("n", WORD_FIELDS)}
        RETURNING 1),
    unkeyed AS (
        INSERT INTO cortex_file_notes AS n (analysis_id, path, ${WORD_FIELDS.join(", ")}, embedding)
        SELECT $1, h.path, ${WORD_FIELDS.map((field) => `r.${field}`).join(", ")}, r.embedding::vector
        FROM input r JOIN held h ON h.path = r.path
        WHERE h.file_key IS NULL
        ORDER BY h.path COLLATE "C"
        ON CONFLICT (analysis_id, path) DO UPDATE SET ${setsOf("n", WORD_FIELDS)}
        RETURNING 1)
    SELECT (SELECT count(*) FROM input WHERE path IN (SELECT path FROM held))::int AS written,
           (SELECT count(*) FROM input WHERE path NOT IN (SELECT path FROM held))::int AS missing`;

/** The write of one page of the group notes of an analysis: `$1` the analysis, `$2` its project, `$3` the rows. */
const UPSERT_STEP_GROUPS = `WITH ${RECORD_OF_ANALYSIS}
    INSERT INTO cortex_group_notes AS n (owner_id, owner_kind, ${GROUP_FIELDS.join(", ")}, embedding)
    SELECT $1, 'analysis', ${GROUP_FIELDS.map((field) => `r.${field}`).join(", ")}, r.embedding::vector
    FROM json_to_recordset($3::json) AS r(${GROUP_RECORD})
    ORDER BY r.key COLLATE "C"
    ON CONFLICT (owner_id, owner_kind, target, key) DO UPDATE SET ${setsOf("n", GROUP_FIELDS)}`;

/**
 * Write the words of a step, a run, or a chat: the words about an output go to its key, else to the output, and a group
 * note goes to the analysis. The last writer wins. A path with no output is skipped and counted in `refused`. The
 * project of the analysis is recorded only when the analysis has no record.
 */
export function upsertStepNotes(
    q: Querier,
    { analysisId, projectId }: Pick<AnalysisOwner, "analysisId" | "projectId">,
    writes: readonly NoteWrite<StepNote>[],
): ResultAsync<Written, DbError> {
    const { kept, refused } = writableNotes(writes);
    const words = kept.filter(({ note }) => note.target !== "group");
    const groups = kept.filter(({ note }) => note.target === "group");
    const wordPages = eachPage(words, (page) =>
        tryMutation("fileNotes.upsertStepWords", async () => {
            const { rows } = await q.query<{ written: number; missing: number }>({
                text: UPSERT_STEP_WORDS,
                values: [analysisId, projectId, JSON.stringify(page.map(recordOf))],
            });
            const counts = presentFirst(rows, "the counts of a write of words");
            return { written: counts.written, refused: counts.missing };
        }),
    );
    return wordPages.andThen((wordCounts) =>
        eachPage(groups, (page) =>
            tryMutation("fileNotes.upsertStepGroups", async () => {
                const { rowCount } = await q.query({ text: UPSERT_STEP_GROUPS, values: [analysisId, projectId, JSON.stringify(page.map(recordOf))] });
                return rowCount ?? 0;
            }),
        ).map((groupCounts) => ({
            written: sumOf(wordCounts.map((count) => count.written)) + sumOf(groupCounts),
            refused: refused + sumOf(wordCounts.map((count) => count.refused)),
        })),
    );
}

/** One page of the words of a profile about files: `$1` the drive, `$2` the rows, `$3` the generation. */
const REPLACE_PROFILE_WORDS = `INSERT INTO cortex_file_notes AS n (file_key, index_root_id, generation, ${WORD_FIELDS.join(", ")}, embedding)
    SELECT r.file_key, $1, $3::bigint, ${WORD_FIELDS.map((field) => `r.${field}`).join(", ")}, r.embedding::vector
    FROM json_to_recordset($2::json) AS r(file_key text, ${WORD_RECORD})
    WHERE ${generationHeld("$3::bigint")}
    ORDER BY r.file_key COLLATE "C"
    ON CONFLICT (file_key) DO UPDATE SET analysis_id = NULL, index_root_id = EXCLUDED.index_root_id, ${setsOf("n", WORD_FIELDS)}`;

/** One page of the group and dimension notes of a profile: `$1` the drive, `$2` the rows, `$3` the generation. */
const REPLACE_PROFILE_GROUPS = `INSERT INTO cortex_group_notes AS n (owner_id, owner_kind, ${GROUP_FIELDS.join(", ")}, embedding, generation)
    SELECT $1, 'index_root', ${GROUP_FIELDS.map((field) => `r.${field}`).join(", ")}, r.embedding::vector, $3::bigint
    FROM json_to_recordset($2::json) AS r(${GROUP_RECORD})
    WHERE ${generationHeld("$3::bigint")}
    ORDER BY r.key COLLATE "C"
    ON CONFLICT (owner_id, owner_kind, target, key) DO UPDATE SET ${setsOf("n", GROUP_FIELDS)}`;

/**
 * The words `w` that {@link deleteOlderSql} can delete: a profile of any drive wrote them before the generation
 * `generation`, and the drive `$1` lists their key outside the folders `folders`, because no profile describes a file in
 * one.
 *
 * The folders are tested only for the keys with older words: a scalar subquery of each such word reads the listed files
 * by the key alone. Thus no plan reads the files of the drive for each word, also with no statistics.
 */
function olderWordsSql(generation: string, folders: string): string {
    return `w.file_key = ANY(ARRAY(SELECT file_key FROM cortex_listed_files WHERE index_root_id = $1 AND file_key IS NOT NULL))
          AND w.index_root_id IS NOT NULL AND w.generation < ${generation}::bigint
          AND (SELECT bool_or(l.index_root_id = $1 AND ${outsideFoldersSql("l.path", folders)}) FROM cortex_listed_files l WHERE l.file_key = w.file_key)`;
}

/**
 * The lock of each key whose words a replace of the drive `$1` can change, in one statement and in the order of the keys:
 * the keys of its new notes `$2`, and those of {@link olderWordsSql} for the generation `$3` and the folders `$4`. The
 * second part is empty when `$5` is true, for a replace that keeps the older words. It does nothing when the profile row
 * holds a newer generation.
 *
 * Only an insert locks a key with no row, thus each key goes through one, and a row that exists is locked and does not
 * change. A new note of a key with no row goes in with no vector and no digest, and the page after it writes both. A key
 * of an older word only goes in with empty words, and only when its row went during the statement. The statement gives
 * these keys, and {@link DELETE_RETURNED_WORDS} deletes their rows, thus a row that went stays gone.
 */
const LOCK_REPLACED_WORDS = `WITH noted AS (SELECT * FROM json_to_recordset($2::json) AS r(file_key text, ${WORD_RECORD})),
    wanted AS (
        SELECT file_key, target, title, words, kind, watch_out FROM noted
        UNION ALL
        SELECT w.file_key, 'item', NULL, '', 'other', NULL FROM cortex_file_notes w
        WHERE NOT $5::boolean AND ${olderWordsSql("$3", "$4")} AND w.file_key NOT IN (SELECT file_key FROM noted)),
    inserted AS (
        INSERT INTO cortex_file_notes (file_key, index_root_id, generation, target, title, words, kind, watch_out)
        SELECT file_key, $1, $3::bigint, target, title, words, kind, watch_out FROM wanted
        WHERE ${generationHeld("$3::bigint")}
        ORDER BY file_key COLLATE "C"
        ON CONFLICT (file_key) DO UPDATE SET file_key = EXCLUDED.file_key WHERE false
        RETURNING file_key)
    SELECT file_key FROM inserted WHERE file_key NOT IN (SELECT file_key FROM noted)`;

/** The rows that {@link LOCK_REPLACED_WORDS} put back: `$1` their keys, `$2` the generation of the replace. */
const DELETE_RETURNED_WORDS = "DELETE FROM cortex_file_notes WHERE file_key = ANY($1::text[]) AND generation = $2::bigint";

/**
 * The end of a replace of the drive `$1` with the generation `$2`: delete the older group and dimension notes of the
 * drive, and the words of {@link olderWordsSql} for the output folders `$3`. It deletes nothing when the profile row
 * holds a newer generation. Words of a step have no generation. The `EXISTS` is inside the choice of the words, thus the
 * profile row is locked before the first word. `wordLock` is the locking clause of the words.
 */
function deleteOlderSql(wordLock: string): string {
    return `WITH chosen AS (
        SELECT w.file_key FROM cortex_file_notes w
        WHERE ${generationHeld("$2::bigint")} AND ${olderWordsSql("$2", "$3")}
        ORDER BY w.file_key COLLATE "C" ${wordLock}),
    words AS (DELETE FROM cortex_file_notes n USING chosen c WHERE n.file_key = c.file_key RETURNING 1),
    held_groups AS (
        SELECT owner_id, owner_kind, target, key FROM cortex_group_notes
        WHERE owner_id = $1 AND owner_kind = 'index_root' AND (generation IS NULL OR generation < $2::bigint) AND ${generationHeld("$2::bigint")}
          AND (SELECT count(*) FROM words) >= 0
        ORDER BY key COLLATE "C", target FOR UPDATE),
    groups AS (
        DELETE FROM cortex_group_notes n USING held_groups h
        WHERE n.owner_id = h.owner_id AND n.owner_kind = h.owner_kind AND n.target = h.target AND n.key = h.key
        RETURNING 1)
    SELECT ((SELECT count(*) FROM groups) + (SELECT count(*) FROM words))::int AS deleted`;
}

/** For a transaction that holds no lock of a word: it waits for each older word that another writer holds. */
const DELETE_OLDER_WAITS = deleteOlderSql("FOR UPDATE");

/**
 * For a replace, after `LOCK_REPLACED_WORDS`, which locked each older word that was there. Thus a word that another writer
 * holds now became one of them later. It is left to that writer, because a wait for it can deadlock.
 */
const DELETE_OLDER_SKIPS = deleteOlderSql("FOR UPDATE SKIP LOCKED");

function deleteOlder(q: Querier, text: string, indexRootId: string, generation: string, outputFolders: readonly string[]): ResultAsync<number, DbError> {
    return tryMutation("fileNotes.deleteOlderProfile", async () => {
        const { rows } = await q.query<{ deleted: number }>({ text, values: [indexRootId, generation, outputFolders] });
        return presentFirst(rows, "the count of a delete").deleted;
    });
}

/** The delete of the older notes for the completion of a drive with no file to describe, which holds no lock of a word. */
export function deleteOlderProfileNotes(q: Querier, indexRootId: string, generation: string, outputFolders: readonly string[]): ResultAsync<number, DbError> {
    return deleteOlder(q, DELETE_OLDER_WAITS, indexRootId, generation, outputFolders);
}

/** What a replace of the notes of a profile did: the notes that it wrote, skipped, and deleted, and its generation. */
export type NotesReplaced = Written & { readonly deleted: number; readonly generation: string };

/**
 * The start of a replace: take a generation from the sequence, and set it on the profile row when it is newer than the
 * one of the row. One statement does both, thus no replace of the drive takes a generation and sets the row in a
 * different order than another one.
 */
const START_REPLACE = `WITH taken AS (SELECT nextval('cortex_notes_generation') AS generation),
    record AS (
        UPDATE cortex_index_root_profiles SET notes_generation = GREATEST(notes_generation, taken.generation)
        FROM taken WHERE index_root_id = $1 RETURNING 1)
    SELECT taken.generation::text AS generation, (SELECT count(*) FROM record)::int AS records FROM taken`;

function writeProfilePage(q: Querier, indexRootId: string, generation: string, writes: readonly NoteWrite<ProfileNote>[]): ResultAsync<number, DbError> {
    const write = (text: string) => (page: NoteWrite<ProfileNote>[]) =>
        tryMutation("fileNotes.replaceProfile.write", async () => {
            const { rowCount } = await q.query({ text, values: [indexRootId, JSON.stringify(page.map(recordOf)), generation] });
            return rowCount ?? 0;
        });
    return eachPage(
        writes.filter(({ note }) => note.target === "item"),
        write(REPLACE_PROFILE_WORDS),
    ).andThen((words) =>
        eachPage(
            writes.filter(({ note }) => note.target !== "item"),
            write(REPLACE_PROFILE_GROUPS),
        ).map((groups) => sumOf(words) + sumOf(groups)),
    );
}

async function replace(
    q: Querier,
    indexRootId: string,
    pages: Iterable<readonly NoteWrite<ProfileNote>[]> | AsyncIterable<readonly NoteWrite<ProfileNote>[]>,
    keepsOlder: boolean,
    outputFolders: readonly string[],
): Promise<Result<NotesReplaced, DbError>> {
    const generation = await tryMutation("fileNotes.replaceProfile.start", async () => {
        const { rows } = await q.query<{ generation: string; records: number }>({ text: START_REPLACE, values: [indexRootId] });
        const started = presentFirst(rows, "the generation of a replace");
        if (started.records === 0) throw new Error(`the drive of the replace has no profile row: ${indexRootId}`);
        return started.generation;
    });
    if (generation.isErr()) return err(generation.error);
    const writable: ReturnType<typeof writableNotes<NoteWrite<ProfileNote>>>[] = [];
    for await (const page of pages) writable.push(writableNotes(page));
    // One key can be in two pages, and one statement can insert a key only once.
    const noted = writableNotes(writable.flatMap(({ kept }) => kept.filter(({ note }) => note.target === "item"))).kept;
    const locked = await tryMutation("fileNotes.replaceProfile.lock", async () => {
        const records = JSON.stringify(noted.map(({ note }) => recordOf({ note, embedding: null, textDigest: null })));
        const values = [indexRootId, records, generation.value, outputFolders, keepsOlder];
        const { rows } = await q.query<{ file_key: string }>({ text: LOCK_REPLACED_WORDS, values });
        if (rows.length > 0) await q.query({ text: DELETE_RETURNED_WORDS, values: [rows.map((row) => row.file_key), generation.value] });
    });
    if (locked.isErr()) return err(locked.error);
    let written = 0;
    let refused = 0;
    for (const { kept, refused: skipped } of writable) {
        const result = await writeProfilePage(q, indexRootId, generation.value, kept);
        if (result.isErr()) return err(result.error);
        written += result.value;
        refused += skipped;
    }
    if (keepsOlder) return ok({ deleted: 0, generation: generation.value, written, refused });
    const deleted = await deleteOlder(q, DELETE_OLDER_SKIPS, indexRootId, generation.value, outputFolders);
    if (deleted.isErr()) return err(deleted.error);
    return ok({ deleted: deleted.value, generation: generation.value, written, refused });
}

/**
 * Replace the notes of the profile of a drive with the notes of the pages. The end of a profile runs it in its transaction,
 * thus the caller makes each vector before it: no request to the embedding provider can hold the locks of the words.
 *
 * The replace takes a new generation and sets it on the profile row at its start, also when it gives no page. With no
 * row the start fails. It reads each page before its first write, because it locks the keys of all pages first. A page
 * writes only while the row holds no newer generation. The words about a file replace the words that its key has, of any
 * writer. At the end, when no newer replace started, the older notes go: see
 * `DELETE_OLDER_SKIPS`. The caller sets `keepsOlder` when its listing does not prove that the other files are gone, and it
 * gives in `outputFolders` the folders, below the root, whose files the profile does not describe. An error stops the
 * replace before its delete, and a throw of `pages` stops it before its first write.
 */
export function replaceProfileNotes(
    q: Querier,
    indexRootId: string,
    pages: Iterable<readonly NoteWrite<ProfileNote>[]> | AsyncIterable<readonly NoteWrite<ProfileNote>[]>,
    opts: { readonly keepsOlder?: boolean; readonly outputFolders?: readonly string[] } = {},
): ResultAsync<NotesReplaced, DbError> {
    return new ResultAsync(replace(q, indexRootId, pages, opts.keepsOlder ?? false, opts.outputFolders ?? []));
}

/** The words of a profile about one listed file of a drive. `isDataset` is true for a folder. */
export type ProfileWords = { readonly path: string; readonly fileKey: string; readonly isDataset: boolean; readonly note: FileNote };

const WordRowSchema = z.object({
    path: z.string(),
    title: z.string().nullable(),
    words: z.string(),
    kind: z.enum(FILE_KIND_IDS),
    watch_out: z.string().nullable(),
});

function fileNoteOf({ title, words, kind, watch_out }: Omit<z.infer<typeof WordRowSchema>, "path">): FileNote {
    const note: FileNote = { description: words, kind };
    if (title !== null) note.title = title;
    if (watch_out !== null) note.watchOut = watch_out;
    return note;
}

const ProfileWordRowSchema = WordRowSchema.extend({ file_key: z.string(), shape: z.string() });

/**
 * The words of a profile on the listed file `l`. The `OFFSET 0` makes the join read them one file at a time. Else, with
 * no statistics, a page hashes the notes and sorts each listed file after the path before.
 */
const PROFILE_WORDS_OF_FILE = `CROSS JOIN LATERAL (SELECT title, words, kind, watch_out, embedding, text_digest FROM cortex_file_notes
                                            WHERE file_key = l.file_key AND index_root_id IS NOT NULL OFFSET 0) AS n`;

/**
 * The page of {@link readByPath} of the drive `$1` after the path `$2`. The pair gives the walk of the primary key, and
 * the upper bound stops it at the end of the drive, also when few files have words.
 */
const AFTER_PATH = "(l.index_root_id, l.path) > ($1, $2) AND l.index_root_id <= $1";

/** Read the listed files of a drive in pages in the byte order of the paths. `text` takes the drive, the path before, and the page size. */
async function readByPath<R extends { readonly path: string }>(q: Querier, text: string, indexRootId: string, parse: (row: unknown) => R): Promise<R[]> {
    const all: R[] = [];
    // The check of the table refuses an empty path, and `''` sorts before each other text.
    let after = "";
    for (;;) {
        const { rows } = await q.query({ text, values: [indexRootId, after, ITEM_PAGE_ROWS] });
        const page = rows.map(parse);
        all.push(...page);
        const last = page.at(-1);
        if (page.length < ITEM_PAGE_ROWS || last === undefined) return all;
        after = last.path;
    }
}

/** The words that a profile, also of another drive, wrote on the files that the drive lists, by path. */
export function readProfileWords(q: Querier, indexRootId: string): ResultAsync<ProfileWords[], DbError> {
    return tryQuery("fileNotes.readProfileWords", async () => {
        const rows = await readByPath(
            q,
            `SELECT l.path, l.file_key, l.shape, n.title, n.words, n.kind, n.watch_out
             FROM cortex_listed_files l ${PROFILE_WORDS_OF_FILE}
             WHERE ${AFTER_PATH} ORDER BY l.index_root_id, l.path LIMIT $3`,
            indexRootId,
            (row) => ProfileWordRowSchema.parse(row),
        );
        return rows.map((row) => ({
            path: row.path,
            fileKey: row.file_key,
            isDataset: row.shape === "zarr" || row.shape === "10x" || row.shape === "dicom",
            note: fileNoteOf(row),
        }));
    });
}

/**
 * The digest of each stored vector that a replace of the drive can keep, by {@link noteKeyOf}: of the group and
 * dimension notes of the drive, and of the words of a profile on the keys that it lists.
 */
export function queryEmbeddedDigests(q: Querier, indexRootId: string): ResultAsync<ReadonlyMap<string, string>, DbError> {
    return tryQuery("fileNotes.queryEmbeddedDigests", async () => {
        const digests = new Map<string, string>();
        // No target is empty, thus this pair sorts before each row.
        let after = { target: "", key: "" };
        for (;;) {
            const { rows } = await q.query({
                text: `SELECT target, key, text_digest FROM cortex_group_notes
                       WHERE owner_id = $1 AND owner_kind = 'index_root' AND (target, key) > ($2, $3)
                         AND embedding IS NOT NULL AND text_digest IS NOT NULL
                       ORDER BY target, key LIMIT ${ITEM_PAGE_ROWS}`,
                values: [indexRootId, after.target, after.key],
            });
            const page = rows.map((row) => z.object({ target: z.string(), key: z.string(), text_digest: z.string() }).parse(row));
            for (const { target, key, text_digest } of page) digests.set(identityOf(target, key), text_digest);
            const last = page.at(-1);
            if (page.length < ITEM_PAGE_ROWS || last === undefined) break;
            after = last;
        }
        const words = await readByPath(
            q,
            `SELECT l.path, l.file_key, n.text_digest
             FROM cortex_listed_files l ${PROFILE_WORDS_OF_FILE}
             WHERE ${AFTER_PATH} AND n.embedding IS NOT NULL AND n.text_digest IS NOT NULL
             ORDER BY l.index_root_id, l.path LIMIT $3`,
            indexRootId,
            (row) => z.object({ path: z.string(), file_key: z.string(), text_digest: z.string() }).parse(row),
        );
        for (const { file_key, text_digest } of words) digests.set(identityOf("item", file_key), text_digest);
        return digests;
    });
}

/**
 * Whether a note that holds `generation`, the generation of one replace of the drive, has a text to embed and no vector.
 * A note that a replace with `keepsOlder` kept and did not write holds an older generation, and words of a step hold
 * none, thus neither counts.
 */
export function hasUnembeddedNote(q: Querier, indexRootId: string, generation: string): ResultAsync<boolean, DbError> {
    return tryQuery("fileNotes.hasUnembeddedNote", async () => {
        const { rows } = await q.query<{ found: boolean }>({
            text: `SELECT EXISTS (SELECT FROM cortex_file_notes
                                  WHERE index_root_id = $1 AND generation = $2::bigint AND text_digest IS NOT NULL AND embedding IS NULL)
                       OR EXISTS (SELECT FROM cortex_group_notes
                                  WHERE owner_id = $1 AND owner_kind = 'index_root' AND generation = $2::bigint
                                    AND text_digest IS NOT NULL AND embedding IS NULL) AS found`,
            values: [indexRootId, generation],
        });
        return presentFirst(rows, "the row of an EXISTS").found;
    });
}

/** A group note of an index root that has words. */
export type DescribedGroup = { readonly key: string; readonly name: string; readonly note: FileNote };

const DescribedGroupRowSchema = WordRowSchema.pick({ words: true, kind: true, watch_out: true }).extend({ key: z.string(), name: z.string() });

/**
 * The group notes of an index root that have words and whose key is not in `except`, the newest words first, then by key,
 * at most one page: a drive whose listing never ends keeps each group of its past. No rule of the rights applies.
 */
export function readDescribedGroups(q: Querier, indexRootId: string, except: readonly string[]): ResultAsync<DescribedGroup[], DbError> {
    return tryQuery("fileNotes.readDescribedGroups", async () => {
        const { rows } = await q.query({
            text: `SELECT key, name, words, kind, watch_out FROM cortex_group_notes
                   WHERE owner_id = $1 AND owner_kind = 'index_root' AND target = 'group' AND words IS NOT NULL AND key <> ALL($2::text[])
                   ORDER BY updated_at DESC, key LIMIT ${ITEM_PAGE_ROWS}`,
            values: [indexRootId, except],
        });
        return rows.map((row) => {
            const { key, name, ...words } = DescribedGroupRowSchema.parse(row);
            return { key, name, note: fileNoteOf({ ...words, title: null }) };
        });
    });
}

/** A group of the facts of a scan: a group note with no words. */
export type FactsGroup = Pick<GroupNote, "key" | "name" | "pattern" | "files" | "header">;

/**
 * A condition of a page of a write of the index root `$1`, as SQL from the parameter `at`, with its values. A page that
 * does not hold it writes nothing.
 */
export type PageGuard = { readonly sql: (at: number) => string; readonly values: readonly unknown[] };

/**
 * Whether the group note `alias` of the index root `$1` can be one of a replace that runs: it has the generation `$3` of
 * the save, and the row of the index root is `running`, the only state in which a profile replaces its notes. The save of
 * an attempt has the newest generation of the row when it began. A refresh has one of its own, which no note holds, and
 * no replace runs beside it.
 */
const ofRunningReplace = (alias: string): string => `(${alias}.generation IS NOT DISTINCT FROM $3::bigint
    AND (SELECT p.status FROM cortex_index_root_profiles p WHERE p.index_root_id = $1) = 'running')`;

/**
 * One page of the groups of the facts: `$1` the index root, `$2` the rows, `$3` the generation of the save. It changes a row
 * only with no words, not one of a replace that can run, and only for another content. A new row has no generation, and a
 * changed row keeps its own, thus the next replace of a profile deletes each one that it does not write.
 */
const upsertFactsGroupsSql = (held: PageGuard): string => `INSERT INTO cortex_group_notes AS n
        (owner_id, owner_kind, target, key, name, pattern, files, header_path, header_columns)
    SELECT $1, 'index_root', 'group', r.key, r.name, r.pattern, r.files, r.header_path, r.header_columns
    FROM json_to_recordset($2::json) AS r(${GROUP_RECORD})
    WHERE ${held.sql(4)}
    ORDER BY r.key COLLATE "C"
    ON CONFLICT (owner_id, owner_kind, target, key) DO UPDATE SET
        name = EXCLUDED.name, pattern = EXCLUDED.pattern, files = EXCLUDED.files, header_path = EXCLUDED.header_path,
        header_columns = EXCLUDED.header_columns, updated_at = now()
    WHERE n.words IS NULL AND NOT ${ofRunningReplace("n")}
      AND (n.name, n.pattern, n.files, n.header_path, n.header_columns)
          IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.pattern, EXCLUDED.files, EXCLUDED.header_path, EXCLUDED.header_columns)`;

/** One page of the groups with no words of the index root `$1` whose key is not in `$2`, but not one of a replace that can run. */
const deleteFactsGroupsSql = (held: PageGuard): string => `WITH gone AS (
        SELECT n.key FROM cortex_group_notes n
        WHERE n.owner_id = $1 AND n.owner_kind = 'index_root' AND n.target = 'group' AND n.words IS NULL AND n.key <> ALL($2::text[])
          AND NOT ${ofRunningReplace("n")} AND ${held.sql(4)}
        ORDER BY n.key LIMIT ${ITEM_PAGE_ROWS} FOR UPDATE)
    DELETE FROM cortex_group_notes
    WHERE owner_id = $1 AND owner_kind = 'index_root' AND target = 'group' AND key = ANY(ARRAY(SELECT key FROM gone))`;

/** Whether the group that the listed file `t` of the index root `$1` names has no words: a probe of the primary key. */
const GROUP_HAS_NO_WORDS = `(SELECT n.words FROM cortex_group_notes n
    WHERE n.owner_id = $1 AND n.owner_kind = 'index_root' AND n.target = 'group' AND n.key = t.group_key COLLATE "C") IS NULL`;

/** A file whose header speaks for the group `key`. `path` is below the index root. */
export type GroupHeader = { readonly key: string; readonly path: string };

/**
 * The pairs of the paths `$2` and the keys `$3` whose listed file of the index root `$1` names the key and has the version
 * `$4`. A scalar subquery is one probe of the primary key for each pair.
 */
const HEADERS_IN_GROUP = `SELECT h.key, h.path FROM unnest($2::text[], $3::text[], $4::text[]) AS h(path, key, version)
    WHERE (SELECT t.group_key = h.key AND t.version = h.version FROM cortex_listed_files t WHERE t.index_root_id = $1 AND t.path = h.path)`;

/** Which of `headers` name a listed file of the group that has the version of `versions`. */
function readHeadersInGroup(
    q: Querier,
    indexRootId: string,
    headers: readonly GroupHeader[],
    versions: ReadonlyMap<string, string>,
): ResultAsync<(header: GroupHeader) => boolean, DbError> {
    const versioned = headers.flatMap(({ key, path }) => {
        const version = versions.get(path);
        // A path that breaks the rule is no listed path, and a text value cannot hold a NUL byte.
        return version === undefined || !isItemPath(path) ? [] : [{ key, path, version }];
    });
    const asked = [...new Map(versioned.map((header) => [identityOf(header.key, header.path), header])).values()];
    return eachPage(asked, (page) =>
        tryQuery("fileNotes.readHeadersInGroup", async () => {
            const values = [indexRootId, page.map(({ path }) => path), page.map(({ key }) => key), page.map(({ version }) => version)];
            return (await q.query<GroupHeader>({ text: HEADERS_IN_GROUP, values })).rows;
        }),
    ).map((pages) => {
        const found = new Set(pages.flat().map(({ key, path }) => identityOf(key, path)));
        return ({ key, path }) => found.has(identityOf(key, path));
    });
}

/**
 * Write the groups of the facts of an index root: the group of each listed file, and a group note with no words for each
 * group. A note that has words stays as it is, and a file that names such a group keeps it. Each other file gets the group
 * of `members`, or none. The groups with no words that are not in `groups` go. Each statement is one page that commits
 * alone, and it writes only while `held` holds. `generation` is that of the save: see `ofRunningReplace`.
 *
 * A group note takes a header only from a file of its group that has the version of `versions`, thus a row of the file
 * that gave the header, listed or left, names the group, and the rights on that file shut the header. The files get their
 * groups first: a file can keep the group of its old words, and a departure is recorded after the write of its group.
 * Gives the same test for the headers `ofResult`.
 */
export function writeFactsGroups(
    q: Querier,
    indexRootId: string,
    generation: string,
    held: PageGuard,
    {
        groups,
        members,
        versions,
    }: {
        readonly groups: readonly FactsGroup[];
        readonly members: readonly { readonly path: string; readonly key: string }[];
        readonly versions: ReadonlyMap<string, string>;
    },
    ofResult: readonly GroupHeader[],
): ResultAsync<(header: GroupHeader) => boolean, DbError> {
    const headers = [...groups.flatMap(({ key, header }) => (header === null ? [] : [{ key, path: header.path }])), ...ofResult];
    const grouped = setGroups(
        q,
        { ...listedScope(indexRootId), guard: { sql: (at) => `${held.sql(at)} AND ${GROUP_HAS_NO_WORDS}`, values: held.values } },
        members,
    );
    return grouped
        .andThen(() => readHeadersInGroup(q, indexRootId, headers, versions))
        .andThen((inGroup) => {
            const { kept } = writableNotes(
                groups.map(({ key, name, pattern, files, header }): NoteWrite<ProfileNote> => {
                    const own = header !== null && inGroup({ key, path: header.path }) ? header : null;
                    return { note: { target: "group", key, name, pattern, files, header: own, note: null }, embedding: null, textDigest: null };
                }),
            );
            const upsert = upsertFactsGroupsSql(held);
            return eachPage(kept, (page) =>
                tryMutation("fileNotes.writeFactsGroups", async () => {
                    await q.query({ text: upsert, values: [indexRootId, JSON.stringify(page.map(recordOf)), generation, ...held.values] });
                }),
            )
                .andThen(() =>
                    tryMutation("fileNotes.deleteFactsGroups", async () => {
                        const values = [indexRootId, kept.map(({ note }) => placeOf(note)), generation, ...held.values];
                        const text = deleteFactsGroupsSql(held);
                        for (;;) {
                            const { rowCount } = await q.query({ text, values });
                            if ((rowCount ?? 0) < ITEM_PAGE_ROWS) return;
                        }
                    }),
                )
                .map(() => inGroup);
        });
}

/** The files that a call of a group write speaks about, in one table. `values` are `$1` and up of `condition`. */
type GroupScope = {
    readonly table: "cortex_listed_files" | "cortex_outputs";
    /** The condition of the read of a page of the grouped files. */
    readonly condition: string;
    /** The paths of that read after the parameter `at`, with its order. */
    readonly after: (at: number) => { readonly where: string; readonly order: string };
    /** The condition of a write, which must let no index but the primary key find a path. */
    readonly written: string;
    readonly values: readonly unknown[];
    /** A condition of each update on the row `t`, or none. */
    readonly guard?: PageGuard;
};

/**
 * After the call, exactly the given files of the scope name their group, and each other file of the scope names none.
 * Only a row whose group differs is written. The files that lose their group come from a read of the grouped files in
 * pages, thus no statement holds all the paths. Each update locks its rows in the order of the paths first. Gives the
 * count of the rows written.
 *
 * A write finds each path of its page by the primary key, also with no statistics: the lateral subquery locks them one at
 * a time, and the array gives the update the same key.
 */
function setGroups(
    q: Querier,
    { table, condition, after: pageAfter, written, values, guard }: GroupScope,
    groups: readonly { readonly path: string; readonly key: string }[],
): ResultAsync<number, DbError> {
    const keys = new Map(groups.map((group) => [group.path, group.key] as const));
    const next = values.length + 1;
    const update = async (paths: readonly string[], names: readonly (string | null)[]): Promise<number> => {
        const { rowCount } = await q.query({
            text: `WITH wanted AS (SELECT * FROM unnest($${next}::text[], $${next + 1}::text[]) AS r(path, key)),
                   locked AS MATERIALIZED (
                       SELECT b.path, w.key FROM (SELECT path, key FROM wanted ORDER BY path COLLATE "C") AS w
                       CROSS JOIN LATERAL (
                           SELECT t.path FROM ${table} t
                           WHERE ${written} AND t.path = w.path AND t.group_key IS DISTINCT FROM w.key ${guard === undefined ? "" : `AND ${guard.sql(next + 2)}`}
                           FOR NO KEY UPDATE OF t) AS b)
                   UPDATE ${table} AS t SET group_key = l.key FROM locked l
                   WHERE ${written} AND t.path = ANY(ARRAY(SELECT path FROM locked)) AND t.path = l.path`,
            values: [...values, paths, names, ...(guard?.values ?? [])],
        });
        return rowCount ?? 0;
    };

    const clear = async (): Promise<number> => {
        let cleared = 0;
        // The check of the table refuses an empty path, and `''` sorts before each other text.
        let after = "";
        const { where, order } = pageAfter(next);
        for (;;) {
            const { rows } = await q.query<{ path: string }>({
                text: `SELECT t.path FROM ${table} t WHERE ${condition} AND t.group_key IS NOT NULL AND ${where}
                       ORDER BY ${order} LIMIT ${ITEM_PAGE_ROWS}`,
                values: [...values, after],
            });
            const gone = rows.map((row) => row.path).filter((path) => !keys.has(path));
            if (gone.length > 0)
                cleared += await update(
                    gone,
                    gone.map(() => null),
                );
            const last = rows.at(-1);
            if (rows.length < ITEM_PAGE_ROWS || last === undefined) return cleared;
            after = last.path;
        }
    };

    return tryMutation("fileNotes.clearGroups", clear).andThen((cleared) =>
        pagesOf([...keys]).reduce<ResultAsync<number, DbError>>(
            (done, page) =>
                done.andThen((count) =>
                    tryMutation("fileNotes.setGroups", async () => {
                        const set = await update(
                            page.map(([path]) => path),
                            page.map(([, key]) => key),
                        );
                        return count + set;
                    }),
                ),
            okAsync(cleared),
        ),
    );
}

/** The listed files of an index root, as the scope of a group write. */
function listedScope(indexRootId: string): GroupScope {
    return {
        table: "cortex_listed_files",
        condition: `EXISTS (${ROOT_SHARE})`,
        // As in `AFTER_PATH`: the pair gives the walk of the primary key, and the upper bound stops it at the drive.
        after: (at) => ({ where: `(t.index_root_id, t.path) > ($1, $${at}) AND t.index_root_id <= $1`, order: "t.index_root_id, t.path" }),
        written: `t.index_root_id = $1 AND EXISTS (${ROOT_SHARE})`,
        values: [indexRootId],
    };
}

/** Set the groups of the listed files of a drive, for the replace `generation`. A newer replace makes it write nothing. */
export function setListedGroups(
    q: Querier,
    indexRootId: string,
    groups: readonly { readonly path: string; readonly key: string }[],
    generation: string,
): ResultAsync<number, DbError> {
    return setGroups(q, { ...listedScope(indexRootId), guard: { sql: (at) => generationHeld(`$${at}::bigint`), values: [generation] } }, groups);
}

/** Set the groups of the outputs of one step. */
export function setOutputGroups(
    q: Querier,
    analysisId: string,
    step: { readonly runId: string; readonly stepId: string },
    groups: readonly { readonly path: string; readonly key: string }[],
): ResultAsync<number, DbError> {
    return setGroups(
        q,
        {
            table: "cortex_outputs",
            condition: "t.analysis_id = $1 AND t.run_id = $2 AND t.step_id = $3",
            // No index holds the path after the step, thus each page reads each output of the step.
            after: (at) => ({ where: `t.path > $${at}`, order: "t.path" }),
            // `IS NOT DISTINCT FROM` uses no index, thus a write does not read each output of the step for its paths.
            written: "t.analysis_id = $1 AND t.run_id IS NOT DISTINCT FROM $2 AND t.step_id IS NOT DISTINCT FROM $3",
            values: [analysisId, step.runId, step.stepId],
        },
        groups,
    );
}

/** What a host gives with a read of the notes of an analysis: what the project view of the reader says at this time. */
export type FileNotesAccess = {
    /** Each index root of the view, as the view gives it. */
    readonly indexRoots: readonly { readonly indexRootId: string; readonly protected: boolean }[];
    /** The output place of the analysis in the view, or `null` for a view with none. `folder` is a path as the project view gives it, `""` for the top. */
    readonly output: { readonly indexRootId: string; readonly folder: string } | null;
    /** `outputsProtected` of the analysis in the view. */
    readonly outputsProtected: boolean;
};

/**
 * The note of each file of `paths` among the outputs of an analysis, by path. A file with no note of its own has no
 * entry, because the words of its group do not say what the one file is.
 *
 * The rights are those of the search ({@link rightsSql}). An output with a key is read by the index roots that list the
 * key. An output with no key has no entry with `outputsProtected`, or with an `output` whose index root is no open index
 * root of `indexRoots`. The only analysis that the call knows the view to name is `analysisId`, thus the words of another
 * analysis on a key have no entry. An index root that `indexRoots` names as protected and as open is protected.
 */
export function queryFileNotes(
    q: Querier,
    analysisId: string,
    paths: readonly string[],
    access: FileNotesAccess,
): ResultAsync<ReadonlyMap<string, FileNote>, DbError> {
    const { indexRoots, output, outputsProtected } = access;
    const protectedIds = new Set(indexRoots.filter((indexRoot) => indexRoot.protected).map(({ indexRootId }) => indexRootId));
    const openIds = new Set(indexRoots.map(({ indexRootId }) => indexRootId).filter((id) => !protectedIds.has(id)));
    const openWithNoKey = !outputsProtected && (output === null || openIds.has(output.indexRootId));
    const listing: ListingSql = {
        key: "o.file_key",
        openListed: "o.listed_in && $3::text[]",
        protectedListed: "o.listed_in && $4::text[]",
        openWithNoKey: "$5::boolean",
    };
    const readable = (note: string): string => `${note}.target = 'item' AND ${rightsSql(listing, { note, named: "ARRAY[$1::text]" })}`;
    // Each step is a probe of an index for one path: with no statistics, a join can read each output for each path. The
    // listing is asked by the key alone, thus no plan reads the files of an index root.
    const text = `SELECT o.path, n.title, n.words, n.kind, n.watch_out
        FROM (SELECT o.path, o.file_key, ARRAY(SELECT f.index_root_id FROM cortex_listed_files f WHERE f.file_key = o.file_key) AS listed_in
              FROM cortex_outputs o WHERE o.analysis_id = $1 AND o.path = ANY($2::text[]) OFFSET 0) AS o
        CROSS JOIN LATERAL (
            SELECT k.title, k.words, k.kind, k.watch_out FROM cortex_file_notes k WHERE k.file_key = o.file_key AND ${readable("k")}
            UNION ALL
            SELECT u.title, u.words, u.kind, u.watch_out FROM cortex_file_notes u
            WHERE o.file_key IS NULL AND u.analysis_id = $1 AND u.path = o.path AND ${readable("u")}) AS n`;
    return eachPage(paths, (page) =>
        tryQuery("fileNotes.queryFileNotes", async () => {
            const { rows } = await q.query({ text, values: [analysisId, page, [...openIds], [...protectedIds], openWithNoKey] });
            return rows.map((row): [string, FileNote] => {
                const parsed = WordRowSchema.parse(row);
                return [parsed.path, fileNoteOf(parsed)];
            });
        }),
    ).map((pages) => new Map(pages.flat()));
}
